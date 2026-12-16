/**
 * The Krama runner's command line (ADR-0035): `krama runner connect | status | start | pending | approve | deny | logout |
 * uninstall`, with the development entry point of M13.3a behind `connect --dev`.
 */
export * from './dev-runner.js';
export { parseDevArgs, USAGE, type DevCommand } from './args.js';
export { runnerMain, RUNNER_HELP } from './cli.js';
export { systemHost, type Host } from './host.js';
export { setConsentClientFactory, type ConsentClient, type PendingApproval } from './consent.js';
export { runnerProgram } from './launcher.js';
