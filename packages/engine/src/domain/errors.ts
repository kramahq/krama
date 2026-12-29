import type { ProblemCode } from '@kramahq/contract';

export type DomainErrorCode =
  | 'invalid_transition'
  | 'decision_resolved'
  | 'invalid_option'
  | 'invalid_input'
  | 'input_required'
  | 'already_approved'
  | 'gate_required'
  | 'loop_cap_reached'
  | 'budget_exceeded'
  | 'backend_not_allowed'
  | 'credential_not_allowed'
  | 'external_host_not_allowed'
  | 'unknown_phase'
  | 'not_found'
  | 'roster_unsatisfied'
  | 'invalid_graph'
  | 'triggers_unavailable'
  | 'wake_cap_reached'
  | 'invalid_org'
  | 'not_a_member'
  | 'org_unavailable'
  | 'quota_exceeded'
  | 'runner_unavailable'
  | 'placement_refused';

/** Contract problem code a domain error maps to at the API edge. */
const PROBLEM: Record<DomainErrorCode, ProblemCode> = {
  invalid_transition: 'conflict',
  decision_resolved: 'decision_resolved',
  invalid_option: 'validation_failed',
  invalid_input: 'validation_failed',
  input_required: 'validation_failed',
  already_approved: 'conflict',
  gate_required: 'conflict',
  loop_cap_reached: 'conflict',
  budget_exceeded: 'budget_policy',
  backend_not_allowed: 'forbidden',
  credential_not_allowed: 'forbidden',
  external_host_not_allowed: 'forbidden',
  unknown_phase: 'not_found',
  not_found: 'not_found',
  roster_unsatisfied: 'roster_unsatisfied',
  invalid_graph: 'validation_failed',
  triggers_unavailable: 'conflict',
  wake_cap_reached: 'conflict',
  invalid_org: 'validation_failed',
  not_a_member: 'forbidden',
  org_unavailable: 'not_found',
  quota_exceeded: 'quota_exceeded',
  runner_unavailable: 'conflict',
  placement_refused: 'conflict',
};

/** A rule of the platform was violated. Never thrown for ordinary outcomes (those are return values). */
export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
  }
  get problemCode(): ProblemCode {
    return PROBLEM[this.code];
  }
}
