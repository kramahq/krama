/**
 * A delegation over a real WebSocket between two processes, and a forced disconnect that resumes (M13.3a). The control plane
 * is `krama-demo --remote-runner` (the walking-skeleton pack, API on a loopback port, development runner endpoint on); the
 * runner is `krama-runner connect --dev`, a separate process that starts the scripted agents. A TCP proxy sits between them
 * so the test can cut the connection. These take seconds (two processes, agents that start), so they are opt-in:
 *
 *   KRAMA_SLOW_TESTS=1 pnpm -F @kramahq/server exec vitest run test/runner-ws.e2e.test.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, connect, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const enabled = process.env.KRAMA_SLOW_TESTS === '1';
const DEMO = fileURLToPath(new URL('../dist/demo/run.js', import.meta.url));

/** A child process whose output is collected line by line. */
class Proc {
  readonly lines: string[] = [];
  readonly exited: Promise<number | null>;
  private waiters: { test: (l: string) => boolean; resolve: (l: string) => void }[] = [];
  private partial = '';
  readonly child: ChildProcess;

  constructor(args: string[], env: Record<string, string> = {}) {
    this.child = spawn(process.execPath, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const feed = (chunk: Buffer) => {
      const text = this.partial + chunk.toString('utf8');
      const parts = text.split(/\r?\n/);
      this.partial = parts.pop() ?? '';
      for (const line of parts) this.push(line);
    };
    this.child.stdout!.on('data', feed);
    this.child.stderr!.on('data', feed);
    this.exited = new Promise((r) => this.child.once('exit', (code) => r(code)));
  }

  private push(line: string) {
    this.lines.push(line);
    for (const w of [...this.waiters])
      if (w.test(line)) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve(line);
      }
  }

  /** The first line, already seen or still to come, that matches. */
  waitFor(re: RegExp, ms = 60_000): Promise<string> {
    const seen = this.lines.find((l) => re.test(l));
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const t = setTimeout(
        () => reject(new Error(`Timed out waiting for ${re}\n${this.lines.slice(-30).join('\n')}`)),
        ms,
      );
      this.waiters.push({
        test: (l) => re.test(l),
        resolve: (l) => {
          clearTimeout(t);
          resolve(l);
        },
      });
    });
  }

  kill() {
    this.child.kill();
  }
  get text() {
    return this.lines.join('\n');
  }
}

/** A TCP relay in front of the server that the test can cut. */
async function relay(targetPort: number) {
  const open = new Set<Socket>();
  const server: Server = createServer((client) => {
    const up = connect(targetPort, '127.0.0.1');
    for (const s of [client, up]) {
      open.add(s);
      s.on('close', () => open.delete(s));
      s.on('error', () => s.destroy());
    }
    client.pipe(up);
    up.pipe(client);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    cut: () => {
      const n = open.size;
      for (const s of open) s.destroy();
      return n;
    },
    close: () => {
      for (const s of open) s.destroy();
      server.close();
    },
  };
}

/** The words of a printed command line, honouring double quotes. */
const words = (line: string): string[] =>
  [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

async function start() {
  const server = new Proc([DEMO, '--remote-runner', '--yes', '--mode', 'native']);
  cleanup.push(() => server.kill());
  const listening = await server.waitFor(/^Listening on http:\/\/127\.0\.0\.1:\d+/);
  const port = Number(/:(\d+)/.exec(listening)![1]);
  const command = await server.waitFor(/^\s+node .*\bconnect --dev\b/);
  const w = words(command.trim());
  const proxy = await relay(port);
  cleanup.push(() => proxy.close());
  // The runner reaches the server through the relay; its token goes in the environment, not on the command line.
  const args = [...w.slice(1)];
  args[args.indexOf('--server') + 1] = `http://127.0.0.1:${proxy.port}`;
  const tokenAt = args.indexOf('--token');
  const token = args[tokenAt + 1]!;
  args.splice(tokenAt, 2);
  const runner = new Proc(args, { KRAMA_TOKEN: token });
  cleanup.push(() => runner.kill());
  return { server, runner, proxy };
}

describe.skipIf(!enabled)('a runner in another process over a WebSocket', () => {
  it('completes a delegation run with its agents on the runner', async () => {
    const { server, runner } = await start();
    await server.waitFor(/runner rnr_\S+ connected \(new\)/);
    expect(await server.exited).toBe(0);
    expect(server.text).toContain('run completed');
    expect(server.text).toMatch(/orchestrator:\s+560 tokens/);
    expect(server.text).toMatch(/workers:\s+780 tokens, 4 calls/);
    expect(runner.text).toMatch(/Connected as rnr_/);
  });

  it('resumes after a forced disconnect in the middle of the run, without sending anything twice', async () => {
    const { server, runner, proxy } = await start();
    try {
      await server.waitFor(/runner rnr_\S+ connected \(new\)/);
      await server.waitFor(/orchestrator called author \(sub-agent\)/);
      expect(proxy.cut()).toBeGreaterThan(0);
      await runner.waitFor(/Connection lost/);
      await runner.waitFor(/Connected again/);
      expect(
        await Promise.race([server.exited, new Promise((r) => setTimeout(r, 40_000, 'hung'))]),
      ).toBe(0);
    } catch (e) {
      throw new Error(
        `${(e as Error).message}\n--- server ---\n${server.text}\n--- runner ---\n${runner.text}`,
        { cause: e },
      );
    }
    expect(server.text).toContain('connected (resumed)');
    expect(server.text).toContain('run completed');
    // Counted once each: a call sent again after the resume would add to these totals.
    expect(server.text).toMatch(/orchestrator:\s+560 tokens/);
    expect(server.text).toMatch(/workers:\s+780 tokens, 4 calls/);
  }, 120_000);
});
