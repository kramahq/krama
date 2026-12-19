import type { DelegationMode, Pack, Run } from '@kramahq/contract';
import type { ResolvedRole } from '@kramahq/engine';
import { attachedFilesBlock, type AttachedFile } from './attachments.js';
import { kramaGuide, orchestratorContext } from './guide.js';
// Loaded for its effect: the tool module hands the guide its tool list, which the prompts below print.
import './tools.js';
import type { AgentLine } from './hints.js';

export interface PromptInput {
  run: Run;
  pack: Pack;
  roster: readonly ResolvedRole[];
  /** The agents the orchestrator can call, with the pack's hints. Used in `native` mode instead of the roster. */
  agents?: readonly AgentLine[];
  /** The files a person attached, with the names they have in the workspace. */
  attachments?: readonly AttachedFile[];
}

const list = (items: string[]) => items.map((i) => `- ${i}`).join('\n');

/**
 * The protocol every orchestrator follows now lives in the Krama guide (guide.ts), with its tools. These stay for callers
 * that want the whole thing as one string.
 */
export const corePrompt = (mode: DelegationMode): string => kramaGuide(orchestratorContext(mode));

/** The guide in `krama` delegation mode (relay through `delegate_to_agent`). */
export const CORE_PROMPT = corePrompt('krama');

/** The guide plus the run's own text: what a spawn that does not add the guide itself should use. */
export function renderOrchestratorPrompt(input: PromptInput): string {
  const mode: DelegationMode = input.run.orchestrator.delegation ?? 'krama';
  const attached = (input.attachments?.length ?? 0) > 0;
  return [
    kramaGuide(orchestratorContext(mode, input.run.mode, attached)),
    renderRunPrompt(input),
  ].join('\n\n');
}

/** Only what is specific to this run: its request, inputs, methodology and the agents it can reach. The guide is separate. */
export function renderRunPrompt({
  run,
  pack,
  roster,
  agents: graph,
  attachments,
}: PromptInput): string {
  const mode: DelegationMode = run.orchestrator.delegation ?? 'krama';
  const m = pack.methodology;
  const t = pack.ui.terminology ?? {};
  const unit = t.run ?? 'run';
  const phases =
    m?.phases.map(
      (p) =>
        `**${p.id}** (${p.label}) — roles: ${p.roles.join(', ')}${p.dependsOn.length ? `; after: ${p.dependsOn.join(', ')}` : ''}${p.optional ? '; optional' : ''}${p.parallel ? '; may run in parallel' : ''}`,
    ) ?? [];
  const gates =
    m?.gates.map(
      (g) =>
        `After **${g.afterPhase}**: ${g.label} (${g.kind}, ${g.policy.replace('_', ' ')}${g.need && g.need > 1 ? `, ${g.need} approvers` : ''})`,
    ) ?? [];
  const loops =
    m?.evaluators.map(
      (e) =>
        `**${e.evaluator}** checks the work of **${e.producer}**; at most ${e.maxLoops} automated revision${e.maxLoops === 1 ? '' : 's'}${e.crossBackend ? '; prefers a different backend for independence' : ''}`,
    ) ?? [];
  const agents = graph
    ? graph.map(
        (a) =>
          `**${a.id}**${a.description ? ` — ${a.description.trim()}` : ''}${a.hint ? `. When to use: ${a.hint.trim()}` : ''}`,
      )
    : roster.map(
        (r) =>
          `**${r.role}** — ${r.definition.description} (backend ${r.backend}${r.count > 1 ? `, up to ${r.count} at once` : ''})`,
      );

  return [
    `## This ${unit.toLowerCase()}: ${run.title}`,
    m ? `Methodology: **${m.name}**${m.description ? ` — ${m.description}` : ''}` : '',
    run.input.text ? `### Request\n\n${run.input.text}` : '',
    run.input.params && Object.keys(run.input.params).length
      ? `### Inputs\n\n\`\`\`json\n${JSON.stringify(run.input.params, null, 2)}\n\`\`\``
      : '',
    attachedFilesBlock(attachments ?? []),
    m
      ? `Mode: **${run.mode}**${run.mode === 'review' ? " (a person validates at the methodology's gates)" : ' (review gates are auto-approved; approval gates still need a person)'}.`
      : `Mode: **${run.mode}**${run.mode === 'review' ? ' (a person gives a final approval once every phase is done)' : ' (no final approval; any decision you request still needs a person)'}.`,
    m
      ? `### Phases\n\n${list(phases)}`
      : '### Plan\n\nNo phases are declared for this run. Until you call `set_plan` it has one phase, `run`.',
    gates.length ? `### Gates\n\n${list(gates)}` : '',
    loops.length ? `### Evaluator loops\n\n${list(loops)}` : '',
    mode === 'native'
      ? `### Agents you can call\n\nOnly these specialist agents exist for this ${unit.toLowerCase()}; each is available as tools named after the agent, and no other agent can be reached.\n\n${list(agents)}`
      : `### Agents you can delegate to\n\nOnly these roles exist for this ${unit.toLowerCase()}. Call \`query_agents\` for details.\n\n${list(agents)}`,
    m?.guidance ? `## Methodology guidance\n\n${m.guidance.trim()}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

const span = (ms: number): string => {
  const min = Math.round(Math.max(0, ms) / 60_000);
  if (min < 1) return 'under a minute';
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  return [d ? `${d} d` : '', h ? `${h} h` : '', m && !d ? `${m} min` : '']
    .filter(Boolean)
    .join(' ');
};

/** What a run's wake-up carries: the note it left itself and how long it slept. */
export interface WakeInfo {
  note?: string | undefined;
  sleptMs?: number | undefined;
  /** `timer` (or `due`) is the planned wake-up; anything else is someone cutting the sleep short. */
  reason?: string | undefined;
}

/** The message that tells a sleeping orchestrator it is awake. After a restart it also says the run was resumed, since it remembers nothing. */
export function wakeMessage(w: WakeInfo, opts: { restarted?: boolean } = {}): string {
  const planned = w.reason === undefined || w.reason === 'timer' || w.reason === 'due';
  const slept = w.sleptMs === undefined ? '' : ` after ${span(w.sleptMs)}`;
  const head = planned
    ? `You are waking${slept} as planned.`
    : w.reason === 'resumed by a person'
      ? `A person resumed the run early; you woke${slept}, before the time you set.`
      : `You were woken early${slept} (${w.reason}).`;
  const note = w.note
    ? `Your note to yourself when you went to sleep:\n\n${w.note}`
    : 'You left no note; call get_run to see where things stand.';
  const tail =
    'Call get_run, then carry on from the note. Do not sleep again for the same wait unless it is still not ready.';
  return [opts.restarted ? firstMessage('resume') : '', head, note, tail]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * What an orchestrator is told when a person comes back to a finished run. It may be a new process that remembers none
 * of the run, so the message stands on its own.
 */
export function followUpMessage(f: { text: string; phaseId: string }): string {
  return [
    'This run had finished, and the person has come back and asked for something more:',
    f.text,
    `Call get_run first: the phase \`${f.phaseId}\` is for this request. The files from before are in the workspace and the stored artifacts are the earlier versions. Change only what the request needs, keep everything else as it was, and do not redo finished work. Store each file you change again with \`supersedes\` set to the artifact it replaces, then record the outcome of \`${f.phaseId}\`.`,
  ].join('\n\n');
}

/** What a person said when they resumed the run: given to the orchestrator as it picks the run up. */
export function resumeNote(context: string): string {
  return [
    'The person who resumed the run left you this note:',
    context,
    'Take it into account as you continue. If it asks for something the plan does not cover, say so rather than guess.',
  ].join('\n\n');
}

/** The first message of a drive: start fresh, or pick up after an interruption. */
export const firstMessage = (kind: 'start' | 'resume'): string =>
  kind === 'start'
    ? 'Begin. Call get_run to see the phases, then work through them.'
    : 'The run was interrupted and has been resumed. Call get_run to see exactly where things stand, then continue. Completed work is kept; do not redo it.';

/**
 * What the orchestrator of a run that was hibernated is told, once, when the run is back (ADR-0035): that it was away,
 * that the files are as they were, and which agents came back with no memory of their conversations, so it gives them
 * what they need again. `self` is the orchestrator's own agent: whether it is new itself is said separately.
 */
export function hibernationMessage(
  note: { awayMs: number; restarted: readonly { id: string; role: string }[] },
  self?: string,
): string {
  const minutes = Math.max(1, Math.round(note.awayMs / 60_000));
  const away =
    minutes < 120
      ? `${minutes} minute${minutes === 1 ? '' : 's'}`
      : `${Math.round(minutes / 60)} hours`;
  const others = [...new Set(note.restarted.filter((a) => a.id !== self).map((a) => a.role))];
  return [
    `While this run waited, it was paused to save resources for ${away} and has now been brought back. The files in the workspace are as they were. Nothing that was sent before is sent again.`,
    others.length > 0
      ? `These agents were started afresh and remember nothing of earlier conversations: ${others.join(', ')}. When you next call one of them, tell it what it needs to know; what they finished is kept (call get_run).`
      : '',
  ]
    .filter(Boolean)
    .join(' ');
}
