import {
  RunnerCredentials,
  RunnerRevokedError,
  type RunnerIdentity,
} from '@kramahq/runner-identity';
import { WebSocketConnectError, proxyFor, stripCredentials } from '@kramahq/runner-ws';
import { dirname, join } from 'node:path';
import type { Host } from './host.js';
import { files } from './paths.js';
import { EXIT_ATTACH_AGAIN } from './login/content.js';
import type { Printer } from './output.js';
import { LocalTrust, PolicyFileError } from '@kramahq/runner-core';
import { attachAgain, explainProblem, looksStale, CLOCK_HINT } from './problems.js';
import { readSettings } from './settings.js';
import { clearState, writeState, type RunnerState } from './state.js';
import { releaseClientFor } from './update/client.js';
import { LAUNCHER_CMD_ENV } from './update/launcher-main.js';
import { Updater, EXIT_UPDATED } from './update/updater.js';
import { versionStoreAt } from './update/versions.js';

export interface RunFlags {
  caFile?: string;
  proxy?: string | false;
}

const DAY_MS = 86_400_000;

/**
 * Runs the runner in this process until it is told to stop: loads the identity, keeps the access token fresh, replaces the
 * device key when it is due, and connects to the control plane. It returns the exit code: 0 when stopped on purpose,
 * `EXIT_ATTACH_AGAIN` when the machine must be attached again (it was removed, or this machine is not attached), 1 otherwise.
 */
export async function runRunner(host: Host, p: Printer, flags: RunFlags = {}): Promise<number> {
  const paths = files(host.dirs);
  const keyStore = host.keyStore();
  const identity = await keyStore.load();
  if (!identity) {
    const settings = await readSettings(paths.settings);
    p.problem(
      `This machine is not attached to a Krama server yet. Run: krama runner connect --server ${settings?.server ?? '<address of your Krama server>'}`,
    );
    return EXIT_ATTACH_AGAIN;
  }
  const settings = await readSettings(paths.settings);
  const caFile = flags.caFile ?? settings?.caFile;
  const proxy = flags.proxy ?? settings?.proxy;
  // A policy file that cannot be understood stops the runner, with a message that says what to fix.
  let trust: LocalTrust;
  try {
    trust = LocalTrust.open(host.dirs.config);
  } catch (e) {
    if (e instanceof PolicyFileError) {
      p.problem(e.message);
      return 1;
    }
    throw e;
  }

  const credentials = new RunnerCredentials({
    identity,
    keyStore,
    ...(host.fetch ? { fetch: host.fetch } : {}),
  });
  const url = new URL(identity.resource);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';

  const state: RunnerState = {
    pid: process.pid,
    version: host.version,
    startedAt: host.now().toISOString(),
    connection: 'connecting',
    leases: [],
    updatedAt: host.now().toISOString(),
    ...(caFile ? { caFile } : {}),
  };
  const proxyUrl = proxy === false ? undefined : proxy ? new URL(proxy) : proxyFor(url, host.env);
  if (proxyUrl) state.proxy = stripCredentials(proxyUrl.href);
  // Saves run one after another, each writing the state as it is then: two overlapping writes could otherwise finish
  // in the wrong order and leave an older state on disk for good.
  let saving: Promise<void> = Promise.resolve();
  const save = () => {
    saving = saving.then(() => {
      state.updatedAt = host.now().toISOString();
      return writeState(paths.state, state).catch(() => undefined);
    });
    return saving;
  };
  const problem = (text: string) => {
    state.lastProblem = { text, at: host.now().toISOString() };
    void save();
  };

  p.detail(`Server: ${identity.issuer}`);
  p.detail(`Runner: ${identity.clientId} (${identity.name}), key ${identity.key.thumbprint}`);
  p.detail(proxyUrl ? `Proxy: ${state.proxy}` : 'Proxy: none');
  if (caFile) p.detail(`Extra certificate authorities: ${caFile}`);

  const rotation: { timer?: ReturnType<typeof setInterval> } = {};
  let exit: (code: number) => void = () => undefined;
  const done = new Promise<number>((resolve) => (exit = resolve));
  let stopping = false;
  let attachNeeded = false;

  // Updating is the launcher's business too: without one (a source checkout) nothing would start the new version.
  const store = versionStoreAt(host.dirs.config, host.platform);
  const updater: Updater | undefined = host.env[LAUNCHER_CMD_ENV]
    ? new Updater({
        version: host.version,
        store,
        client: () => releaseClientFor(host),
        report: (r) => runner.reportUpdate(r),
        drain: (ms) => runner.drain(ms),
        finish: () => void stop(EXIT_UPDATED),
        check: async (program, version) => {
          const r = await host.run(program, ['runner', '--version'], { timeoutMs: 30_000 });
          return r.code === 0 && r.stdout.includes(version)
            ? undefined
            : `it answered ${r.code === 0 ? r.stdout.trim().slice(0, 80) : `exit ${r.code}`}`;
        },
        now: () => host.now(),
        log: (l) => p.say(l),
      })
    : undefined;

  const runner = host.createRunner({
    runnerId: identity.clientId,
    name: identity.name,
    url,
    // A fresh token and proof for each connection. A runner the server no longer knows stops here, and says what to do.
    // The proof names the request it is for: the connect address (an upgrade is an HTTP GET, so `https:`), another
    // address of the service a rescue `retry_at` gave, or the rescue address (POST).
    headers: async (target) => {
      try {
        const at = target ? new URL(target.url) : undefined;
        if (at?.protocol === 'wss:') at.protocol = 'https:';
        if (at?.protocol === 'ws:') at.protocol = 'http:';
        return await credentials.connectHeaders(
          at && target && (at.href !== url.href || target.method !== 'GET')
            ? { url: at.href, method: target.method }
            : {},
        );
      } catch (e) {
        if (e instanceof RunnerRevokedError) needAttach();
        else reportSignInProblem(e);
        throw e;
      }
    },
    env: host.env,
    ...(caFile ? { caFile } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
    trust,
    dataDir: host.dirs.data,
    wrappersDir: join(dirname(host.dirs.config), 'wrappers'),
    run: host.run,
    log: (l) => p.detail(l),
    ...(updater
      ? {
          updates: {
            notice: (n) => {
              updater.notice(n);
              if (n) {
                state.update = n;
                void save();
              }
            },
            available: (req) => updater.available(req),
          },
        }
      : {}),
    onConnectError: (e: WebSocketConnectError) => {
      const text = explainProblem(e, identity.issuer) ?? e.message;
      if (text !== state.lastProblem?.text) p.say(text);
      problem(text);
    },
    onError: (e, where) =>
      p.detail(`Problem in ${where}: ${e instanceof Error ? e.message : String(e)}`),
  });

  function needAttach(): void {
    if (attachNeeded) return;
    attachNeeded = true;
    p.say(attachAgain(identity!.issuer));
    problem(attachAgain(identity!.issuer));
    void stop(EXIT_ATTACH_AGAIN);
  }
  function reportSignInProblem(e: unknown): void {
    const text = explainProblem(e, identity!.issuer);
    if (text && text !== state.lastProblem?.text) p.say(text);
    if (text) problem(text);
    else p.detail(`Sign-in problem: ${e instanceof Error ? e.message : String(e)}`);
  }

  let reportedBoot = false;
  runner.on('session', (s) => {
    state.connection = 'connected';
    if (!reportedBoot && updater) {
      reportedBoot = true;
      void reportBoot();
    }
    state.sessionId = s.id;
    state.protocol = s.protocol;
    delete state.lastProblem;
    delete state.fallback;
    void save();
    p.say(
      s.status === 'resumed'
        ? 'Connected again.'
        : s.status === 'reset'
          ? 'Connected (the server started a new session).'
          : `Connected to ${new URL(identity.issuer).host}.`,
    );
    p.detail(
      `Session ${s.id}, protocol ${s.protocol}, ${s.status}${s.reason ? `: ${s.reason}` : ''}`,
    );
  });
  runner.on('disconnected', (d) => {
    state.connection = 'offline';
    void save();
    if (d.code === 'revoked') return needAttach();
    if (d.code === 'unauthorized')
      return reportSignInProblem(
        new WebSocketConnectError('The server closed the connection: unauthorized', {
          status: 401,
        }),
      );
    p.say(`Connection lost${d.message ? `: ${d.message}` : ''}. Trying again.`);
  });
  runner.on('rescue', (r) => {
    if (r.active)
      state.fallback = {
        since: state.fallback?.since ?? host.now().toISOString(),
        reason: r.reason ?? state.fallback?.reason ?? 'unknown',
        attempts: r.attempts ?? state.fallback?.attempts ?? 0,
      };
    else delete state.fallback;
    void save();
  });
  runner.on('rejected', (r) => {
    if (r.code === 'revoked') return needAttach();
    if (r.code === 'unauthorized')
      return reportSignInProblem(
        new WebSocketConnectError(`The server turned this machine away: ${r.message}`, {
          status: 401,
        }),
      );
    p.say(`The server turned this machine away (${r.code}): ${r.message}`);
    problem(`${r.code}: ${r.message}`);
  });
  runner.on('stopped', (e) => {
    if (e.code === 'revoked') needAttach();
    else if (!stopping) void stop(e.code === 'going_away' ? 0 : 1);
  });
  runner.on('lease', (l) => {
    const at = host.now().toISOString();
    state.leases = [
      ...state.leases.filter((x) => x.runId !== l.runId && l.state !== 'released'),
      ...(l.state === 'released' ? [] : [{ runId: l.runId, state: l.state, at }]),
    ];
    void save();
  });

  /** Tells the control plane how the last update ended: this version is the new one, or the launcher went back to it. */
  async function reportBoot(): Promise<void> {
    try {
      const rollback = await store.rollbackReport();
      if (rollback) {
        runner.reportUpdate({
          state: 'rolled_back',
          version: rollback.restored,
          other: rollback.failed,
          detail: rollback.reason,
        });
        p.say(
          `Version ${rollback.failed} did not work here, so ${rollback.restored} is running again.`,
        );
        await store.clearRollbackReport();
      }
      const probation = await store.probation();
      if (probation && probation.to === host.version) {
        runner.reportUpdate({ state: 'updated', version: host.version, other: probation.from });
        p.say(`Updated to ${host.version}.`);
      }
    } catch (e) {
      p.detail(`Could not report the update: ${(e as Error).message}`);
    }
  }

  async function stop(code: number): Promise<void> {
    if (stopping) return;
    stopping = true;
    stopWatching();
    if (rotation.timer) clearInterval(rotation.timer);
    await runner.shutdown().catch(() => undefined);
    // A save still queued would write the state back after it was cleared.
    await saving;
    await clearState(paths.state).catch(() => undefined);
    exit(code);
  }

  // Tokens: renew a little before they end; a revoked runner is told so here too.
  const stopWatching: () => void = credentials.watch(
    () => undefined,
    (e) => (e instanceof RunnerRevokedError ? needAttach() : reportSignInProblem(e)),
  );
  // Keys: replace the device key when it is old (every 30 to 90 days), checked now and then daily.
  const rotateIfDue = async (): Promise<void> => {
    if (!credentials.keyIsDue()) return;
    try {
      const next: RunnerIdentity = await credentials.rotateKey();
      p.detail(`Replaced the device key: ${next.key.thumbprint}`);
    } catch (e) {
      if (e instanceof RunnerRevokedError) return needAttach();
      p.detail(`Could not replace the device key now (will try again): ${(e as Error).message}`);
    }
  };
  await rotateIfDue();
  rotation.timer = setInterval(() => void rotateIfDue(), DAY_MS);
  rotation.timer.unref();

  const offStop = host.onStopSignal(() => void stop(0));
  await save();
  p.say(`Connecting to ${new URL(identity.issuer).host}...`);
  runner.start().catch((e: unknown) => {
    if ((e as { code?: string }).code === 'revoked') return needAttach();
    reportSignInProblem(e);
    if (!stopping && !attachNeeded) p.say(`The runner stopped: ${(e as Error).message}`);
    void stop(1);
  });
  const code = await done;
  offStop();
  return code;
}

export { looksStale, CLOCK_HINT };
