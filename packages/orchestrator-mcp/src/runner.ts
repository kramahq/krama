import { ORG_LOCAL, type EventEnvelope, type OrgId, type Run } from '@kramahq/contract';
import {
  DomainError,
  SKIP,
  isTerminalRun,
  resolveRoster,
  type AgentRef,
  type GatewayEvent,
  type RunExecutor,
  type SpawnSpec,
} from '@kramahq/engine';
import {
  ORCHESTRATOR_ID,
  childrenOf,
  graphRoles,
  graphOf,
  planFromPack,
  planFromRoster,
  specFor,
  startWorkers,
  type ExternalAgentRules,
  type GraphEnv,
} from './graph.js';
import { resolverOf, type OrgAccess, type OrgContext, type OrgResolver } from './orgs.js';
import type { AgentEventCollector } from './collector.js';
import { attachedFiles } from './attachments.js';
import {
  firstMessage,
  hibernationMessage,
  renderOrchestratorPrompt,
  renderRunPrompt,
  followUpMessage,
  resumeNote,
  wakeMessage,
} from './prompt.js';
import type { OrchestratorMcp } from './server.js';
import type { SubAgentsOptions } from './subagents.js';
import { mcpEntryFor } from './tokens.js';

export type RunnerOptions = OrgAccess & RunnerSettings;

/** A command for a run's orchestrator, as it is handed to the replica that drives the run. */
export type RunCommand =
  | {
      type: 'resume';
      actor: { type: 'user' | 'system'; id: string; name?: string };
      /** What the person who resumed the run wants the orchestrator to know. */
      context?: string;
    }
  | { type: 'follow_up'; actor: { type: 'user'; id: string; name?: string }; text: string }
  | { type: 'stop' }
  | {
      type: 'decision';
      signal: {
        runId: string;
        orgId: OrgId;
        decisionId: string;
        effect: string;
        optionId: string;
        input?: string;
      };
    };

/**
 * Who drives a run, when there are several servers (M13.6b). A run is driven by one server at a time: it takes the run
 * before it starts an orchestrator for it, and gives it back when the drive ends. A command for a run another server drives
 * is handed to that server instead of being carried out here.
 */
export interface RunOwnershipGate {
  /** Takes the run for this server, or says that another live server drives it. Asking again for a run it holds is `mine`. */
  acquire(orgId: OrgId, runId: string): Promise<'mine' | 'other'>;
  /** This server no longer drives the run. */
  release(runId: string): Promise<void>;
  /** Hands the command to the server that drives the run and waits until it was carried out there. `false`: nobody does. */
  forward(orgId: OrgId, runId: string, command: RunCommand): Promise<boolean>;
}

interface RunnerSettings {
  /**
   * Called before the runner first acts for an organisation (starting, resuming or recovering one of its runs), so a
   * resolver that needs the organisation opened (its packs, its agent definitions) can do so.
   */
  prepare?: (orgId: OrgId) => Promise<void>;
  mcp: OrchestratorMcp;
  /** Base URL of the MCP endpoint, as reachable from the agent (loopback). */
  mcpBaseUrl: string;
  /** How often to ask the orchestrator to continue when it stops with work left. Default 2. */
  maxNudges?: number;
  /** Time one orchestrator turn may take. Default 6 h (turns include long delegations). */
  turnTimeoutMs?: number;
  /** Sub-agent tool timings for `native` delegation (skillmap probe and sync budget). */
  subAgents?: SubAgentsOptions;
  /** What the operator allows of agents Krama did not start. */
  external?: ExternalAgentRules;
  /** The event sink for agents Krama does not call itself. Without one, only what reaches the A2A stream is seen. */
  collector?: AgentEventCollector;
  /**
   * When a run goes to sleep, how long its turn may carry on before it is ended. The model is told to stop at once, and
   * gets this long to read the tool result and do so. Default 30 s.
   */
  sleepGraceMs?: number;
  /**
   * When a run reaches its budget cap while the orchestrator is in a turn, how long that turn may carry on before it is
   * ended. Long enough for a turn whose own last report reached the cap to finish on its own. Default 2 s.
   */
  budgetGraceMs?: number;
  /** Several servers share the runs: which one drives a run. Absent (a local install): this server drives every run. */
  ownership?: RunOwnershipGate;
  onError?: (e: unknown, where: string) => void;
}

interface Drive {
  runId: string;
  /** The organisation of the run: its engine and ports are the only ones this drive uses. */
  org: OrgContext;
  abort: AbortController;
  /** Aborts only the current orchestrator turn (pause, block, stop). */
  turn?: AbortController;
  agentId?: string;
  contextId?: string;
  /** Messages for the orchestrator that arrived while it was waiting (decision answers, resume notices). */
  inbox: string[];
  /** Answers to the orchestrator's questions that it has been told, or that were given before this drive began. */
  told: Set<string>;
  wake?: () => void;
  /** A wake-up arrived while the loop was busy; the next sleep returns immediately (no lost wake-ups). */
  signaled?: boolean;
  unsubscribe?: () => void;
  done: Promise<void>;
  /** The drive loop has finished; a new one may start while cleanup runs. */
  ended: boolean;
  nudges: number;
  needsResume: boolean;
  /** The orchestrator process was replaced mid-run; its next message must say so, since it remembers nothing. */
  restarted?: boolean;
  /** This drive picked up a sleeping run (after a restart): the note it left, until the wake-up arrives. */
  asleep?: { note?: string | undefined };
  /** The orchestrator behind the next message is new (the server restarted while it slept), so the message says so. */
  afterRestart?: boolean;
  /** Ends the turn of an orchestrator that kept working after it was put to sleep. */
  grace?: ReturnType<typeof setTimeout>;
  /** Ends the turn of an orchestrator that kept working after the run reached its budget cap. */
  budgetGrace?: ReturnType<typeof setTimeout>;
  /**
   * A turn is about to start or is running. Set before the run is asked to be awake, so a hibernation that begins at
   * the same moment sees it and gives way (`turnInFlight`).
   */
  busy?: boolean;
  /** The run's lease was lost: this drive writes nothing more and leaves the run to its new owner. */
  lost?: boolean;
}

/** What the engine's `run.woken` event carries. */
interface WakeEventData {
  note?: string;
  sleptMs?: number;
  reason?: string;
}

type TurnState = 'completed' | 'input_required' | 'failed' | 'timed_out' | 'canceled';

const STOP_TURN_ON = new Set(['paused', 'stopped', 'failed', 'blocked', 'interrupted']);
// `waiting` (asleep) is not in STOP_TURN_ON: the model is given a moment to read the sleep result and end its turn itself.
const WAITING = new Set(['awaiting_decision', 'paused', 'blocked', 'interrupted', 'waiting']);

/**
 * Starts and supervises the orchestrator agent of a run. The orchestrator is an ordinary agent: it gets a prompt
 * rendered from the neutral core plus the pack's methodology, and calls back into Krama over MCP with a token
 * scoped to its run. The runner turns its questions into Decisions, waits for people, pauses and resumes it with
 * the run, and picks a run back up after a restart without redoing completed work.
 */
export class OrchestratorRunner implements RunExecutor {
  private readonly drives = new Map<string, Drive>();
  private closing = false;
  /** Runs that were waiting for a person when this process started: nobody is driving them until an answer arrives. */
  private readonly undriven = new Set<string>();
  private readonly forOrg: OrgResolver;
  /** The organisation a call without one is for: the only one of a single-organisation setup, else the built-in one. */
  private readonly home: OrgId;
  constructor(private readonly o: RunnerOptions) {
    this.forOrg = resolverOf(o);
    this.home = o.ports?.orgId ?? ORG_LOCAL;
  }

  /** Plans (if needed) and starts driving a run. Returns once the orchestrator has been started. */
  async start(runId: string, orgId: OrgId = this.home): Promise<void> {
    await this.o.prepare?.(orgId);
    const org = this.forOrg(orgId);
    // Another server already drives this run: nothing to start.
    if (this.o.ownership && (await this.o.ownership.acquire(orgId, runId)) === 'other') return;
    try {
      const run = await this.run(org, runId);
      if (run.status === 'planning') await org.engine.runs.plan(runId);
      this.begin(org, runId, firstMessage('start'));
    } catch (e) {
      await this.o.ownership?.release(runId).catch(() => undefined);
      throw e;
    }
  }

  /**
   * Whether this server may act on a run now: it drives it already, or it takes it. When another server drives it, the
   * command goes there and `forwarded` is returned. Without ownership every run is this server's.
   */
  private async gate(
    orgId: OrgId,
    runId: string,
    command: RunCommand,
  ): Promise<'mine' | 'forwarded'> {
    const own = this.o.ownership;
    if (!own) return 'mine';
    const d = this.drives.get(runId);
    if (d && !d.ended) return 'mine';
    if ((await own.acquire(orgId, runId)) === 'mine') return 'mine';
    if (await own.forward(orgId, runId, command)) return 'forwarded';
    throw new DomainError(
      'runner_unavailable',
      'The server that drives this run did not answer, so nothing was changed. Try again in a moment.',
    );
  }

  /** Gives the run back if no drive is running for it (what was asked of it left nothing to drive). */
  private async settle(runId: string): Promise<void> {
    const d = this.drives.get(runId);
    if (this.o.ownership && !(d && !d.ended))
      await this.o.ownership.release(runId).catch(() => undefined);
  }

  /** A command another server handed over: carried out here, where the run is driven. */
  async carryOut(orgId: OrgId, runId: string, command: RunCommand): Promise<void> {
    switch (command.type) {
      case 'resume':
        return this.resume(runId, command.actor, orgId, command.context);
      case 'follow_up':
        return this.followUp(runId, command.text, command.actor, orgId);
      case 'stop':
        return this.stop(runId, orgId);
      case 'decision':
        return this.onDecisionResolved(command.signal);
    }
  }

  /**
   * The lease on this run was lost (it lapsed, or another server took the run): stop driving it now and write nothing more.
   * The server that has it recovers it as after a crash.
   */
  lose(runId: string): void {
    const d = this.drives.get(runId);
    if (!d || d.ended) return;
    d.lost = true;
    d.abort.abort();
    d.turn?.abort();
    this.notify(d);
  }

  /**
   * Picks a completed run up again for something a person asked afterwards: the run is reopened with a phase for it and
   * an orchestrator is told what was asked. One that is still writing its closing report hears it as its next message.
   */
  async followUp(
    runId: string,
    text: string,
    actor: { type: 'user'; id: string; name?: string },
    orgId: OrgId = this.home,
  ): Promise<void> {
    await this.o.prepare?.(orgId);
    if ((await this.gate(orgId, runId, { type: 'follow_up', actor, text })) === 'forwarded') return;
    try {
      const org = this.forOrg(orgId);
      const run = await org.engine.runs.followUp(runId, text, actor);
      const asked = run.followUps!.at(-1)!;
      const message = followUpMessage(asked);
      const d = this.drives.get(runId);
      if (d && !d.ended) {
        d.inbox.push(message);
        this.notify(d);
      } else this.begin(org, runId, message);
    } finally {
      await this.settle(runId);
    }
  }

  /**
   * Continues a run after a pause, a block or a restart: orphaned steps are failed (so they can be retried), then driving
   * resumes. `context` is a note from the person who resumed it, which the orchestrator is given as it picks the run up.
   */
  async resume(
    runId: string,
    actor: { type: 'user' | 'system'; id: string; name?: string } = {
      type: 'system',
      id: 'engine',
    },
    orgId: OrgId = this.home,
    context?: string,
  ): Promise<void> {
    await this.o.prepare?.(orgId);
    const note = context?.trim() || undefined;
    if (
      (await this.gate(orgId, runId, {
        type: 'resume',
        actor,
        ...(note ? { context: note } : {}),
      })) === 'forwarded'
    )
      return;
    try {
      await this.resumeHere(runId, actor, orgId, note);
    } finally {
      await this.settle(runId);
    }
  }

  private async resumeHere(
    runId: string,
    actor: { type: 'user' | 'system'; id: string; name?: string },
    orgId: OrgId,
    context?: string,
  ): Promise<void> {
    const org = this.forOrg(orgId);
    await org.engine.steps.failOrphaned(runId);
    const run = await this.run(org, runId);
    let existing = this.drives.get(runId);
    if (existing?.ended) existing = undefined;
    // A person waking a sleeper early: a drive must be watching, or the wake-up (and the note in it) is missed.
    if (run.status === 'waiting' && !existing) {
      this.begin(org, runId, undefined, { asleep: { note: run.wake?.note }, afterRestart: true });
      existing = this.drives.get(runId);
    }
    // Paused while asleep, the wake-up is cancelled; the note is the only thing left of the plan.
    const pausedNote = run.status === 'paused' && run.wake?.note ? run.wake.note : undefined;
    const asides = [
      pausedNote
        ? `You had put the run to sleep, then it was paused, so the wake-up is cancelled. Your note from then:\n\n${pausedNote}`
        : undefined,
      context ? resumeNote(context) : undefined,
    ].filter((x): x is string => x !== undefined);
    const aside = asides.length ? asides.join('\n\n') : undefined;
    if (['paused', 'interrupted', 'blocked', 'waiting'].includes(run.status))
      await org.engine.runs.resume(runId, actor, context ? { context } : {});
    if (existing) {
      if (aside) existing.inbox.push(aside);
      existing.needsResume = true;
      this.notify(existing);
      return;
    }
    this.begin(
      org,
      runId,
      aside ? `${firstMessage('resume')}\n\n${aside}` : firstMessage('resume'),
    );
  }

  /**
   * After a restart: resume every interrupted run, and watch every sleeping one. A sleeping run is not started: no turn
   * runs until it is woken, and then its orchestrator is told it is a new process, with the note it left. With
   * `interrupted: false` the interrupted runs are left for a person to resume (the sleeping ones are still watched).
   */
  async recoverAll(
    opts: {
      interrupted?: boolean;
      orgId?: OrgId;
      /**
       * Several servers: which runs are this server's to recover. A run it does not hold is another server's, or is
       * recovered when its lease lapses. Without it every run is.
       */
      mine?: (runId: string) => Promise<boolean>;
    } = {},
  ): Promise<string[]> {
    await this.o.prepare?.(opts.orgId ?? this.home);
    const org = this.forOrg(opts.orgId ?? this.home);
    const mine = opts.mine ?? (async () => true);
    const { items } =
      opts.interrupted === false
        ? { items: [] }
        : await org.ports.store.runs.list({ status: ['interrupted'] });
    const resumed: string[] = [];
    for (const { value } of items) {
      if (!(await mine(value.run.id))) continue;
      await this.resume(value.run.id, undefined, org.orgId);
      resumed.push(value.run.id);
    }
    const deciding = await org.ports.store.runs.list({ status: ['awaiting_decision'] });
    for (const { value } of deciding.items) this.undriven.add(value.run.id);
    const asleep = await org.ports.store.runs.list({ status: ['waiting'] });
    for (const { value } of asleep.items) {
      const live = this.drives.get(value.run.id);
      if ((!live || live.ended) && (await mine(value.run.id)))
        this.begin(org, value.run.id, undefined, {
          asleep: { note: value.run.wake?.note },
          afterRestart: true,
        });
    }
    return resumed;
  }

  async stop(runId: string, orgId: OrgId = this.home): Promise<void> {
    const d = this.drives.get(runId);
    if (!d) {
      // Driven by another server: it stops there (a run nobody drives has nothing to stop).
      await this.o.ownership?.forward(orgId, runId, { type: 'stop' }).catch(() => false);
      return;
    }
    d.abort.abort();
    d.turn?.abort();
    this.notify(d);
    await d.done;
  }

  /** Resolves when the drive for a run has ended (finished, stopped or waiting for a person to resume). */
  idle(runId: string): Promise<void> {
    return this.drives.get(runId)?.done ?? Promise.resolve();
  }

  async shutdown(): Promise<void> {
    // The drives end because this server does, not because the runs did: their leases are left for the server to abandon, so
    // another server takes the runs over at once.
    this.closing = true;
    await Promise.allSettled([...this.drives.keys()].map((id) => this.stop(id)));
  }

  // ---- RunExecutor: what hibernation asks ----------------------------------------

  /** Whether the run's orchestrator is in a turn or about to start one: a run is hibernated only when it is not. */
  turnInFlight(runId: string): boolean {
    const d = this.drives.get(runId);
    return d !== undefined && !d.ended && (d.busy === true || d.turn !== undefined);
  }

  /** The orchestrator's agent and the context of its conversation, which a hibernated run carries over. */
  conversation(runId: string): { agentId?: string; contextId?: string } | undefined {
    const d = this.drives.get(runId);
    if (!d || d.ended) return undefined;
    return {
      ...(d.agentId ? { agentId: d.agentId } : {}),
      ...(d.contextId ? { contextId: d.contextId } : {}),
    };
  }

  /** Whether an orchestrator is being driven for the run here. */
  isDriving(runId: string): boolean {
    const d = this.drives.get(runId);
    return !!d && !d.ended;
  }

  // ---- RunExecutor: always told when a decision settles -------------------------

  async onDecisionResolved(sig: {
    runId: string;
    orgId: OrgId;
    decisionId: string;
    effect: string;
    optionId: string;
    input?: string;
  }): Promise<void> {
    await this.o.prepare?.(sig.orgId);
    if ((await this.gate(sig.orgId, sig.runId, { type: 'decision', signal: sig })) === 'forwarded')
      return;
    try {
      await this.decideHere(sig);
    } finally {
      await this.settle(sig.runId);
    }
  }

  private async decideHere(sig: {
    runId: string;
    orgId: OrgId;
    decisionId: string;
    effect: string;
    optionId: string;
    input?: string;
  }): Promise<void> {
    const org = this.forOrg(sig.orgId);
    const dec = (await org.ports.store.decisions.get(sig.decisionId))?.value.decision;
    // A schedule an agent proposed takes effect (or goes) here, whether or not a drive is watching the run.
    const scheduled =
      dec?.subject?.type === 'schedule'
        ? await this.settleSchedule(org, dec.subject.id, sig)
        : undefined;
    let d = this.drives.get(sig.runId);
    if (d?.ended) d = undefined;
    const title = dec?.title ?? 'A decision';
    const note = sig.input ? ` Their note: ${sig.input}` : '';
    // The words on the button the person pressed. Two options can have the same effect ("keep four lines", "merge to
    // three"), so without them the orchestrator would have to guess what was approved.
    const chosen = dec?.options.find((o) => o.id === sig.optionId)?.label ?? sig.optionId;
    const choice = ` They chose: "${chosen}".${note}`;
    const msg: Record<string, string | undefined> = {
      answer:
        sig.optionId === SKIP
          ? `A person skipped your question "${title}". What they answered elsewhere may already cover it. Otherwise use your best judgement and say what you assumed. Do not ask it again.`
          : `A person answered your question "${title}": ${sig.input ?? chosen}`,
      advance: `"${title}" was approved.${choice} Carry out that choice. Call get_run and continue with what is now active.`,
      advance_autopilot: `"${title}" was approved and the run switched to autopilot.${choice} Call get_run and continue.`,
      loop_back: `Changes were requested on "${title}".${note} The phase was reopened. Call get_run, then redo the work addressing that feedback.`,
      raise_cap: 'The budget cap was raised. Call get_budget and continue.',
      continue_capped: 'Budget enforcement was waived for this run. Continue, but stay economical.',
      proceed: `"${title}" was resolved.${choice} Call get_run and continue.`,
    };
    const text = scheduled ?? msg[sig.effect];
    if (!d) {
      // The run was waiting for this answer when the server restarted, so nobody is driving it. It is running now: start an
      // orchestrator, and tell it both that it is a new process and what was decided.
      // With several servers any one may find the run undriven; its lease says that nobody else drives it.
      const run =
        this.undriven.has(sig.runId) || this.o.ownership
          ? await this.run(org, sig.runId).catch(() => undefined)
          : undefined;
      if (run?.status === 'running') {
        this.undriven.delete(sig.runId);
        this.begin(
          org,
          sig.runId,
          text ? `${firstMessage('resume')}\n\n${text}` : firstMessage('resume'),
        );
      }
      return;
    }
    if (text) d.inbox.push(text);
    d.told.add(sig.decisionId);
    this.notify(d);
  }

  /** Activates a confirmed schedule or deletes a declined one. Returns what to tell the orchestrator. */
  private async settleSchedule(
    org: OrgContext,
    scheduleId: string,
    sig: { decisionId: string; effect: string },
  ): Promise<string | undefined> {
    const actor = { type: 'system' as const, id: 'decision', name: `Decision ${sig.decisionId}` };
    const { schedules } = org.engine;
    try {
      if (sig.effect === 'proceed') {
        const s = (await schedules.activate(scheduleId, actor)).value;
        return `A person confirmed schedule "${s.name}" (${s.id}). It is active${s.nextFireAt ? `; the next run is ${s.nextFireAt}` : ''}. Call get_run and continue.`;
      }
      if (sig.effect === 'decline') {
        await schedules.delete(scheduleId, actor);
        return `A person declined the schedule ${scheduleId}; it was removed. Do not propose it again unless asked. Call get_run and continue.`;
      }
    } catch (e) {
      // Cancelled by the orchestrator while the question was open: nothing left to activate.
      if (e instanceof DomainError && e.code === 'not_found')
        return `The schedule ${scheduleId} no longer exists. Call get_run and continue.`;
      this.o.onError?.(e, 'schedule');
      return `A person answered about schedule ${scheduleId}, but it could not be changed: ${e instanceof Error ? e.message : 'unknown error'}. Call get_run and continue.`;
    }
    return undefined;
  }

  // ---- the drive loop --------------------------------------------------------------

  private begin(
    org: OrgContext,
    runId: string,
    first: string | undefined,
    sleeping?: { asleep: { note?: string | undefined }; afterRestart: boolean },
  ): void {
    const prior = this.drives.get(runId);
    if (prior && !prior.ended) return;
    const d: Drive = {
      runId,
      org,
      abort: new AbortController(),
      inbox: [],
      told: new Set(),
      nudges: 0,
      needsResume: false,
      ended: false,
      done: Promise.resolve(),
      ...(sleeping ? { asleep: sleeping.asleep, afterRestart: sleeping.afterRestart } : {}),
    };
    // Wake on state changes; end the current turn when the run is paused, blocked or stopped.
    d.unsubscribe = org.ports.events.subscribe(
      (e: EventEnvelope) => {
        if (e.type === 'run.waiting') {
          this.armGrace(d);
          this.notify(d);
          return;
        }
        if (e.type === 'run.woken') {
          this.onWoken(d, e.data as WakeEventData | undefined);
          return;
        }
        if (e.type === 'budget.exceeded') {
          this.armBudgetGrace(d);
          return;
        }
        if (
          e.type !== 'run.updated' &&
          e.type !== 'run.stopped' &&
          e.type !== 'run.failed' &&
          e.type !== 'run.completed'
        )
          return;
        const status = (e.data as { status?: string } | undefined)?.status;
        if (status && STOP_TURN_ON.has(status)) d.turn?.abort();
        this.notify(d);
      },
      [`run:${runId}`],
    );
    this.drives.set(runId, d);
    d.done = this.drive(d, first)
      .catch((e) => this.o.onError?.(e, 'drive'))
      .finally(() => {
        d.ended = true;
        return this.cleanup(d);
      });
  }

  /** The run went to sleep: its turn ends on its own, or after the grace period if the model carries on. */
  private armGrace(d: Drive): void {
    if (!d.turn) return;
    clearTimeout(d.grace);
    d.grace = setTimeout(() => {
      d.grace = undefined;
      d.turn?.abort();
      this.notify(d);
    }, this.o.sleepGraceMs ?? 30_000);
  }

  /**
   * The run reached its cap, and waits for a person. No new turn starts while it waits; a turn that is running now is
   * spending past the cap, so it is ended, after a moment for the case where its own final report was what reached it.
   */
  private armBudgetGrace(d: Drive): void {
    const turn = d.turn;
    if (!turn || d.budgetGrace) return;
    d.budgetGrace = setTimeout(() => {
      d.budgetGrace = undefined;
      if (d.turn !== turn) return;
      turn.abort();
      this.notify(d);
    }, this.o.budgetGraceMs ?? 2_000);
  }

  /** The run woke, on time or early: the orchestrator is told, with the note it left, once its turn is over. */
  private onWoken(d: Drive, data: WakeEventData | undefined): void {
    clearTimeout(d.grace);
    d.grace = undefined;
    d.asleep = undefined;
    d.inbox.push(
      wakeMessage(
        { note: data?.note, sleptMs: data?.sleptMs, reason: data?.reason },
        { restarted: d.afterRestart === true },
      ),
    );
    d.afterRestart = false;
    this.notify(d);
  }

  private async drive(d: Drive, first: string | undefined): Promise<void> {
    let message: string | undefined = first;
    for (const id of await this.answered(d)) d.told.add(id);
    for (;;) {
      if (d.abort.signal.aborted) return;
      const run = await this.run(d.org, d.runId);
      if (isTerminalRun(run.status)) return;

      if (run.status === 'running') {
        if (d.asleep) {
          // Woken before this drive was watching: the event was missed, the note was not.
          d.inbox.push(
            wakeMessage({ note: d.asleep.note }, { restarted: d.afterRestart === true }),
          );
          d.asleep = undefined;
          d.afterRestart = false;
        }
        if (message === undefined) await this.awaitAnswers(d);
        const text =
          message ?? this.takeInbox(d) ?? (d.needsResume ? firstMessage('resume') : undefined);
        d.needsResume = false;
        if (text === undefined) {
          // Nobody has anything more to say and every phase is done: the run ends here instead of waiting for ever.
          if ((await d.org.engine.runs.finish(d.runId)).status !== 'running') continue;
          // Running with nothing to say: wait for something to happen.
          await this.sleepUntilWoken(d);
          continue;
        }
        message = undefined;
        // A run that was hibernated while it waited gets its sandbox and its files back before anything of it starts.
        // `busy` is set first: a hibernation that begins now sees a turn coming and gives way.
        d.busy = true;
        let turn: Awaited<ReturnType<OrchestratorRunner['turn']>>;
        try {
          turn = await d.org.engine.hibernation.ensureAwake(d.runId).then(
            () => this.turn(d, run, text),
            (e: unknown) => ({ state: 'failed' as const, text: (e as Error).message }),
          );
        } finally {
          d.busy = false;
        }
        if (d.abort.signal.aborted) return;
        if (turn.state === 'input_required') {
          // The run ended while the orchestrator was still talking: its question has nobody waiting for it.
          if (isTerminalRun((await this.run(d.org, d.runId)).status)) return;
          await d.org.engine.decisions.request(
            {
              decision: {
                id: d.org.ports.ids.next('dec'),
                kind: 'input',
                runId: d.runId as Run['id'],
                title: 'The orchestrator needs your input',
                question: turn.text || 'The orchestrator asked for input.',
                createdAt: d.org.ports.clock.now().toISOString(),
                links: {},
                options: [
                  {
                    id: 'answer',
                    label: 'Answer',
                    style: 'primary',
                    input: { required: true, label: 'Your answer', kind: 'markdown' },
                    effect: 'Sent to the orchestrator, which continues',
                  },
                ],
              },
            },
            { fromOrchestrator: true },
          );
        } else if (turn.state === 'failed' || turn.state === 'timed_out') {
          // It went to sleep and then failed: the run is not stuck, the wake-up message starts a new turn.
          if ((await this.run(d.org, d.runId)).status === 'waiting') continue;
          const reason = `The orchestrator stopped unexpectedly: ${turn.text || turn.state}`;
          await d.org.engine.runs.block(d.runId, reason).catch(() => undefined);
          return; // a person resumes after fixing the cause
        } else if (turn.state === 'completed') {
          await this.awaitAnswers(d);
          let after = await this.run(d.org, d.runId);
          // It acted on the last answer and every phase is done: nothing to nudge it for.
          if (after.status === 'running' && d.inbox.length === 0)
            after = await d.org.engine.runs.finish(d.runId);
          if (after.status === 'running' && d.inbox.length === 0) {
            if (d.nudges >= (this.o.maxNudges ?? 2)) {
              await d.org.engine.runs
                .block(
                  d.runId,
                  'The orchestrator stopped before the run was finished and did not continue when asked.',
                )
                .catch(() => undefined);
              return;
            }
            d.nudges += 1;
            message = `You stopped, but the run is still ${after.status} (active: ${after.currentPhaseIds.join(', ') || 'none'}). Call get_run and continue, or request a decision if you need a person.`;
          } else {
            d.nudges = 0;
          }
        }
        continue;
      }

      // Waiting on a person, a pause, a block or an interruption.
      if (WAITING.has(run.status)) await this.sleepUntilWoken(d);
      else await this.sleepUntilWoken(d, 250); // planning: poll briefly
    }
  }

  private notify(d: Drive): void {
    d.signaled = true;
    d.wake?.();
  }

  /** The orchestrator's own questions that have an answer. */
  private async answered(d: Drive): Promise<string[]> {
    const { items } = await d.org.ports.store.decisions.list({
      runId: d.runId,
      status: ['resolved'],
    });
    return items.filter((i) => i.value.fromOrchestrator).map((i) => i.value.decision.id);
  }

  /**
   * An answer sets the run going a moment before its words reach the inbox. The loop must not act on the first without
   * the second: it would finish the run over an answer nobody read. Gives up after a few seconds, so it cannot hang.
   */
  private async awaitAnswers(d: Drive): Promise<void> {
    for (let i = 0; i < 50 && !d.abort.signal.aborted; i++) {
      if ((await this.answered(d)).every((id) => d.told.has(id))) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    for (const id of await this.answered(d)) d.told.add(id);
  }

  private takeInbox(d: Drive): string | undefined {
    if (d.inbox.length === 0) return undefined;
    const t = d.inbox.join('\n\n');
    d.inbox = [];
    return t;
  }

  private sleepUntilWoken(d: Drive, ms = 60_000): Promise<void> {
    return new Promise<void>((resolve) => {
      if (d.signaled) {
        d.signaled = false;
        resolve();
        return;
      }
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        d.signaled = false;
        d.wake = undefined;
        resolve();
      }
      d.wake = done;
    });
  }

  /** One orchestrator turn: send a message, consume the stream, report where it ended. */
  private async turn(
    d: Drive,
    run: Run,
    text: string,
  ): Promise<{
    state: 'completed' | 'input_required' | 'failed' | 'timed_out' | 'canceled';
    text: string;
  }> {
    const { ports } = d.org;
    let agent: AgentRef;
    try {
      agent = await this.ensureAgent(d, run);
    } catch (e) {
      return { state: 'failed', text: (e as Error).message };
    }
    if (d.restarted) {
      d.restarted = false;
      text = `${firstMessage('resume')}\n\n${text}`;
    }
    // A run that was hibernated says so once, and names the agents that came back with no memory of their conversations.
    const back = await d.org.engine.hibernation.takeResumeNote(run.id).catch(() => undefined);
    if (back) text = `${hibernationMessage(back, agent.id)}\n\n${text}`;
    d.turn = new AbortController();
    const onStop = () => d.turn?.abort();
    // Stopped while the agent was being started: the listener below would never fire.
    if (d.abort.signal.aborted) d.turn.abort();
    d.abort.signal.addEventListener('abort', onStop, { once: true });
    let state = 'failed' as TurnState;
    let last = '';
    let said = '';
    try {
      const gw = ports.gateway;
      if (!gw) throw new DomainError('not_found', 'No AgentGateway configured');
      for await (const e of gw.send(agent, {
        text,
        ...(d.contextId ? { contextId: d.contextId } : {}),
        timeoutMs: this.o.turnTimeoutMs ?? 6 * 60 * 60_000,
        signal: d.turn.signal,
        correlation: {
          runId: run.id,
          orgId: d.org.orgId,
          ...(d.contextId ? { traceId: d.contextId } : {}),
        },
      })) {
        if (e.kind === 'artifact' && e.bytes && e.mediaType.startsWith('text/'))
          said = new TextDecoder().decode(e.bytes);
        await this.onEvent(d, run, agent, e, (s, t) => {
          state = s;
          if (t) last = t;
        });
      }
      // What it says at the end of a turn is its report to the person, whether it came as the reply or with the status.
      const report = (said || last).trim();
      if (state === 'completed' && report)
        await d.org.engine.runs
          .setSummary(run.id, report.slice(0, 20_000))
          .catch((err: unknown) => this.o.onError?.(err, 'summary'));
    } catch (e) {
      state = 'failed';
      last = (e as Error).message;
    } finally {
      // A turn we ended on purpose (pause, block, stop) is canceled, however the stream wound down.
      if (d.turn?.signal.aborted && state !== 'completed' && state !== 'input_required')
        state = 'canceled';
      d.abort.signal.removeEventListener('abort', onStop);
      clearTimeout(d.grace);
      d.grace = undefined;
      clearTimeout(d.budgetGrace);
      d.budgetGrace = undefined;
      d.turn = undefined;
    }
    return { state, text: last };
  }

  private async onEvent(
    d: Drive,
    run: Run,
    agent: AgentRef,
    e: GatewayEvent,
    set: (
      s: 'completed' | 'input_required' | 'failed' | 'timed_out' | 'canceled',
      text?: string,
    ) => void,
  ): Promise<void> {
    const { engine } = d.org;
    switch (e.kind) {
      case 'state':
        if (e.contextId) d.contextId = e.contextId;
        if (e.state === 'working') break;
        set(e.state === 'input_required' ? 'input_required' : e.state, e.text);
        break;
      case 'sideband':
      case 'usage': {
        // The orchestrator is a participant: its tool calls, reasoning and usage go through the same ingest as every agent's.
        await engine.ingest
          .ingest(
            {
              runId: run.id,
              agent: { id: agent.id, role: 'orchestrator', backend: agent.backend },
              channel: 'a2a',
            },
            [e],
          )
          .catch((err) => this.o.onError?.(err, e.kind));
        break;
      }
      default:
        break; // the orchestrator's own text is not a deliverable; it records outcomes through tools
    }
  }

  private async ensureAgent(d: Drive, run: Run): Promise<AgentRef> {
    const { ports, directory } = d.org;
    const { mcp } = this.o;
    const runtime = ports.agents;
    if (!runtime) throw new DomainError('not_found', 'No agent runtime is configured');
    const existing = d.agentId ? runtime.ref(d.agentId) : undefined;

    const pack = await ports.packs.get(run.pack.id, run.pack.sha);
    if (!pack) throw new DomainError('not_found', `Pack ${run.pack.id} not found`);

    // The workspace copy of the attached files is a cache the runner keeps: it fetches what is missing when it starts an
    // agent, whether this run is new or recovered. Here only the names are settled, for the prompt.
    const files = await attachedFiles(ports, run, mcp.attachments.delivery);

    // Runs created before delegation modes existed relayed through Krama.
    const mode = run.orchestrator.delegation ?? 'krama';
    const declared = planFromPack(pack);
    // In the relay the workers start on first delegation, so a running orchestrator needs nothing more.
    if (existing && mode !== 'native') return existing;

    const roster = declared
      ? []
      : resolveRoster(pack.roster ?? [], directory.definitions(), {
          backendUsable: (b) => directory.backendUsable(b),
        }).resolved;
    const orchestrator = declared
      ? undefined
      : directory.definitions().find((x) => x.id === run.orchestrator.definitionId);
    if (!declared && !orchestrator)
      throw new DomainError(
        'not_found',
        `Orchestrator definition "${run.orchestrator.definitionId}" not found`,
      );

    // An agent that takes the place of one stopped for a snapshot takes its instance id too.
    const carried = (runId: string, def: { id: string; role: string }) =>
      d.org.engine.hibernation.claimInstance(runId, { definitionId: def.id, role: def.role });
    let spec: SpawnSpec;
    if (declared && mode !== 'native') {
      // The relay over a graph pack: the orchestrator delegates to its direct agents by name, through Krama, and Krama
      // starts each on first use. They call nobody themselves, which is what `native` delegation is for.
      const relayEnv = {
        ports,
        directory,
        subAgents: this.o.subAgents,
        events: undefined,
        workerAccess: (r: Run, b: string) => mcp.workerAccess(r, b, d.org.orgId),
        attachments: mcp.attachments,
        carried,
      };
      const roles = graphRoles(relayEnv, pack) ?? [];
      mcp.tokens.revokeRun(run.id, 'orchestrator');
      spec = await specFor(
        relayEnv,
        run,
        pack,
        declared,
        declared.orchestrator,
        { entries: [], lines: [], secrets: {} },
        {
          prompt: renderRunPrompt({ run, pack, roster: roles, attachments: files }),
          hints: false, // the run text already lists the roles it can delegate to
          delegation: mode,
          governance: {
            baseUrl: this.o.mcpBaseUrl,
            token: mcp.tokens.issue(run.id, undefined, mode, 'orchestrator', d.org.orgId),
          },
        },
      );
    } else if (mode === 'native') {
      // The orchestrator calls its agents itself, so every agent it can reach must be up and addressable first, leaves
      // first, and each parent's sub-agent config is generated from exactly what the graph lets it call. Doing this at
      // every turn is the health check: a dead agent is brought back where it was.
      const plan =
        declared ??
        planFromRoster(roster, {
          definitionId: orchestrator!.id,
          backend: run.orchestrator.backend,
          model: run.orchestrator.model,
        });
      const graph = graphOf(plan);
      const collector = this.o.collector;
      const env: GraphEnv = {
        ports,
        directory,
        mcp,
        subAgents: this.o.subAgents,
        events: collector
          ? { url: collector.url, issue: (claims) => collector.tokens.issue(claims) }
          : undefined,
        workerAccess: (r, b) => mcp.workerAccess(r, b, d.org.orgId),
        attachments: mcp.attachments,
        carried,
        external: this.o.external,
      };
      const { agents, stale } = await startWorkers(env, run, pack, plan, graph);
      if (existing) {
        if (!stale.has(graph.orchestrator)) return existing;
        // An agent it calls came back at another address, so it must be started again to be given the new one. Its
        // conversation goes with it; the run's state is in Krama, which the new one reads with get_run.
        await runtime.stop(existing.id).catch(() => undefined);
      }
      const children = childrenOf(env, plan, graph, graph.orchestrator, agents);
      mcp.tokens.revokeRun(run.id, 'orchestrator');
      spec = await specFor(env, run, pack, plan, graph.orchestrator, children, {
        prompt: renderRunPrompt({ run, pack, roster, agents: children.lines, attachments: files }),
        hints: false, // the run text already lists the agents it can call
        delegation: mode,
        governance: {
          baseUrl: this.o.mcpBaseUrl,
          token: mcp.tokens.issue(run.id, undefined, mode, 'orchestrator', d.org.orgId),
        },
      });
    } else {
      const base = orchestrator!;
      const definition = {
        ...base,
        backend: {
          ...base.backend,
          wrapper: run.orchestrator.backend,
          ...(run.orchestrator.model ? { model: run.orchestrator.model } : {}),
        },
      };
      mcp.tokens.revokeRun(run.id, 'orchestrator');
      const entry = mcpEntryFor(
        this.o.mcpBaseUrl,
        mcp.tokens.issue(run.id, undefined, mode, 'orchestrator', d.org.orgId),
        undefined,
        definition.backend.wrapper,
      );
      const persona = directory.systemPrompt(definition.id);
      const baseConfig = directory.definitionConfig?.(definition);
      spec = {
        ...(baseConfig ? { baseConfig } : {}),
        definition,
        workspace: { mode: 'shared', key: run.id },
        assignment: { runId: run.id },
        placementKey: ORCHESTRATOR_ID,
        systemPrompt: [persona, renderOrchestratorPrompt({ run, pack, roster, attachments: files })]
          .filter(Boolean)
          .join('\n\n'),
        mcp: entry.mcp,
        env: entry.env,
      };
    }
    const replaced = d.agentId !== undefined;
    const spawned = await runtime.spawn({ orgId: ports.orgId, ...spec });
    // An agent started in the place of one that was stopped for a snapshot continues its conversation when its backend
    // can and the context is known. Any other replacement remembers nothing, whatever the reason it is a replacement.
    const session = await d.org.engine.hibernation
      .sessionOf(run.id, spawned.id)
      .catch(() => undefined);
    if (session?.session === 'resume' && session.contextId) {
      d.contextId = session.contextId;
    } else if (replaced || session) {
      d.contextId = undefined;
      d.restarted = true;
    }
    d.agentId = spawned.id;
    const ref = runtime.ref(spawned.id);
    if (!ref) throw new Error('The orchestrator agent stopped right after starting');
    return ref;
  }

  private async cleanup(d: Drive): Promise<void> {
    d.unsubscribe?.();
    clearTimeout(d.grace);
    const run = await this.run(d.org, d.runId).catch(() => undefined);
    // While the run can still continue (waiting, blocked, paused) keep its agents; otherwise release everything.
    if (!run || isTerminalRun(run.status)) {
      // The run is over: whatever the record is missing is written down before the run's agents go away.
      await d.org.ports.transcript?.closeRun(d.runId).catch(() => undefined);
      this.o.collector?.tokens.revokeRun(d.runId);
      const workers = this.o.mcp.releaseRun(d.runId);
      for (const id of [...workers, ...(d.agentId ? [d.agentId] : [])])
        await d.org.ports.agents?.stop(id).catch(() => undefined);
    }
    if (this.drives.get(d.runId) === d) this.drives.delete(d.runId);
    // Not while a newer drive of the same run holds it (a run lost and taken again here).
    if (!this.closing && !this.drives.has(d.runId))
      await this.o.ownership?.release(d.runId).catch(() => undefined);
  }

  private async run(org: OrgContext, runId: string): Promise<Run> {
    const r = await org.ports.store.runs.get(runId);
    if (!r) throw new DomainError('not_found', `Run ${runId} not found`);
    return r.value.run;
  }
}
