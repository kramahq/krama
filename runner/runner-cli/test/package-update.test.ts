import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatPublicKey, generateKeyPair, formatSecretKey } from '../src/update/minisign.js';
import { signRelease } from '../src/update/release-tools.js';
import { Updater, type UpdateReport } from '../src/update/updater.js';
import { VersionStore } from '../src/update/versions.js';
import { releasePublicKey } from '../src/update/release-key.js';
import { executableName, targetName } from '../src/update/release.js';

// Builds two real single executables (1.0.0 and 1.1.0) with this machine's own Node, with a throwaway release key built in,
// and checks the launcher and the update on the real thing. Slow: opt in with KRAMA_SLOW_TESTS=1.
describe.skipIf(process.env['KRAMA_SLOW_TESTS'] !== '1')(
  'the launcher and an update, as real executables',
  () => {
    it('sets itself up, checks a signature, and fetches, checks and unpacks a newer version', async () => {
      const { main } = (await import('../scripts/package.mjs')) as {
        main(argv: string[]): Promise<string>;
      };
      const keys = generateKeyPair();
      const publicText = formatPublicKey(keys.publicKey);
      const build = async (version: string) => {
        const out = mkdtempSync(join(tmpdir(), `krama-rt-${version}-`));
        process.env['KRAMA_RELEASE_PUBLIC_KEY'] = publicText;
        process.env['KRAMA_RUNNER_VERSION'] = version;
        const exe = await main(['--out', out, '--node-binary', process.execPath]);
        return { out, exe };
      };
      const old = await build('1.0.0');
      const next = await build('1.1.0');
      delete process.env['KRAMA_RELEASE_PUBLIC_KEY'];
      delete process.env['KRAMA_RUNNER_VERSION'];

      // 1. The launcher sets up its own copy as the first version and hands commands to it.
      const home = mkdtempSync(join(tmpdir(), 'krama-rt-home-'));
      const env = { ...process.env, KRAMA_HOME: home };
      const status = (() => {
        try {
          return execFileSync(old.exe, ['runner', 'status'], { encoding: 'utf8', env });
        } catch (e) {
          return String((e as { stdout?: string }).stdout);
        }
      })();
      expect(status).toContain('not attached');
      const store = new VersionStore(join(home, 'runner', 'versions'), process.platform);
      expect(await store.current()).toBe('1.0.0');
      expect(await store.has('1.0.0')).toBe(true);

      // 2. The key built into the program is the one that checks a release signature.
      await signRelease({
        dir: next.out,
        version: '1.1.0',
        channel: 'stable',
        key: formatSecretKey(keys.secret),
      });
      const check = (sig: string) =>
        execFileSync(old.exe, ['runner', 'verify-release', join(next.out, 'release.json'), sig], {
          encoding: 'utf8',
          env,
        });
      expect(check(join(next.out, 'release.json.minisig'))).toContain('krama release 1.1.0 stable');
      const forged = join(next.out, 'forged.minisig');
      writeFileSync(
        forged,
        readFileSync(join(next.out, 'release.json.minisig'), 'utf8').replace('1.1.0', '9.9.9'),
      );
      expect(() => check(forged)).toThrow();

      // 3. The runner fetches the newer version from a release host, checks it, starts it once to see it is what it says, unpacks it.
      const target = targetName(process.platform, process.arch)!;
      const files = new Map<string, Buffer>();
      for (const n of ['release.json', 'release.json.minisig', executableName(target)])
        files.set(`/v1.1.0/${n}`, readFileSync(join(next.out, n)));
      const server = createServer((req, res) => {
        const body = files.get(req.url ?? '');
        res.statusCode = body ? 200 : 404;
        res.end(body);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      try {
        const reports: UpdateReport[] = [];
        let finished!: () => void;
        const done = new Promise<void>((r) => (finished = r));
        const updater = new Updater({
          version: '1.0.0',
          store,
          client: async () => ({
            fetch,
            base: `http://127.0.0.1:${port}`,
            key: releasePublicKey(publicText),
            target,
          }),
          report: (r) => reports.push(r),
          drain: async () => 0,
          finish: () => finished(),
          check: async (program, version) => {
            const out = execFileSync(program, ['runner', '--version'], { encoding: 'utf8', env });
            return out.includes(version) ? undefined : out;
          },
          now: () => new Date(),
          log: () => undefined,
        });
        expect(
          (await updater.available({ version: '1.1.0', channel: 'stable', reason: 'recommended' }))
            .state,
        ).toBe('accepted');
        await done;
        expect(reports.map((r) => r.state)).toEqual(['downloading', 'draining']);
        expect(await store.has('1.1.0')).toBe(true);
        expect(await store.pending()).toMatchObject({ to: '1.1.0', from: '1.0.0' });
      } finally {
        server.close();
        mkdirSync(home, { recursive: true });
      }
    }, 600_000);
  },
);
