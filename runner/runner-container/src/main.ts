#!/usr/bin/env node
import { TOKEN_VARIABLES, RunnerConfigError, readContainerConfig } from './config.js';
import { applyJoinFile } from './join-file.js';
import { startContainerRunner } from './runner.js';

const line = (text: string): void => {
  process.stderr.write(`krama-runner: ${text.replace(/\s+/g, ' ').trim().slice(0, 400)}\n`);
};

async function main(): Promise<number> {
  let config;
  try {
    // A warm sandbox waits here for its identity (see join-file.ts); any other starts at once.
    config = readContainerConfig(await applyJoinFile(process.env));
  } catch (e) {
    line(e instanceof RunnerConfigError ? e.message : 'invalid configuration');
    return 2;
  }
  // The token is held in the config's closure from here on. The environment of this process (and so of /proc/<pid>/environ
  // reads from inside the sandbox, and of every agent it starts) no longer holds it.
  for (const k of TOKEN_VARIABLES) delete process.env[k];
  let running;
  try {
    running = await startContainerRunner(config, {
      // Only the message: an error from a transport may hold the address it dialled.
      onError: (e, where) => line(`${where}: ${e instanceof Error ? e.message : String(e)}`),
    });
  } catch (e) {
    line(`cannot start: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  line(`connected as ${config.runnerId} (hosted)`);
  const stop = (signal: string) => () => {
    line(`${signal}: stopping`);
    void running.stop(signal);
  };
  process.once('SIGTERM', stop('SIGTERM'));
  process.once('SIGINT', stop('SIGINT'));
  return running.exited;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    line(`fatal: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
