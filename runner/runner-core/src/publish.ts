import type { AgentCallRequest, AgentStatusEvent, EndpointRequest } from './upstream.js';

/**
 * Everything that leaves the runner for the control plane, before it leaves. Answers coming back are not frames here:
 * they enter the runner.
 */
export type OutgoingFrame =
  | { kind: 'endpoint.request'; request: EndpointRequest }
  /** An agent's call to an agent on another runner, on its way to the control plane to be relayed. */
  | { kind: 'agent.call'; request: AgentCallRequest }
  | { kind: 'agent.status'; event: AgentStatusEvent };

/**
 * The one function every outgoing frame passes through (ADR-0035, "Data"). Redaction rules and the masking of local
 * secret values belong here, so they apply to every backend in one place. It returns the frame to send; it may change
 * it but not drop it. A spooled frame passes through it once, before it is spooled, so a spool never holds what the
 * function would have removed.
 */
export type Publish = (frame: OutgoingFrame) => OutgoingFrame;

/** Sends every frame as it is. Redaction is a later task. */
export const publishAsIs: Publish = (frame) => frame;
