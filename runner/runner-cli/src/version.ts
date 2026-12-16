/** The runner's version, sent to the control plane and shown by `status`. A test keeps it equal to `package.json`. */
declare const __KRAMA_RUNNER_VERSION__: string | undefined;
export const RUNNER_VERSION: string =
  typeof __KRAMA_RUNNER_VERSION__ === 'string' ? __KRAMA_RUNNER_VERSION__ : '0.0.0';
