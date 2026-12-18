import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as rp from '../src/index.js';

const dir = (name: string): string =>
  fileURLToPath(
    new URL(`../${name.startsWith('conformance') ? name : `fixtures/${name}`}/`, import.meta.url),
  );
const load = <T>(name: string): [string, T][] =>
  readdirSync(dir(name))
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => [f, JSON.parse(readFileSync(`${dir(name)}${f}`, 'utf8')) as T]);

interface Fixture {
  direction: rp.Direction;
  runnerKind: rp.RunnerKind;
  frame: unknown;
}
interface InvalidFixture extends Fixture {
  why: string;
  expect: rp.InvariantRule[];
}
interface KitStep {
  from?: 'runner' | 'server';
  frame?: Record<string, unknown>;
  rescue?: Record<string, unknown> | null;
  status?: number;
  raw?: string;
  act?: string;
  do?: string;
  lost?: boolean;
  invalid?: boolean;
}
interface Exchange {
  id: string;
  description: string;
  runnerKind: rp.RunnerKind;
  subjects: string[];
  wellFormed?: boolean;
  steps: KitStep[];
}
/** The steps of an exchange that are frames, with the end that sends each. */
const frameSteps = (ex: Exchange) =>
  ex.steps.filter(
    (s): s is KitStep & { from: 'runner' | 'server'; frame: Record<string, unknown> } =>
      Boolean(s.frame && s.from),
  );

const valid = load<Fixture>('valid');
const invalid = load<InvalidFixture>('invalid');
const exchanges = load<Exchange>('conformance/v1');
const frameOf = (file: string): Record<string, unknown> =>
  structuredClone(valid.find(([f]) => f === file)![1].frame) as Record<string, unknown>;
const rules = (check: rp.FrameCheck): rp.InvariantRule[] =>
  check.ok ? [] : [...new Set(check.violations.map((v) => v.rule))];

describe('runner protocol fixtures', () => {
  for (const [file, fx] of valid) {
    it(`valid/${file} passes the gate`, () => {
      const check = rp.checkFrame(fx.frame, fx);
      expect(check.ok, check.ok ? '' : JSON.stringify(check.violations, null, 2)).toBe(true);
    });
  }

  for (const [file, fx] of invalid) {
    it(`invalid/${file} is refused: ${fx.why}`, () => {
      const check = rp.checkFrame(fx.frame, fx);
      expect(check.ok).toBe(false);
      expect(rules(check)).toEqual(expect.arrayContaining(fx.expect));
    });
  }

  it('there is a valid fixture for every method, in both roles, and for every event', () => {
    const seen = new Set(
      valid.map(([, fx]) => {
        const f = fx.frame as { t: string; method?: string; event?: string };
        return `${f.t}:${f.t.startsWith('http.') ? '' : (f.method ?? f.event ?? '')}`;
      }),
    );
    for (const m of [...rp.SERVER_METHOD_NAMES, ...rp.RUNNER_METHOD_NAMES]) {
      expect(seen, `request ${m}`).toContain(`req:${m}`);
      expect(seen, `response ${m}`).toContain(`res:${m}`);
    }
    for (const e of rp.RUNNER_EVENT_NAMES) expect(seen, `event ${e}`).toContain(`evt:${e}`);
    for (const t of ['hello', 'welcome', 'reject', 'ack', 'ping', 'pong', 'close', 'credit'])
      expect(seen).toContain(`${t}:`);
    expect(seen).toContain('err:secret.request');
    for (const t of ['http.open', 'http.head', 'http.data', 'http.end', 'http.abort'])
      expect(seen).toContain(`${t}:`);
  });

  it('no fixture holds anything that looks like a real credential', () => {
    const text = [...valid, ...invalid, ...exchanges]
      .map(([, fx]) => JSON.stringify(fx))
      .join('\n');
    expect(text).not.toMatch(/sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}/);
  });
});

describe('handshake', () => {
  it('picks the highest version both ends speak', () => {
    expect(rp.negotiateProtocol({ min: 1, max: 1 })).toBe(1);
    expect(rp.negotiateProtocol({ min: 1, max: 4 }, { min: 2, max: 3 })).toBe(3);
    expect(rp.negotiateProtocol({ min: 2, max: 2 }, { min: 1, max: 5 })).toBe(2);
  });

  it('finds no version when the ranges do not meet, and says which end to update', () => {
    expect(rp.negotiateProtocol({ min: 1, max: 1 }, { min: 2, max: 3 })).toBeUndefined();
    expect(rp.negotiateProtocol({ min: 4, max: 5 }, { min: 2, max: 3 })).toBeUndefined();

    const old = rp.versionMismatch({ min: 1, max: 1 }, { min: 2, max: 3 });
    expect(old.code).toBe('version_unsupported');
    expect(old.supported).toEqual({ min: 2, max: 3 });
    expect(old.message).toContain('Update the runner');
    expect(rp.versionMismatch({ min: 4, max: 5 }, { min: 2, max: 3 }).message).toContain(
      'Update the server',
    );
    expect(rp.reject.safeParse(old).success).toBe(true);
    expect(rp.checkFrame(old, { direction: 'toRunner', runnerKind: 'client' }).ok).toBe(true);
  });

  it('turns on only the features both ends know', () => {
    expect(
      rp.negotiateFeatures(['frames.binary', 'x.new', 'frames.binary'], ['frames.binary']),
    ).toEqual(['frames.binary']);
  });

  it('this build supports the version it describes', () => {
    expect(rp.negotiateProtocol(rp.RUNNER_PROTOCOL_SUPPORTED)).toBe(rp.RUNNER_PROTOCOL_VERSION);
  });

  it('a welcome carries usable default limits', () => {
    expect(rp.linkLimits.safeParse(rp.DEFAULT_LINK_LIMITS).success).toBe(true);
    expect(rp.DEFAULT_LINK_LIMITS.maxChunkBytes * 2).toBeLessThan(
      rp.DEFAULT_LINK_LIMITS.maxFrameBytes,
    );
  });
});

describe('framing', () => {
  it('unknown fields are dropped, never passed on', () => {
    const check = rp.checkFrame(
      { ...frameOf('req-agent-stop.json'), futureField: { anything: true } },
      { direction: 'toRunner', runnerKind: 'client' },
    );
    expect(check.ok && 'futureField' in check.frame).toBe(false);
    expect(check.ok).toBe(true);
  });

  it('defaults are filled in on the parsed frame', () => {
    const check = rp.checkFrame(frameOf('req-agent-spawn-minimal.json'), {
      direction: 'toRunner',
      runnerKind: 'hosted',
    });
    if (!check.ok || check.frame.t !== 'req' || check.frame.method !== 'agent.spawn')
      throw new Error('expected a spawn');
    expect(check.frame.params.endpoints).toEqual([]);
    expect(check.frame.params.secrets).toEqual([]);
    expect(check.frame.params.unattended).toBe(false);
  });

  it('knows which frames are numbered', () => {
    const sequenced = (file: string): boolean => rp.isSequenced(frameOf(file) as rp.RunnerFrame);
    for (const f of ['hello-client', 'welcome-new', 'reject-version', 'ack', 'ping', 'pong'])
      expect(sequenced(`${f}.json`), f).toBe(false);
    expect(sequenced('close-revoked.json')).toBe(false);
    for (const f of ['credit', 'req-agent-stop', 'res-agent-stop', 'evt-agent-status', 'http-end'])
      expect(sequenced(`${f}.json`), f).toBe(true);
    expect(rp.isStreamFrame(frameOf('credit.json') as rp.RunnerFrame)).toBe(true);
    expect(rp.isStreamFrame(frameOf('req-agent-stop.json') as rp.RunnerFrame)).toBe(false);
  });

  it('counts body bytes before encoding, for credit', () => {
    expect(rp.httpDataBytes({ encoding: 'utf8', data: 'héllo' })).toBe(6);
    for (const text of ['a', 'ab', 'abc', 'abcd'])
      expect(
        rp.httpDataBytes({ encoding: 'base64', data: Buffer.from(text).toString('base64') }),
      ).toBe(text.length);
  });

  it('stream ids say who opened the stream', () => {
    expect(rp.serverStreamId.safeParse(1).success).toBe(true);
    expect(rp.serverStreamId.safeParse(2).success).toBe(false);
    expect(rp.runnerStreamId.safeParse(2).success).toBe(true);
    expect(rp.runnerStreamId.safeParse(0).success).toBe(false);
  });

  it('close, control-error and abort codes are distinct, lower-case and stable names', () => {
    for (const list of [rp.CLOSE_CODES, rp.CONTROL_ERROR_CODES, rp.STREAM_ABORT_CODES]) {
      expect(new Set(list).size).toBe(list.length);
      for (const code of list) expect(code).toMatch(/^[a-z][a-z_]*$/);
    }
  });
});

describe('invariants', () => {
  const toRunner = (runnerKind: rp.RunnerKind) => ({ direction: 'toRunner' as const, runnerKind });

  it('the catalogue has no method that reads like "run this"', () => {
    for (const m of [...rp.SERVER_METHOD_NAMES, ...rp.RUNNER_METHOD_NAMES])
      expect(rp.isExecLikeMethod(m), m).toBe(false);
    for (const m of ['agent.exec', 'shell.run', 'run_command', 'workspace.exec', 'eval'])
      expect(rp.isExecLikeMethod(m) || rp.findExecLike({ [m]: 1 }).length > 0, m).toBe(true);
  });

  it('no schema of a frame to a runner has a field that names a program', () => {
    // Every valid frame to a runner, as parsed, is free of exec-like keys: the schemas cannot express one.
    for (const [file, fx] of valid) {
      if (fx.direction !== 'toRunner') continue;
      const check = rp.checkFrame(fx.frame, fx);
      if (check.ok && check.frame.t !== 'http.data')
        expect(rp.findExecLike(check.frame), file).toEqual([]);
    }
  });

  it('finds a program hidden anywhere in a value, whatever the spelling', () => {
    expect(
      rp.findExecLike({ a: [{ Command: 'x' }], b: { 'entry-point': 'y', pre_exec: 'z' } }),
    ).toEqual(['a[0].Command', 'b.entry-point', 'b.pre_exec']);
    expect(rp.findExecLike({ server: { transport: 'STDIO' } })).toEqual(['server.transport']);
    expect(rp.findExecLike({ env: {} })).toEqual([]);
    expect(rp.findExecLike({ env: {} }, rp.CONFIG_EXEC_KEYS)).toEqual(['env']);
    expect(rp.findExecLike({ description: 'run the command in a shell' })).toEqual([]);
  });

  it('a secret value passes to a hosted runner and to no other kind', () => {
    const frame = frameOf('res-secret-request-hosted.json');
    expect(rp.checkFrame(frame, toRunner('hosted')).ok).toBe(true);
    for (const kind of ['client', 'inprocess'] as const) {
      expect(rp.maySendSecretValues(kind)).toBe(false);
      expect(rules(rp.checkFrame(frame, toRunner(kind)))).toContain('no_secret_value_off_hosted');
      expect(rp.toRunnerFrame(kind).safeParse(frame).success).toBe(false);
    }
    expect(rp.maySendSecretValues('hosted')).toBe(true);
  });

  it('a secret value hidden in any other frame to a client runner is caught', () => {
    const stop = frameOf('req-agent-stop.json');
    (stop.params as Record<string, unknown>).extra = [{ secretValue: 'x' }];
    expect(rules(rp.checkFrame(stop, toRunner('client')))).toEqual(['no_secret_value_off_hosted']);
  });

  it('a runner may ask for secrets, and a client runner is answered with an error', () => {
    const ask = frameOf('req-secret-request.json');
    expect(rp.checkFrame(ask, { direction: 'toServer', runnerKind: 'client' }).ok).toBe(true);
    expect(rp.checkFrame(frameOf('err-secret-values-forbidden.json'), toRunner('client')).ok).toBe(
      true,
    );
  });

  it('a spawn names its addresses only through stand-ins it declares', () => {
    expect(rp.endpointStandIn('mcp')).toBe('krama-standin://endpoint/mcp');
    expect(rp.agentStandIn('agt_x')).toBe('krama-standin://agent/agt_x');
    expect(
      rp.standInRefs({
        a: `${rp.endpointStandIn('events')}/agent-events`,
        b: [`${rp.agentStandIn('agt_x')}/.well-known/agent-card.json`],
        c: 'krama-standin://host/10.0.0.1',
      }),
    ).toEqual({
      endpoints: ['events'],
      agents: ['agt_x'],
      malformed: ['krama-standin://host/10'],
    });

    const spawn = frameOf('req-agent-spawn.json');
    expect(rp.spawnViolations(spawn.params)).toEqual([]);
    const params = spawn.params as { overlay: { config: Record<string, unknown> } };
    params.overlay.config.other = 'krama-standin://endpoint/artifacts/x';
    expect(rp.spawnViolations(params).map((v) => v.rule)).toEqual(['stand_in_undeclared']);
  });

  it('a spawn may set only its own environment names', () => {
    for (const ok of ['KRAMA_RUN_ID', 'A2A_MCP_PARENT_AGENT_ID'])
      expect(rp.SPAWN_ENV_NAME.test(ok), ok).toBe(true);
    for (const bad of ['PATH', 'NODE_OPTIONS', 'LD_PRELOAD', 'krama_x', 'A2A_OTHER', 'KRAMA_'])
      expect(rp.SPAWN_ENV_NAME.test(bad), bad).toBe(false);
  });

  it('the runner forwards a stream only to an agent it started for that run', () => {
    const started = new Map([
      ['agt_dev2', { runId: 'run_01J9AIDLC', status: 'busy' }],
      ['agt_old', { runId: 'run_01J9AIDLC', status: 'stopped' }],
    ]);
    const open = (agentInstanceId: string, runId = 'run_01J9AIDLC') => ({
      target: { kind: 'agent' as const, agentInstanceId: agentInstanceId as `agt_${string}` },
      runId: runId as `run_${string}`,
    });
    expect(rp.authorizeAgentStream(open('agt_dev2'), started)).toEqual({ allowed: true });
    expect(rp.authorizeAgentStream(open('agt_other'), started)).toEqual({
      allowed: false,
      code: 'agent_not_found',
      dispatched: false,
    });
    expect(rp.authorizeAgentStream(open('agt_dev2', 'run_other'), started)).toMatchObject({
      code: 'not_allowed',
    });
    expect(rp.authorizeAgentStream(open('agt_old'), started)).toMatchObject({
      code: 'agent_not_running',
    });
  });

  it('the control plane serves a stand-in only for an agent, run and endpoint it granted', () => {
    const spawned = new Map([
      ['agt_orch1', { runId: 'run_01J9AIDLC', endpoints: ['mcp', 'events'] as const }],
    ]);
    const open = (
      endpoint: rp.LogicalEndpoint,
      agentInstanceId = 'agt_orch1',
      runId = 'run_01J9AIDLC',
    ) => ({
      target: { kind: 'endpoint' as const, endpoint },
      binding: {
        runId: runId as `run_${string}`,
        agentInstanceId: agentInstanceId as `agt_${string}`,
      },
    });
    expect(rp.authorizeEndpointStream(open('mcp'), spawned)).toEqual({ allowed: true });
    expect(rp.authorizeEndpointStream(open('artifacts'), spawned)).toMatchObject({
      code: 'not_allowed',
    });
    expect(rp.authorizeEndpointStream(open('mcp', 'agt_elsewhere'), spawned)).toMatchObject({
      code: 'binding_invalid',
    });
    expect(
      rp.authorizeEndpointStream(open('mcp', 'agt_orch1', 'run_other'), spawned),
    ).toMatchObject({
      code: 'binding_invalid',
    });
  });

  it('the control plane relays a call only between declared peers of one run and organisation', () => {
    const party = (over: Partial<rp.RelayParty> = {}): rp.RelayParty => ({
      runnerId: 'rnr_hosted',
      orgId: 'org_acme',
      runId: 'run_01J9AIDLC',
      peers: [],
      ...over,
    });
    const agents = new Map<string, rp.RelayParty>([
      ['agt_orch1', party({ peers: ['agt_dev2', 'agt_other', 'agt_foreign', 'agt_gone'] })],
      ['agt_dev2', party({ runnerId: 'rnr_laptop' })],
      ['agt_rev3', party({ runnerId: 'rnr_laptop' })],
      ['agt_other', party({ runnerId: 'rnr_laptop', runId: 'run_other' })],
      ['agt_foreign', party({ runnerId: 'rnr_theirs', orgId: 'org_other' })],
      ['agt_gone', party({ runnerId: 'rnr_laptop', stopped: true })],
    ]);
    const open = (callee: string, caller = 'agt_orch1', runId = 'run_01J9AIDLC') => ({
      target: { kind: 'agent' as const, agentInstanceId: callee as `agt_${string}` },
      binding: { runId: runId as `run_${string}`, agentInstanceId: caller as `agt_${string}` },
    });
    const from = { runnerId: 'rnr_hosted', orgId: 'org_acme' };
    const check = (o: ReturnType<typeof open>, f = from) => rp.authorizeRelayStream(o, f, agents);

    expect(check(open('agt_dev2'))).toEqual({ allowed: true });
    // The caller must be an agent of the runner the stream came from, for the run it names.
    expect(check(open('agt_dev2'), { ...from, runnerId: 'rnr_laptop' })).toMatchObject({
      code: 'binding_invalid',
      dispatched: false,
    });
    expect(check(open('agt_dev2'), { ...from, orgId: 'org_other' })).toMatchObject({
      code: 'binding_invalid',
    });
    expect(check(open('agt_dev2', 'agt_orch1', 'run_other'))).toMatchObject({
      code: 'binding_invalid',
    });
    expect(check(open('agt_dev2', 'agt_nobody'))).toMatchObject({ code: 'binding_invalid' });
    // An agent of the same run that the spawn did not name as a peer is not called.
    expect(check(open('agt_rev3'))).toMatchObject({ code: 'not_allowed', dispatched: false });
    // Another run or another organisation reads exactly like an agent that does not exist, even when named as a peer.
    expect(check(open('agt_other'))).toMatchObject({ code: 'agent_not_found' });
    expect(check(open('agt_foreign'))).toMatchObject({ code: 'agent_not_found' });
    expect(check(open('agt_unknown'))).toMatchObject({ code: 'agent_not_found' });
    expect(check(open('agt_gone'))).toMatchObject({ code: 'agent_not_running', dispatched: false });
    // A callee does not get to call back unless its own spawn says so.
    expect(check(open('agt_orch1', 'agt_dev2'), { ...from, runnerId: 'rnr_laptop' })).toMatchObject(
      { code: 'not_allowed' },
    );
  });

  it('every endpoint has a rule, and a rule admits only its own paths', () => {
    expect(Object.keys(rp.ENDPOINT_RULES).sort()).toEqual(
      [...rp.logicalEndpoint.options, ...rp.RUNNER_ONLY_ENDPOINTS].sort(),
    );
    expect(rp.ENDPOINT_RULES.artifacts.path.test('/api/v1/artifacts/art_1/content?ticket=t')).toBe(
      true,
    );
    expect(rp.ENDPOINT_RULES.artifacts.path.test('/api/v1/artifacts/art_1/../../runs')).toBe(false);
    expect(rp.ENDPOINT_RULES.artifacts.path.test('/api/v1/runs')).toBe(false);
  });

  it('headers that carry credentials or steer a connection are not on either list', () => {
    const banned = ['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'host'];
    for (const h of [...banned, 'connection', 'upgrade', 'transfer-encoding', 'x-forwarded-for']) {
      expect(rp.REQUEST_HEADERS as readonly string[]).not.toContain(h);
      expect(rp.RESPONSE_HEADERS as readonly string[]).not.toContain(h);
    }
    expect(rp.requestHeaders.safeParse([['Content-Type', 'x']]).success).toBe(false);
    expect(rp.requestHeaders.safeParse([['accept', 'a\r\nhost: b']]).success).toBe(false);
  });

  it('a frame is safe to log after redaction', () => {
    const logged = JSON.stringify(rp.redactFrameForLog(frameOf('res-secret-request-hosted.json')));
    expect(logged).not.toContain('not-a-real-key');
    expect(logged).toContain('[secret]');
    const body = rp.redactFrameForLog(frameOf('http-data-utf8.json')) as { data: string };
    expect(body.data).toMatch(/^\[\d+ characters\]$/);
  });
});

describe('exchanges (sequencing and resume)', () => {
  for (const [file, ex] of exchanges) {
    it(`${file}: the frames that are not marked invalid are valid`, () => {
      expect(ex.id).toBe(file.replace(/\.json$/, ''));
      for (const step of frameSteps(ex).filter((st) => !st.invalid)) {
        const check = rp.checkFrame(step.frame, {
          direction: step.from === 'runner' ? 'toServer' : 'toRunner',
          runnerKind: ex.runnerKind,
        });
        if (!check.ok)
          throw new Error(`${String(step.frame.t)}: ${JSON.stringify(check.violations)}`);
      }
    });

    it.skipIf(ex.wellFormed === false)(
      `${file}: every frame is valid and the numbering holds`,
      () => {
        // What each end has received in order from the other, and the highest number it has ever sent.
        const received = { runner: 0, server: 0 };
        const sent = { runner: 0, server: 0 };
        let resumed = false;
        const never = new Set<string>();

        for (const [i, step] of frameSteps(ex).entries()) {
          const at = `step ${i} (${step.from}: ${String(step.frame.t)})`;
          const to = step.from === 'runner' ? 'server' : 'runner';
          const check = rp.checkFrame(step.frame, {
            direction: step.from === 'runner' ? 'toServer' : 'toRunner',
            runnerKind: ex.runnerKind,
          });
          if (!check.ok) throw new Error(`${at}: ${JSON.stringify(check.violations)}`);
          const frame = check.frame;

          if (frame.t === 'hello') {
            // The runner states exactly what it has received; nothing more, nothing less.
            expect(frame.resume?.lastReceivedSeq ?? 0, at).toBe(received.runner);
            continue;
          }
          if (frame.t === 'welcome') {
            const r = frame.session.resume;
            resumed = r.status === 'resumed';
            if (r.status === 'resumed') expect(r.lastReceivedSeq, at).toBe(received.server);
            else {
              received.runner = received.server = 0;
              sent.runner = sent.server = 0;
            }
            continue;
          }
          if (frame.t === 'ack') {
            // An end acknowledges only what it has received.
            expect(frame.ack, at).toBeLessThanOrEqual(received[step.from]);
            continue;
          }
          if (!rp.isSequenced(frame)) continue;

          if (frame.seq <= sent[step.from]) {
            // Sent before: allowed only after a resume, and only for what the other end did not get.
            expect(resumed, `${at}: a number is used again only after a resume`).toBe(true);
            expect(frame.seq, at).toBeGreaterThan(received[to]);
          } else {
            expect(frame.seq, `${at}: numbers have no gaps`).toBe(sent[step.from] + 1);
            sent[step.from] = frame.seq;
          }
          if (frame.t === 'http.open' && frame.replay === 'never') {
            // ADR-0030: a request that does something is opened once, in any session.
            expect(never.has(frame.requestId), `${at}: opened twice`).toBe(false);
            if (!step.lost) never.add(frame.requestId);
          }
          if (step.lost) continue;
          expect(frame.seq, `${at}: arrives in order`).toBe(received[to] + 1);
          received[to] = frame.seq;
        }
      },
    );
  }

  it('every step of the kit is exactly one of a frame, raw text, a rescue message, an act or a do', () => {
    for (const [file, ex] of exchanges)
      for (const [i, step] of ex.steps.entries()) {
        const kinds = [step.frame, step.raw, step.rescue, step.act, step.do].filter(
          (k) => k !== undefined,
        );
        expect(kinds.length, `${file} step ${i}`).toBe(1);
        if (step.frame || step.raw !== undefined || step.rescue !== undefined)
          expect(['runner', 'server'], `${file} step ${i}`).toContain(step.from);
      }
  });

  it('every rescue message of the kit passes the gate, except the ones marked invalid', () => {
    let seen = 0;
    for (const [file, ex] of exchanges)
      for (const [i, step] of ex.steps.entries()) {
        if (!step.rescue || step.invalid || (step.status ?? 200) !== 200) continue;
        seen++;
        // A pattern may leave fields out; what it writes must still be a valid message.
        const check =
          step.from === 'runner'
            ? rp.rescuePoll
                .partial()
                .safeParse(
                  Object.fromEntries(
                    Object.entries(step.rescue).filter(
                      ([, v]) => !(typeof v === 'string' && v.startsWith('$')),
                    ),
                  ),
                )
            : rp.checkRescueMessage('answer', step.rescue);
        expect(
          'success' in check ? check.success : check.ok,
          `${file} step ${i}: ${JSON.stringify(step.rescue)}`,
        ).toBe(true);
      }
    expect(seen).toBeGreaterThan(5);
    const invalid = exchanges
      .flatMap(([, ex]) => ex.steps)
      .filter((s) => s.rescue && s.invalid && s.from === 'runner');
    expect(invalid.length).toBeGreaterThan(0);
    for (const s of invalid) expect(rp.checkRescueMessage('poll', s.rescue).ok).toBe(false);
  });

  it('after a reset the send is not opened again; what follows is a read', () => {
    const ex = exchanges.find(([f]) => f === 'reset-then-observe.json')![1];
    const opens = frameSteps(ex)
      .map((s) => s.frame)
      .filter((f) => f.t === 'http.open');
    expect(opens.map((f) => f.replay)).toEqual(['never', 'idempotent']);
    expect(new Set(opens.map((f) => f.requestId)).size).toBe(2);
  });
});

describe('the conformance kit documentation', () => {
  it('lists every exchange of the kit', () => {
    const readme = readFileSync(
      fileURLToPath(new URL('../conformance/README.md', import.meta.url)),
      'utf8',
    );
    for (const [file, ex] of exchanges) expect(readme, file).toContain(`\`${ex.id}\``);
  });
});
