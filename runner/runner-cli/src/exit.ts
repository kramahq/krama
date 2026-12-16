import { EXIT_ATTACH_AGAIN } from './login/content.js';

/** Exit codes: 0 ok, 1 failed, 2 usage, 10 this machine must be attached again (nothing restarts the runner for it). */
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export { EXIT_ATTACH_AGAIN };
