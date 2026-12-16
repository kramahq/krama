#!/usr/bin/env node
// The launcher entry of the npm and Homebrew routes, which install only this small program: it fetches, checks and starts the
// runner version it belongs to (see update/launcher-main.ts) and then keeps the versions up to date like the installed one.
process.env['KRAMA_LAUNCHER'] = '1';
await import('./bin.js');
