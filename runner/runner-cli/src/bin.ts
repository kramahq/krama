#!/usr/bin/env node
import { USAGE, parseDevArgs } from './args.js';
import { createDevRunner } from './dev-runner.js';

const [command, ...rest] = process.argv.slice(2);
if (command !== 'connect' || rest.includes('--help') || rest.includes('-h')) {
  console.log(USAGE);
  process.exit(command === 'connect' || command === '--help' ? 0 : 2);
}

try {
  const { options } = parseDevArgs(rest);
  console.log(
    'DEVELOPMENT ONLY: this runner connects with an admin token and has no local policy.',
  );
  const runner = createDevRunner({ ...options, log: (line) => console.log(line) });
  const stop = () => void runner.stop().finally(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await runner.start();
} catch (e) {
  console.error((e as Error).message);
  process.exit(2);
}
