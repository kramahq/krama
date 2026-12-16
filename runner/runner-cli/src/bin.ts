#!/usr/bin/env node
import { runnerMain } from './cli.js';

// Set the code instead of calling process.exit: on Windows exiting with open connections can crash libuv.
runnerMain(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  },
);
