import type { CloseCode, ControlError, StreamAbortCode, Violation } from '@kramahq/runner-protocol';

/** Base class of every error the link raises. */
export class LinkError extends Error {
  override name = 'LinkError';
}

/**
 * The link cannot tell whether a request reached the other end: the session was reset or closed, or the caller stopped
 * waiting. `uncertain: false` means it certainly did not (its frame was never written to any connection); then the
 * request may be made again. `uncertain: true`: the outcome is unknown, and a `replay: never` request is not opened
 * again (ADR-0030): find out another way (`agent.list`, `GetTask`).
 */
export class OutcomeUnknownError extends LinkError {
  override name = 'OutcomeUnknownError';
  constructor(
    message: string,
    readonly reason: 'reset' | 'closed' | 'deadline',
    /** Whether the request may have reached the other end. */
    readonly uncertain: boolean,
  ) {
    super(message);
  }
}

/** A control request was answered with `err`. */
export class ControlRequestError extends LinkError {
  override name = 'ControlRequestError';
  constructor(
    readonly method: string,
    readonly error: ControlError,
  ) {
    super(`${method}: ${error.code}: ${error.message}`);
  }
}

/** Thrown by a request handler to answer with a specific `err`. Anything else thrown is answered `internal`. */
export class ControlFailure extends LinkError {
  override name = 'ControlFailure';
  constructor(readonly error: ControlError) {
    super(`${error.code}: ${error.message}`);
  }
}

/** The other end (or this one) aborted an HTTP stream. */
export class StreamAbortedError extends LinkError {
  override name = 'StreamAbortedError';
  constructor(
    readonly code: StreamAbortCode,
    /** `false`: the request certainly did not reach the agent or endpoint. Absent or `true`: it may have. */
    readonly dispatched: boolean | undefined,
    readonly byPeer: boolean,
    message?: string,
  ) {
    super(message ?? `stream aborted: ${code}`);
  }
}

/** A `replay: never` request was opened a second time. The link refuses before anything is sent. */
export class ReplayRefusedError extends LinkError {
  override name = 'ReplayRefusedError';
  constructor(readonly requestId: string) {
    super(
      `Request ${requestId} is replay "never" and was already opened; it is not opened again (ADR-0030)`,
    );
  }
}

/** A frame this end was about to send broke the protocol. Nothing was sent. */
export class FrameRefusedError extends LinkError {
  override name = 'FrameRefusedError';
  constructor(readonly violations: Violation[]) {
    super(
      `frame refused: ${violations.map((v) => `${v.rule} at ${v.path || '(frame)'}: ${v.message}`).join('; ')}`,
    );
  }
}

/** Something that exists only behind a feature was asked for, and the feature is not on for this session. Nothing was sent. */
export class FeatureOffError extends LinkError {
  override name = 'FeatureOffError';
  constructor(readonly feature: string) {
    super(
      `The ${feature} feature is not on for this session; the other end would not know the frame`,
    );
  }
}

/** The link is closed for good (closed by the application, or refused by the other end without `reconnect`). */
export class LinkClosedError extends LinkError {
  override name = 'LinkClosedError';
  constructor(
    readonly code: CloseCode | 'closed',
    message?: string,
  ) {
    super(message ?? `link closed: ${code}`);
  }
}
