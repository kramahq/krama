/** Why something in the Studio did not happen, in terms a route can map to a status. */
export class StudioError extends Error {
  constructor(
    readonly code: 'not_found' | 'conflict' | 'invalid' | 'forbidden' | 'precondition',
    message: string,
    readonly errors: { field: string; message: string }[] = [],
  ) {
    super(message);
    this.name = 'StudioError';
  }
}
