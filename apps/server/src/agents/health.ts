import type { BackendDescriptor, BackendRegistry } from '@kramahq/agent-runtime';
import type {
  AgentCheck,
  AgentHealth,
  CheckMachine,
  MachineHealth,
  OrgId,
  SystemHealth,
} from '@kramahq/contract';
import type { RunnerRecord } from '@kramahq/engine';
import type { RunnerHub, RunnerInfo } from '@kramahq/runner-hub';
import { BACKENDS_CHECK_FEATURE } from '@kramahq/runner-protocol';

type Backend = RunnerInfo['capabilities']['backends'][number];

/** How long what this server's own runner said is shown without asking it again: it is asked when a person looks. */
const FRESH_MS = 15_000;
/** Looking at a machine starts a few programs there; each has ten seconds. */
const CHECK_MS = 45_000;
/** npm and a wrapper's own setup have five minutes each. */
const INSTALL_MS = 11 * 60_000;

export class MachineHealthError extends Error {
  constructor(
    readonly code: 'not_found' | 'forbidden' | 'conflict' | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'MachineHealthError';
  }
}

export interface MachineHealthOptions {
  hub: Pick<RunnerHub, 'runners' | 'runner' | 'supports' | 'request'>;
  backends: BackendRegistry;
  allowedBackends?: readonly string[] | undefined;
  records: (orgId: OrgId) => Promise<readonly RunnerRecord[]>;
  /** Whether the organisation has a credential saved under this name. */
  hasSecret: (orgId: OrgId, name: string) => Promise<boolean>;
  /** Whether more than one person uses this server: its own runner then never uses the machine's login. */
  sharedServer: (orgId: OrgId) => Promise<boolean>;
  now?: () => Date;
}

/** Who is asking, as far as this service is concerned. */
export interface Viewer {
  id: string;
  admin: boolean;
}

/**
 * Which agents each machine can run, for a person and for placement. The runner on a machine is the only one that looks
 * at it; this puts what it reported beside what the server knows (saved credentials, who may see what).
 */
export class MachineHealthService {
  private readonly asking = new Map<string, Promise<Backend[]>>();

  constructor(private readonly o: MachineHealthOptions) {}

  async view(orgId: OrgId, viewer: Viewer): Promise<SystemHealth> {
    const infos = this.o.hub.runners({ orgId });
    const own = infos.filter((i) => i.kind === 'inprocess');
    await Promise.all(own.map((i) => this.refresh(i, undefined, FRESH_MS)));
    const records = (await this.o.records(orgId)).filter(
      (r) => r.kind === 'client' && r.status === 'active' && this.sees(viewer, r),
    );
    return {
      machines: await Promise.all([
        ...own.map((i) => this.present(orgId, viewer, i.runnerId)),
        ...records.map((r) => this.present(orgId, viewer, r.id, r)),
      ]),
    };
  }

  /** Has one machine looked at again, or an agent installed on it, and answers with what was found. */
  async check(orgId: OrgId, viewer: Viewer, req: CheckMachine): Promise<MachineHealth> {
    const info = this.o.hub.runners({ orgId }).find((i) => i.runnerId === req.machineId);
    const record =
      info?.kind === 'inprocess'
        ? undefined
        : (await this.o.records(orgId)).find((r) => r.id === req.machineId);
    // A machine someone else connected looks the same as one that does not exist.
    if (info?.kind !== 'inprocess' && !(record && this.sees(viewer, record)))
      throw new MachineHealthError('not_found', `No machine ${req.machineId}`);
    if (req.backend !== undefined && !this.shown().some((d) => d.id === req.backend))
      throw new MachineHealthError('not_found', `No agent backend ${req.backend}`);
    if (!info?.connected)
      throw new MachineHealthError(
        'unavailable',
        'This machine is offline. Start Krama on it, then check again.',
      );
    if (req.install) {
      if (info.kind !== 'inprocess')
        throw new MachineHealthError(
          'conflict',
          'On a connected machine Krama installs an agent the first time a run needs it there, not from here.',
        );
      if (!viewer.admin)
        throw new MachineHealthError('forbidden', 'Only an administrator can install agents here.');
    }
    if (!this.o.hub.supports(info.runnerId, BACKENDS_CHECK_FEATURE))
      throw new MachineHealthError(
        'conflict',
        'The Krama on this machine is too old to be asked again from here. Update it, or restart it.',
      );
    await this.ask(info.runnerId, req.backend ? [req.backend] : undefined, req.install === true);
    return this.present(orgId, viewer, info.runnerId, record);
  }

  /**
   * Before a run is placed: asks each connected machine again about the backends the run needs and it last said it could
   * not run, because the person may have signed in since. Never fails: what was last known then stands.
   */
  async refreshFor(orgId: OrgId, backends: ReadonlySet<string>): Promise<void> {
    await Promise.all(
      this.o.hub
        .runners({ orgId, connected: true })
        .filter((i) => i.kind !== 'hosted')
        .map((i) => {
          const doubtful = i.capabilities.backends
            .filter(
              (b) =>
                backends.has(b.id) &&
                (b.signedIn === false || !(b.installed || b.onDemand === true)),
            )
            .map((b) => b.id);
          return doubtful.length ? this.refresh(i, doubtful, 0) : undefined;
        }),
    );
  }

  /** Whether an agent on the server's own runner has a saved credential to use, whatever the machine's login says. */
  async savedKey(orgId: OrgId, backendId: string): Promise<string | undefined> {
    for (const m of this.o.backends.get(backendId)?.auth?.modes ?? []) {
      if (!m.env.length) continue;
      const has = await Promise.all(m.env.map((name) => this.o.hasSecret(orgId, name)));
      if (has.every(Boolean)) return m.env[0];
    }
    return undefined;
  }

  // ---- asking a runner ------------------------------------------------------------------

  private async refresh(i: RunnerInfo, ids: string[] | undefined, maxAgeMs: number): Promise<void> {
    if (!i.connected || !this.o.hub.supports(i.runnerId, BACKENDS_CHECK_FEATURE)) return;
    const now = (this.o.now?.() ?? new Date()).getTime();
    const looked = i.capabilities.backends.map((b) => (b.checkedAt ? Date.parse(b.checkedAt) : 0));
    if (maxAgeMs > 0 && looked.length && Math.min(...looked) > now - maxAgeMs) return;
    await this.ask(i.runnerId, ids, false).catch(() => undefined);
  }

  /** One question at a time to a machine about the same thing: people who look together share the answer. */
  private ask(runnerId: string, ids: string[] | undefined, install: boolean): Promise<Backend[]> {
    const key = `${runnerId} ${ids?.join(',') ?? '*'} ${install}`;
    let job = this.asking.get(key);
    if (!job) {
      job = this.o.hub
        .request(
          runnerId,
          'backends.check',
          { ...(ids ? { backends: ids } : {}), install },
          { deadlineMs: install ? INSTALL_MS : CHECK_MS },
        )
        .then((r) => r.backends)
        .finally(() => this.asking.delete(key));
      this.asking.set(key, job);
    }
    return job;
  }

  // ---- what a person sees -----------------------------------------------------------------

  private sees = (v: Viewer, r: RunnerRecord): boolean => v.admin || r.ownerId === v.id;

  private shown(): BackendDescriptor[] {
    const allow = this.o.allowedBackends;
    return this.o.backends.list().filter((d) => !allow?.length || allow.includes(d.id));
  }

  private async present(
    orgId: OrgId,
    viewer: Viewer,
    runnerId: string,
    record?: RunnerRecord,
  ): Promise<MachineHealth> {
    const info = this.o.hub.runner(runnerId);
    const online = info?.connected ?? false;
    const server = !record;
    // What is wrong with the server's own machine is its administrator's business; others see whether an agent is ready.
    const full = viewer.admin || !server;
    const canAsk = online && this.o.hub.supports(runnerId, BACKENDS_CHECK_FEATURE);
    const os = info?.capabilities.os;
    const agents = online
      ? await Promise.all(
          this.shown().map((d) =>
            this.agent(
              orgId,
              d,
              info!.capabilities.backends.find((b) => b.id === d.id),
              server,
              full,
            ),
          ),
        )
      : [];
    return {
      id: runnerId,
      name: record?.name ?? 'This server',
      kind: server ? 'server' : 'connected',
      ...(record?.ownerName ? { ownerName: record.ownerName } : {}),
      ...(record ? { mine: record.ownerId === viewer.id } : {}),
      ...(os && full
        ? { os: `${OS_NAME[os.platform]} (${os.arch})` }
        : record?.os
          ? { os: record.os }
          : {}),
      online,
      ...(!online && record?.lastSeenAt ? { lastSeenAt: record.lastSeenAt } : {}),
      canCheck: canAsk,
      canInstall: canAsk && server && viewer.admin,
      agents,
    };
  }

  private async agent(
    orgId: OrgId,
    d: BackendDescriptor,
    b: Backend | undefined,
    server: boolean,
    full: boolean,
  ): Promise<AgentHealth> {
    if (!b)
      return {
        backend: d.id,
        label: d.label,
        state: 'unknown',
        summary: 'This machine did not say anything about it',
      };
    const checks: AgentCheck[] = (b.checks ?? oldRunnerChecks(d, b)).map((c) => ({ ...c }));
    if (server) await this.withCredentials(orgId, d, checks);
    const { state, summary } = stateOf(d, b, checks);
    return {
      backend: d.id,
      label: d.label,
      state,
      summary,
      ...(b.installing ? { installing: true } : {}),
      ...(full ? { checks } : {}),
      ...(b.checkedAt ? { checkedAt: b.checkedAt } : {}),
    };
  }

  /**
   * On the server's own machine an agent uses a credential saved in Krama before the machine's login, and where several
   * people use the server never that login. So the sign-in line says what an agent would really use.
   */
  private async withCredentials(
    orgId: OrgId,
    d: BackendDescriptor,
    checks: AgentCheck[],
  ): Promise<void> {
    const at = checks.findIndex((c) => c.id === 'sign-in');
    if (at < 0) return;
    const key = await this.savedKey(orgId, d.id);
    if (key)
      checks[at] = {
        id: 'sign-in',
        label: 'Sign-in',
        state: 'ok',
        detail: `${key} is saved under Credentials. It was not tried`,
      };
    else if (await this.o.sharedServer(orgId))
      checks[at] = {
        id: 'sign-in',
        label: 'Sign-in',
        state: 'problem',
        detail:
          'Several people use this server, so agents here use credentials saved in Krama and never this machine’s own login. None is saved for this agent',
        fix: 'Add a key under Credentials, or run the agent on a machine of your own.',
      };
  }
}

const OS_NAME = { macos: 'macOS', windows: 'Windows', linux: 'Linux' } as const;

/** What a runner from before the checks says, in the same form. */
function oldRunnerChecks(d: BackendDescriptor, b: Backend): AgentCheck[] {
  return [
    {
      id: 'wrapper',
      label: `Krama's connection to ${d.label}`,
      state: b.installed ? 'ok' : b.onDemand ? 'pending' : 'unknown',
      detail: b.installed
        ? [d.package.name, b.version].filter(Boolean).join(' ')
        : (b.detail ?? 'Not installed'),
    },
    {
      id: 'sign-in',
      label: 'Sign-in',
      state: b.signedIn === true ? 'ok' : b.signedIn === false ? 'problem' : 'unknown',
      detail:
        b.signedIn === true
          ? 'Signed in'
          : b.signedIn === false
            ? 'Not signed in on this machine'
            : 'This machine did not check it',
    },
  ];
}

/** The one state of an agent, and the sentence for it. */
function stateOf(
  d: BackendDescriptor,
  b: Backend,
  checks: readonly AgentCheck[],
): Pick<AgentHealth, 'state' | 'summary'> {
  const problem = checks.find((c) => c.state === 'problem' && c.id !== 'sign-in');
  if (problem)
    return { state: 'problem', summary: problem.detail ?? `${problem.label} needs attention` };
  const login = checks.find((c) => c.id === 'sign-in');
  if (login?.state === 'problem')
    return {
      state: 'needs_sign_in',
      summary: d.auth?.modes.some((m) => m.mode === 'subscriptionLogin')
        ? b.installed
          ? 'Installed, but not signed in'
          : 'Not signed in on this machine'
        : 'It needs a key',
    };
  if (!b.installed)
    return {
      state: 'first_use',
      summary: 'Krama installs it the first time a run needs it. That takes a minute or so, once',
    };
  const open = checks.find((c) => c.state === 'unknown' || c.state === 'pending');
  if (open)
    return {
      state: 'unknown',
      summary:
        open.id === 'sign-in'
          ? 'Installed. Krama cannot tell whether it is signed in'
          : (open.detail ?? 'Something about it could not be checked'),
    };
  return { state: 'ready', summary: 'Installed and signed in' };
}
