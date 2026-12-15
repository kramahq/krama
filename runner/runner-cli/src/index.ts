/**
 * The development entry point of the Krama runner (M13.3a): a runner on this machine connected to a control plane over a
 * WebSocket with an admin token. The real `krama runner` command (attach by signing in, a device key, a local policy,
 * start at login) comes with M13.3b to M13.3e.
 */
export * from './dev-runner.js';
export { parseDevArgs, USAGE, type DevCommand } from './args.js';
