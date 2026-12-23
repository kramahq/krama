#!/usr/bin/env node
// `krama-demo`: the demo's own command line. It lives in its own file, not at the bottom of run.ts behind an
// "am I the script being run" check: in the bundle of the `kramahq` package run.ts shares a file with the CLI's entry
// point, and that check would start the demo whenever `krama` runs.
import { main } from './run.js';

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
