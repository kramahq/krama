import { ControlFailure } from '@kramahq/runner-link';
import type { RunnerKind } from '@kramahq/runner-protocol';
import type { AgentBinding } from './hub.js';

/** A secret store as the broker sees it: the values of one organisation. Today the server's `SecretResolver`. */
export type OrgSecretStore = (orgId: string, ref: string) => Promise<string | undefined>;

/** What the broker did for a request, for the audit. Never a value. */
export interface BrokerRecord {
  orgId: string;
  runnerId: string;
  runId: string;
  agentInstanceId: string;
  /** The references whose values were handed over. */
  issued: string[];
  /** The references that have no value in the organisation's store. */
  missing: string[];
}

export interface SecretBrokerOptions {
  /** The organisation's secret store. */
  store: OrgSecretStore;
  /** Told each value before it is handed over, so the control plane masks it in its own records too. */
  mask?: (value: string, ref: string) => void;
  /** Told what was issued, by reference. */
  record?: (r: BrokerRecord) => void;
}

/** The caller of `secret.request`, as the hub knows it from the link, not from the request. */
export interface BrokerCaller {
  runnerId: string;
  orgId: string;
  kind: RunnerKind;
}

/**
 * The control plane's answer to a runner's `secret.request` (ADR-0035: credentials are fetched, not mounted).
 *
 * - Values go only to a `hosted` runner. A client or in-process runner resolves references itself and is told so
 *   (`secret_values_forbidden`); the link's frame check enforces the same on the wire.
 * - The request is scoped to organisation, run and agent. The hub's own record of the agent decides: the agent must be
 *   one this runner was asked to start, in this organisation, for this run, and not stopped.
 * - Only the references the agent's spawn named are served, and only from its own organisation's store.
 */
export class SecretBroker {
  constructor(private readonly o: SecretBrokerOptions) {}

  async answer(
    caller: BrokerCaller,
    req: { runId: string; agentInstanceId: string; refs: readonly string[] },
    binding: AgentBinding | undefined,
  ): Promise<{ secrets: { ref: string; secretValue: string }[]; missing: string[] }> {
    if (caller.kind !== 'hosted')
      throw new ControlFailure({
        code: 'secret_values_forbidden',
        message: 'This runner resolves secret references itself',
        retryable: false,
      });
    if (
      !binding ||
      binding.stopped ||
      binding.runnerId !== caller.runnerId ||
      binding.orgId !== caller.orgId ||
      binding.runId !== req.runId ||
      binding.agentInstanceId !== req.agentInstanceId
    )
      throw new ControlFailure({
        code: 'forbidden',
        message: 'Not an agent of this runner',
        retryable: false,
      });
    const refs = [...new Set(req.refs)];
    for (const ref of refs)
      if (!binding.secretRefs.includes(ref))
        throw new ControlFailure({
          code: 'forbidden',
          message: `The spawn did not name ${ref}`,
          retryable: false,
        });
    const secrets: { ref: string; secretValue: string }[] = [];
    const missing: string[] = [];
    for (const ref of refs) {
      const v = await this.o.store(binding.orgId, ref);
      if (v === undefined) missing.push(ref);
      else {
        this.o.mask?.(v, ref);
        secrets.push({ ref, secretValue: v });
      }
    }
    this.o.record?.({
      orgId: binding.orgId,
      runnerId: caller.runnerId,
      runId: binding.runId,
      agentInstanceId: binding.agentInstanceId,
      issued: secrets.map((s) => s.ref),
      missing,
    });
    return { secrets, missing };
  }
}
