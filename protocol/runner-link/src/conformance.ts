import type { RescueReason } from '@kramahq/runner-protocol';

import { ControlFailure } from './errors.js';
import { ManualClock } from './clock.js';
import { RescueDesk, type RescuePoller, type RescueResponse } from './rescue.js';
import { LinkServer, type RunnerIdentity } from './server-link.js';
import { RunnerLink, type RunnerLinkOptions } from './runner-link.js';
import type { IncomingStream, OutgoingStream } from './session.js';
import {
  createMemoryPipe,
  type ConnectTarget,
  type MemoryPipe,
  type Transport,
} from './transport.js';

/**
 * A harness for the conformance kit of `@kramahq/runner-protocol` (`conformance/`). The kit is a set of scripted
 * exchanges in JSON; this file plays one against an implementation of the runner side or of the control-plane side,
 * by playing the other end. The kit's README says how an implementation must behave; this is the TypeScript runner of
 * it, and `linkRunner` / `linkServer` are the subjects for this package.
 *
 * To run the kit against another implementation (an older release, a runner in another language behind a bridge),
 * write a `SubjectFactory` for it.
 */

type Frame = Record<string, unknown>;
export type KitRole = 'runner' | 'server';

/** One step of an exchange. Exactly one of `frame`, `raw`, `rescue`, `act` or `do` is set. */
export interface KitStep {
  /**
   * A message of the rescue channel (feature `rescue`), with `from`: the runner's poll or the control plane's answer.
   * For a step of the subject it is a pattern, like `frame`; for a step of the kit it is sent as written. `null` with
   * `status`: the kit answers a poll with that HTTP status and no body.
   */
  rescue?: Record<string, unknown> | null;
  /** With `rescue`: the HTTP status of the answer (default 200). */
  status?: number;
  /** With `do: 'dialed'`: the address the runner's last attempt went to; `null` for its own. */
  url?: string | null;
  /** The end that sends `frame` (or `raw`). The subject sends the frames of its own end; the kit sends the other's. */
  from?: KitRole;
  /** A well-formed frame. For a step of the subject: what it must send. For a step of the kit: what the kit sends. */
  frame?: Frame;
  /** Text sent as it is by the kit (not JSON, or not a frame). */
  raw?: string;
  /** Overrides applied to `frame`: dotted path to value; `$any`, `$absent`, `$positive`, `$id:name` are patterns. */
  with?: Record<string, unknown>;
  /** The subject's frame was sent but did not arrive: the connection is cut after it and later frames are lost. */
  lost?: boolean;
  /** An `ack` from the subject is optional unless this is set. */
  required?: boolean;
  /** `frame` is deliberately not a valid frame (so a replay of the exchange does not validate it). */
  invalid?: boolean;

  /**
   * The application at end `by` does something that makes the subject send frames. Only run when `by` is the subject.
   * `nudge`: the control plane wants the runner now (it answers a held rescue poll with `retry`).
   */
  act?: 'request' | 'event' | 'openStream' | 'nudge';
  by?: KitRole;
  method?: string;
  params?: unknown;
  event?: string;
  data?: unknown;
  /** The `http.open` fields without `t`, `seq` and `stream`. */
  open?: Record<string, unknown>;
  /** Body of the opened stream, sent as text, then the stream ends (unless `end` is false). */
  body?: string;
  end?: boolean;
  /** `refused`: the implementation must not send the open (a `replay: never` request already opened once). */
  result?: 'sent' | 'refused';

  /**
   * `drop`: cut the connection. `advance`: move time on. `quiet`: move time on and expect nothing. `closed`. `refuse`:
   * the runner's attempts to connect fail (`ws_refused`) until `admit`. `dialed`: the runner's last attempt went to `url`.
   */
  do?: 'drop' | 'advance' | 'quiet' | 'closed' | 'refuse' | 'admit' | 'dialed';
  ms?: number;
  note?: string;
}

export interface KitApplication {
  /** What the application answers to a control request, by method. A method not listed is answered `not_found`. */
  results?: Record<string, unknown>;
  /** How the application answers an HTTP stream: after reading the whole request body. */
  streamResponse?: { status: number; headers?: [string, string][]; chunks?: string[] };
}

export interface KitExchange {
  kit: 1;
  protocol: number;
  id: string;
  title: string;
  description: string;
  runnerKind: 'inprocess' | 'client' | 'hosted';
  /** The ends this exchange can test: the implementation plays that role, the kit the other. */
  subjects: KitRole[];
  /** Capabilities the harness must have: `virtualTime` (it can move time on without waiting). */
  requires?: string[];
  /** `false` when some frames are deliberately invalid. */
  wellFormed?: boolean;
  config?: {
    server?: {
      /** The versions the control plane speaks (default: this build's). */
      protocol?: { min: number; max: number };
      /** The features the control plane knows. */
      features?: string[];
      /** The version policy put in `welcome` when the runner turned `update.policy` on. */
      update?: {
        channel: 'stable' | 'beta';
        mode: 'auto' | 'approve' | 'pinned';
        minimum?: string;
        recommended?: string;
        belowMinimum?: boolean;
      };
      /** The kind in the control plane's own records, when it differs from the exchange's `runnerKind`. */
      identityKind?: 'inprocess' | 'client' | 'hosted';
      /** The runner id the credential names, when it differs from the one in `hello`. */
      identityRunnerId?: string;
      sessionTtlMs?: number;
      /** How long the rescue desk holds a poll (feature `rescue`). */
      rescueHoldMs?: number;
    };
  };
  application?: KitApplication;
  steps: KitStep[];
}

export class ConformanceFailure extends Error {
  override name = 'ConformanceFailure';
  constructor(
    readonly exchange: string,
    readonly step: number,
    message: string,
  ) {
    super(`${exchange}, step ${step}: ${message}`);
  }
}

// ---- Subjects ---------------------------------------------------------------

/** What a subject is given to be started. */
export interface SubjectContext {
  exchange: KitExchange;
  role: KitRole;
  clock: ManualClock;
  application: KitApplication;
  /** The first `hello` of the script: how a runner subject presents itself, and who a server subject expects. */
  hello: Frame;
  /** The first `welcome` of the script: the limits, heartbeat and organisation of a server subject. */
  welcome: Frame | undefined;
  /** For a runner subject: opens the next connection. The kit holds the other end. Throws while the kit refuses. */
  dial(target?: ConnectTarget): Transport;
  /** For a runner subject that offers `rescue`: sends a rescue poll to the kit, which answers it from the script. */
  rescue: RescuePoller;
  /** The connect address a runner subject's `retry_at` is checked against. */
  home: string;
}

/** The implementation under test. */
export interface Subject {
  /** Starts it. A runner subject begins to dial. */
  start(): void;
  /** A server subject takes a new connection. */
  accept?(transport: Transport): void;
  /** A server subject with feature `rescue` receives a poll from the runner of the exchange and answers it. */
  rescue?(body: unknown): Promise<RescueResponse>;
  /** Does what the application at the subject's end was scripted to do. Returns what became of an `openStream`. */
  act(step: KitStep): Promise<'sent' | 'refused' | undefined>;
  stop(): void;
}

export type SubjectFactory = (context: SubjectContext) => Subject;

type Headers = [string, string][];

async function serveStream(
  stream: IncomingStream,
  response: NonNullable<KitApplication['streamResponse']> | undefined,
): Promise<void> {
  try {
    await stream.body.bytes();
    await stream.respond(response?.status ?? 200, (response?.headers ?? []) as Headers);
    for (const chunk of response?.chunks ?? []) await stream.write(chunk);
    await stream.end();
  } catch {
    // The stream was aborted or the session ended: nothing to answer.
  }
}

const answer = (application: KitApplication, method: string): unknown => {
  const results = application.results ?? {};
  if (method in results) return results[method];
  throw new ControlFailure({
    code: 'not_found',
    message: `No answer scripted for ${method}`,
    retryable: false,
  });
};

async function perform(
  step: KitStep,
  target: {
    request?: (method: string, params: unknown) => Promise<unknown>;
    emit?: (event: string, data: unknown) => Promise<void>;
    openStream: (open: never) => OutgoingStream;
  },
): Promise<'sent' | 'refused' | undefined> {
  if (step.act === 'request') {
    target.request!(step.method!, step.params).catch(() => undefined);
    return undefined;
  }
  if (step.act === 'event') {
    target.emit!(step.event!, step.data).catch(() => undefined);
    return undefined;
  }
  let stream: OutgoingStream;
  try {
    stream = target.openStream(step.open as never);
  } catch {
    return 'refused';
  }
  stream.response.catch(() => undefined);
  stream.done.catch(() => undefined);
  void (async () => {
    if (step.body !== undefined) await stream.write(step.body);
    if (step.end !== false) await stream.end();
  })().catch(() => undefined);
  return 'sent';
}

/** The runner side of `@kramahq/runner-link` as a subject. */
export const linkRunner: SubjectFactory = (ctx) => {
  const hello = ctx.hello as {
    runner: RunnerLinkOptions['runner'];
    capabilities: RunnerLinkOptions['capabilities'];
    protocol?: { min: number; max: number };
    features?: string[];
  };
  const offersRescue = (hello.features ?? []).includes('rescue');
  const link = new RunnerLink({
    connect: (target) => Promise.resolve(ctx.dial(target)),
    runner: hello.runner,
    capabilities: hello.capabilities,
    ...(hello.protocol ? { protocol: hello.protocol } : {}),
    features: hello.features ?? [],
    clock: ctx.clock,
    random: () => 0,
    backoff: { initialMs: 10, maxMs: 200 },
    ...(offersRescue
      ? {
          rescue: {
            poll: ctx.rescue,
            classify: (e: unknown) => (e as { reason?: RescueReason }).reason ?? 'unknown',
            home: ctx.home,
            backoff: { initialMs: 100, maxMs: 1000 },
          },
        }
      : {}),
    handlers: {
      request: (req) => answer(ctx.application, req.method),
      stream: (s) => void serveStream(s, ctx.application.streamResponse),
    },
  });
  return {
    start: () => void link.start().catch(() => undefined),
    act: (step) =>
      perform(step, {
        request: (m, p) => link.request(m as never, p as never),
        emit: (e, d) => link.emit(e as never, d as never),
        openStream: (open) => link.openStream(open),
      }),
    stop: () => link.close(),
  };
};

/** The control-plane side of `@kramahq/runner-link` as a subject. */
export const linkServer: SubjectFactory = (ctx) => {
  const cfg = ctx.exchange.config?.server ?? {};
  const welcome = (ctx.welcome ?? {}) as {
    limits?: never;
    heartbeat?: { intervalMs: number; timeoutMs: number };
  };
  const hello = ctx.hello as { runner: { id: string } };
  const identity = (): RunnerIdentity => ({
    orgId: String((ctx.welcome as { orgId?: string } | undefined)?.orgId ?? 'org_kit'),
    runnerId: cfg.identityRunnerId ?? hello.runner.id,
    kind: cfg.identityKind ?? ctx.exchange.runnerKind,
  });
  const desk = new RescueDesk({
    clock: ctx.clock,
    ...(cfg.rescueHoldMs ? { holdMs: cfg.rescueHoldMs } : {}),
  });
  const server = new LinkServer({
    clock: ctx.clock,
    ...(cfg.protocol ? { protocol: cfg.protocol } : {}),
    features: cfg.features ?? [],
    ...(cfg.update ? { update: () => ({ belowMinimum: false, ...cfg.update! }) as never } : {}),
    ...(welcome.limits ? { limits: welcome.limits } : {}),
    ...(welcome.heartbeat ? { heartbeat: welcome.heartbeat } : {}),
    ...(cfg.sessionTtlMs ? { sessionTtlMs: cfg.sessionTtlMs } : {}),
    now: () =>
      String(
        (ctx.welcome as { serverTime?: string } | undefined)?.serverTime ?? '2026-12-16T09:05:00Z',
      ),
    handlers: {
      request: (_s, req) => answer(ctx.application, req.method),
      event: () => undefined,
      stream: (_s, st) => void serveStream(st, ctx.application.streamResponse),
    },
  });
  server.on('session', ({ session }) => desk.connected(session.runnerId));
  return {
    start: () => undefined,
    accept: (t) => server.accept(t, identity()),
    rescue: (body) => desk.poll(identity(), body),
    act: (step) => {
      if (step.act === 'nudge') {
        desk.nudge(identity().runnerId);
        return Promise.resolve(undefined);
      }
      const session = server.session(identity().runnerId);
      if (!session) throw new Error('the control plane has no session to act on');
      return perform(step, {
        request: (m, p) => session.request(m as never, p as never),
        openStream: (open) => session.openStream(open),
      });
    },
    stop: () => {
      desk.close();
      server.close();
    },
  };
};

// ---- Patterns ---------------------------------------------------------------

const PATTERN_ID = /^\$id:([A-Za-z0-9_]+)$/;

/** Sets `value` at a dotted path (numbers index arrays). */
function setPath(target: unknown, path: string, value: unknown): void {
  const parts = path.split('.');
  let node = target as Record<string, unknown>;
  for (const [i, part] of parts.entries()) {
    if (i === parts.length - 1) node[part] = value;
    else {
      node[part] ??= /^\d+$/.test(parts[i + 1]!) ? [] : {};
      node = node[part] as Record<string, unknown>;
    }
  }
}

const isPattern = (v: unknown): boolean =>
  typeof v === 'string' &&
  (v === '$any' || v === '$absent' || v === '$positive' || PATTERN_ID.test(v));

/** What the subject must send: the frame with its overrides, patterns included. */
function expectedFrame(step: KitStep): Frame {
  const frame = structuredClone(step.frame ?? {});
  for (const [path, value] of Object.entries(step.with ?? {})) setPath(frame, path, value);
  return frame;
}

const getPath = (target: unknown, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>((n, part) => (n as Record<string, unknown> | undefined)?.[part], target);

/**
 * What the kit sends: the frame with the overrides that are plain values. A `$id:name` override sends the value the
 * name captured, or, when nothing was captured yet, the frame's own value (which then becomes what the name stands
 * for). The other patterns only describe what a subject may send and are left out.
 */
function framesToSend(step: KitStep, captures: Map<string, string>): Frame {
  const frame = structuredClone(step.frame ?? {});
  for (const [path, value] of Object.entries(step.with ?? {})) {
    const m = typeof value === 'string' ? PATTERN_ID.exec(value) : null;
    if (m) {
      if (!captures.has(m[1]!)) captures.set(m[1]!, String(getPath(frame, path)));
      setPath(frame, path, captures.get(m[1]!));
    } else if (!isPattern(value)) setPath(frame, path, value);
  }
  return frame;
}

/** Returns what differs, or `undefined` when `actual` matches `pattern` (every key of the pattern, extra keys allowed). */
function mismatch(
  pattern: unknown,
  actual: unknown,
  captures: Map<string, string>,
  path = '',
  pending: Map<string, string> = new Map(),
): string | undefined {
  const at = path || '(frame)';
  if (pattern === '$any') return undefined;
  if (pattern === '$absent') return actual === undefined ? undefined : `${at}: expected nothing`;
  if (pattern === '$positive')
    return Number.isInteger(actual) && (actual as number) > 0
      ? undefined
      : `${at}: expected a positive integer, got ${JSON.stringify(actual)}`;
  if (typeof pattern === 'string') {
    const m = PATTERN_ID.exec(pattern);
    if (m) {
      if (typeof actual !== 'string')
        return `${at}: expected a string, got ${JSON.stringify(actual)}`;
      const known = captures.get(m[1]!) ?? pending.get(m[1]!);
      if (known === undefined) pending.set(m[1]!, actual);
      else if (known !== actual) return `${at}: expected ${known}, got ${actual}`;
      return undefined;
    }
  }
  if (Array.isArray(pattern)) {
    if (!Array.isArray(actual) || actual.length !== pattern.length)
      return `${at}: expected ${JSON.stringify(pattern)}, got ${JSON.stringify(actual)}`;
    for (const [i, p] of pattern.entries()) {
      const d = mismatch(p, actual[i], captures, `${path}[${i}]`, pending);
      if (d) return d;
    }
    return undefined;
  }
  if (pattern && typeof pattern === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual))
      return `${at}: expected an object, got ${JSON.stringify(actual)}`;
    for (const [k, p] of Object.entries(pattern)) {
      const d = mismatch(
        p,
        (actual as Record<string, unknown>)[k],
        captures,
        path ? `${path}.${k}` : k,
        pending,
      );
      if (d) return d;
    }
    return undefined;
  }
  return pattern === actual
    ? undefined
    : `${at}: expected ${JSON.stringify(pattern)}, got ${JSON.stringify(actual)}`;
}

// ---- The run ----------------------------------------------------------------

/** Frames that carry no number and depend on timing: a subject may send more of them than a script lists. */
const NOISE = new Set(['ack', 'ping', 'pong']);
const POLL_MS = 50;
const WAIT_MS = 4000;

interface Connection {
  pipe: MemoryPipe;
  kit: Transport;
  inbox: Frame[];
  closed: boolean;
}

export interface RunOptions {
  /** The subject to test. Default: this package's own end for the role. */
  subject?: SubjectFactory;
  /** What this run can do (`virtualTime` is always true for the built-in clock). */
  supports?: string[];
}

/** Whether this exchange tests the role, with what the harness can do. */
export function exchangeApplies(
  ex: KitExchange,
  role: KitRole,
  supports: string[] = ['virtualTime'],
): boolean {
  return ex.subjects.includes(role) && (ex.requires ?? []).every((r) => supports.includes(r));
}

/** Plays one exchange against a subject in `role`. Throws `ConformanceFailure` at the first step that differs. */
export async function runExchange(
  ex: KitExchange,
  role: KitRole,
  options: RunOptions = {},
): Promise<void> {
  const clock = new ManualClock();
  const captures = new Map<string, string>();
  const kitRole: KitRole = role === 'runner' ? 'server' : 'runner';
  let conn: Connection | undefined;
  let dials = 0;
  let index = -1;
  const fail = (message: string): never => {
    throw new ConformanceFailure(ex.id, index, message);
  };

  // The rescue channel: the polls a runner subject made, and the answers a server subject gave.
  interface Poll {
    body: unknown;
    answer: (r: RescueResponse) => void;
    aborted: boolean;
    matched: boolean;
    answered: boolean;
  }
  const polls: Poll[] = [];
  const replies: { done: boolean; value?: RescueResponse }[] = [];
  // An exchange that starts by refusing refuses the very first attempt, made when the subject starts.
  let refusing = ex.steps[0]?.do === 'refuse' && ex.steps[0].by !== 'server';
  let lastDial: string | undefined;
  const home = 'wss://kit.example/api/v1/runners/connect';
  const rescue: RescuePoller = (body, { signal }) =>
    new Promise<RescueResponse>((resolve, reject) => {
      const p: Poll = { body, answer: resolve, aborted: false, matched: false, answered: false };
      polls.push(p);
      signal.addEventListener(
        'abort',
        () => {
          p.aborted = true;
          reject(new Error('the poll was given up'));
        },
        { once: true },
      );
    });

  const connect = (target?: ConnectTarget): Transport => {
    lastDial = target?.url.href;
    if (refusing) {
      dials++;
      throw Object.assign(new Error('the kit refuses the WebSocket'), { reason: 'ws_refused' });
    }
    const pipe = createMemoryPipe({ clock });
    const c: Connection = { pipe, kit: pipe.a, inbox: [], closed: false };
    pipe.a.onMessage((text) => {
      try {
        c.inbox.push(JSON.parse(text) as Frame);
      } catch {
        c.inbox.push({ t: '(not json)', text });
      }
    });
    pipe.a.onClose(() => (c.closed = true));
    conn = c;
    dials++;
    return pipe.b;
  };

  const firstFrame = (from: KitRole, t: string) =>
    ex.steps.find((s) => s.from === from && s.frame?.t === t)?.frame;
  const hello =
    firstFrame('runner', 'hello') ??
    (role === 'server'
      ? { runner: { id: ex.config?.server?.identityRunnerId ?? 'rnr_kit' } }
      : undefined);
  if (!hello) throw new ConformanceFailure(ex.id, 0, 'the exchange has no hello');
  const factory = options.subject ?? (role === 'runner' ? linkRunner : linkServer);
  const subject = factory({
    exchange: ex,
    role,
    clock,
    application: ex.application ?? {},
    hello,
    welcome: firstFrame('server', 'welcome'),
    dial: connect,
    rescue,
    home,
  });

  /** Runs what is due and moves time on until `ready()`, for at most `WAIT_MS`. */
  const until = async (ready: () => boolean): Promise<boolean> => {
    await clock.flush();
    for (let waited = 0; !ready(); waited += POLL_MS) {
      if (waited >= WAIT_MS) return false;
      await clock.advance(POLL_MS);
    }
    return true;
  };

  const numbered = (c: Connection | undefined): Frame[] =>
    (c?.inbox ?? []).filter((f) => !NOISE.has(String(f.t)));

  try {
    subject.start();
    for (const [i, step] of ex.steps.entries()) {
      index = i;
      if (step.by !== undefined && step.by !== role) continue;
      if (step.act) {
        await clock.flush();
        const outcome = await subject.act(step);
        await clock.flush();
        const wanted = step.result ?? 'sent';
        if (step.act === 'openStream' && outcome !== wanted)
          fail(
            `the open was ${outcome === 'refused' ? 'refused' : 'sent'}; expected it to be ${wanted}`,
          );
        continue;
      }

      if (step.do === 'drop') {
        conn?.pipe.disconnect();
        conn = undefined;
        await clock.flush();
        continue;
      }
      if (step.do === 'advance') {
        await clock.advance(step.ms ?? 0);
        continue;
      }
      if (step.do === 'quiet') {
        const before = dials;
        await clock.advance(step.ms ?? 0);
        if (numbered(conn).length > 0)
          fail(`unexpected frame ${JSON.stringify(numbered(conn)[0])}`);
        if (dials !== before) fail('the runner connected again');
        if (polls.some((p) => !p.matched && !p.aborted))
          fail('the runner polled the rescue channel');
        if (replies.some((r) => r.done)) fail('the control plane answered the rescue poll');
        continue;
      }
      if (step.do === 'closed') {
        if (!(await until(() => conn?.closed === true))) fail('the connection was not closed');
        conn = undefined;
        continue;
      }
      if (step.do === 'refuse' || step.do === 'admit') {
        refusing = step.do === 'refuse';
        continue;
      }
      if (step.do === 'dialed') {
        await clock.flush();
        if (lastDial !== (step.url ?? undefined))
          fail(
            `the last attempt went to ${lastDial ?? 'its own address'}, not ${step.url ?? 'its own'}`,
          );
        continue;
      }

      if (step.rescue !== undefined) {
        await clock.flush();
        if (step.from === kitRole && role === 'runner') {
          // The kit answers the poll the runner is waiting on.
          const p = polls.find((x) => x.matched && !x.answered && !x.aborted);
          if (!p) fail('there is no poll to answer');
          p!.answered = true;
          p!.answer({ status: step.status ?? 200, ...(step.rescue ? { body: step.rescue } : {}) });
          await clock.flush();
          continue;
        }
        if (step.from === kitRole) {
          // The kit polls the control plane.
          const r: { done: boolean; value?: RescueResponse } = { done: false };
          replies.push(r);
          void subject.rescue!(step.rescue).then((v) => Object.assign(r, { done: true, value: v }));
          await clock.flush();
          continue;
        }
        if (step.from !== role) fail('the step does not say which end sends it');
        if (role === 'runner') {
          let p: Poll | undefined;
          const ok = await until(() => {
            p = polls.find((x) => !x.matched && !x.aborted);
            return p !== undefined;
          });
          if (!ok) fail('the runner did not poll the rescue channel');
          const d = mismatch(step.rescue ?? {}, p!.body, captures);
          if (d) fail(`${d}\n    got ${JSON.stringify(p!.body)}`);
          p!.matched = true;
          continue;
        }
        const ok = await until(() => replies[0]?.done === true);
        if (!ok) fail('the control plane did not answer the rescue poll');
        const got = replies.shift()!.value!;
        if (got.status !== (step.status ?? 200))
          fail(
            `the answer was ${got.status}, not ${step.status ?? 200}: ${JSON.stringify(got.body)}`,
          );
        const d = mismatch(step.rescue ?? {}, got.body, captures);
        if (d) fail(`${d}\n    got ${JSON.stringify(got.body)}`);
        continue;
      }

      if (step.from === kitRole) {
        // The kit's turn. What the subject has sent so far is checked when a step expects it, in order.
        await clock.flush();
        if (step.lost) continue;
        if (!conn || conn.closed) {
          if (role === 'server') subject.accept!(connect());
          else if (!(await until(() => conn !== undefined && !conn.closed)))
            fail('the runner did not connect');
        }
        const text = step.raw ?? JSON.stringify(framesToSend(step, captures));
        conn!.kit.send(text);
        await clock.flush();
        continue;
      }

      // The subject's turn: it must send this frame.
      if (step.from !== role || !step.frame) fail('the step does not say which end sends it');
      const pattern = expectedFrame(step);
      const want = String(pattern.t);
      if (want === 'ack' && !step.required) continue;
      let found: Frame | undefined;
      let difference: string | undefined;
      const pending = new Map<string, string>();
      const ready = (): boolean => {
        const inbox = conn?.inbox;
        if (!inbox) return false;
        while (inbox.length > 0) {
          const head = inbox[0]!;
          pending.clear();
          const d = mismatch(pattern, head, captures, '', pending);
          if (!d) {
            found = inbox.shift();
            return true;
          }
          if (NOISE.has(String(head.t))) {
            inbox.shift();
            continue;
          }
          difference = `${d}\n    got ${JSON.stringify(head)}`;
          return true;
        }
        return false;
      };
      const got = await until(ready);
      if (!got) fail(`no ${want} frame arrived`);
      if (!found)
        fail(
          `${difference ?? 'a different frame arrived'}\n    expected ${JSON.stringify(pattern)}`,
        );
      for (const [k, v] of pending) captures.set(k, v);
      if (step.lost) {
        conn?.pipe.disconnect();
        conn = undefined;
        await clock.flush();
      }
    }
    index = ex.steps.length;
    await clock.flush();
    const extra = numbered(conn)[0];
    if (extra) fail(`unexpected frame at the end: ${JSON.stringify(extra)}`);
    const poll = polls.find((p) => !p.matched && !p.aborted);
    if (poll) fail(`unexpected rescue poll: ${JSON.stringify(poll.body)}`);
    if (replies.some((r) => r.done)) fail('unexpected rescue answer at the end');
  } finally {
    subject.stop();
  }
}
