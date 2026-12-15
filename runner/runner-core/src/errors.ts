import type { ControlErrorCode } from '@kramahq/runner-protocol';

/** A request the runner refuses or cannot carry out, with the protocol's code for it. */
export class RunnerError extends Error {
  constructor(
    readonly code: ControlErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RunnerError';
  }
}
