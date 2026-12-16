import { mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  isNewerVersion,
  parseVersion,
  type ReleaseChannel,
  type UpdateNotice,
} from '@kramahq/runner-protocol';
import { ReleaseError, downloadExecutable, fetchManifest, type ReleaseClient } from './release.js';
import type { VersionStore } from './versions.js';

/** The exit code of a runner that unpacked a newer version and wants the launcher to start it. */
export const EXIT_UPDATED = 20;

/** What a runner reports about an update with `runner.update`. */
export interface UpdateReport {
  state: 'downloading' | 'draining' | 'updated' | 'rolled_back' | 'failed';
  version?: string;
  other?: string;
  detail?: string;
}

export interface UpdaterDeps {
  /** The version this program is. */
  version: string;
  store: VersionStore;
  client: () => Promise<ReleaseClient>;
  /** Tells the control plane. Never throws into the updater. */
  report(r: UpdateReport): void;
  /**
   * Stops taking new runs, waits for the active ones for up to the window, and resolves with how many were still going when
   * it gave up (0: all finished).
   */
  drain(windowMs: number): Promise<number>;
  /** Ends this runner with `EXIT_UPDATED`: stops it cleanly and exits. */
  finish(): void;
  /** Checks that a fetched program starts and says it is `version` (a smoke test). `undefined`: ok, else the problem. */
  check(program: string, version: string): Promise<string | undefined>;
  now(): Date;
  log(line: string): void;
  /** How long active runs may finish before the runner restarts anyway. Default 10 minutes. */
  drainWindowMs?: number;
}

export interface UpdateAnswer {
  state: 'accepted' | 'current' | 'declined';
  detail?: string;
}

/**
 * The runner's side of a self-update (spec 5a.6). The control plane says only that a version is wanted. The runner decides
 * everything else itself: it never goes back, never takes a version that failed on this machine, fetches the signed manifest
 * from the fixed release host, checks the signature (a key the control plane does not hold) and the SHA-256, unpacks the
 * program next to the current one, stops taking new runs, lets active runs finish within a window and exits with
 * `EXIT_UPDATED`. The launcher switches and starts it, and goes back if it does not come up healthy.
 */
export class Updater {
  private working: string | undefined;
  private channel: ReleaseChannel = 'stable';

  constructor(private readonly d: UpdaterDeps) {}

  /** The policy of `welcome`: the channel this machine follows. */
  notice(n: UpdateNotice | undefined): void {
    if (n) this.channel = n.channel;
  }

  get updating(): boolean {
    return this.working !== undefined;
  }

  /** `update.available`. Answers at once; the work goes on in the background. */
  async available(req: {
    version: string;
    channel: ReleaseChannel;
    reason: string;
  }): Promise<UpdateAnswer> {
    const v = req.version;
    if (!parseVersion(v)) return { state: 'declined', detail: 'That is not a version' };
    // No downgrade, and no sideways move: only a strictly newer version is ever taken.
    if (!isNewerVersion(v, this.d.version))
      return { state: 'current', detail: `Already on ${this.d.version}` };
    if (req.channel !== this.channel)
      return { state: 'declined', detail: `This machine follows the ${this.channel} channel` };
    if ((await this.d.store.bad()).includes(v))
      return { state: 'declined', detail: `${v} did not work on this machine before` };
    if (this.working === v) return { state: 'accepted' };
    if (this.working) return { state: 'declined', detail: `Already updating to ${this.working}` };
    this.working = v;
    void this.apply(v, req.reason).catch((e: unknown) => {
      this.working = undefined;
      const text = e instanceof Error ? e.message : String(e);
      this.d.log(`Update to ${v} failed: ${text}`);
      this.d.report({ state: 'failed', version: v, detail: text.slice(0, 500) });
    });
    return { state: 'accepted' };
  }

  private async apply(version: string, reason: string): Promise<void> {
    this.d.report({ state: 'downloading', version });
    this.d.log(`Updating to ${version}...`);
    const client = await this.d.client();
    const { manifest, bytes, signature } = await fetchManifest(client, version, this.channel);
    const staged = await this.d.store.stage();
    try {
      const program = join(staged, basename(this.d.store.programOf(version)));
      await downloadExecutable(client, manifest, program);
      await writeFile(join(staged, 'release.json'), bytes);
      await writeFile(join(staged, 'release.json.minisig'), signature);
      const problem = await this.d.check(program, version);
      if (problem) throw new ReleaseError(`The new version does not start: ${problem}`);
      await this.d.store.adopt(staged, version);
    } catch (e) {
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    }
    await mkdir(this.d.store.root, { recursive: true });
    await this.d.store.setPending({
      to: version,
      from: this.d.version,
      at: this.d.now().toISOString(),
      reason,
    });
    this.d.report({ state: 'draining', version });
    this.d.log(`Version ${version} is ready. Letting active work finish before restarting.`);
    const left = await this.d.drain(this.d.drainWindowMs ?? 10 * 60_000);
    if (left > 0) this.d.log(`Restarting with ${left} run(s) still going: they resume afterwards.`);
    this.d.finish();
  }
}
