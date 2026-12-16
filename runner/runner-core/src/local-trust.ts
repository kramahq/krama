import { mkdirSync } from 'node:fs';
import {
  ConsentStore,
  consentPath,
  type ApprovedBundle,
  type DeclinedBundle,
  type PendingConsent,
} from './consent.js';
import {
  PolicyStore,
  ensurePolicyFile,
  parsePolicy,
  policyPath,
  savePolicyFile,
  type PolicyFile,
  type PolicyState,
} from './local-policy.js';
import { describeApproved, describePending, describePolicy, type Detail } from './summary.js';

/**
 * Everything the machine decides for itself, in one place for the `krama runner` commands and the runner: the policy
 * file and the consent store of one config directory. The runner link never gets a handle to this.
 */
export class LocalTrust {
  private constructor(
    readonly configDir: string,
    readonly policy: PolicyStore,
    readonly consent: ConsentStore,
  ) {}

  /**
   * Opens a config directory. Throws `PolicyFileError` when `runner.yaml` is wrong: the runner must not start, and
   * the error's message says what to fix. A directory without a policy file uses the safe defaults.
   */
  static open(configDir: string, o: { user?: () => string } = {}): LocalTrust {
    mkdirSync(configDir, { recursive: true });
    return new LocalTrust(
      configDir,
      PolicyStore.open(policyPath(configDir)),
      new ConsentStore(consentPath(configDir), o.user ? { user: o.user } : {}),
    );
  }

  /** Creates the commented `runner.yaml` with the safe defaults if there is none. Returns whether it wrote one. */
  initPolicy(): boolean {
    const wrote = ensurePolicyFile(this.policy.path);
    this.policy.refresh(true);
    return wrote;
  }

  readPolicy(): PolicyState {
    return this.policy.state();
  }

  /** Checks policy text (as the file would hold it) without saving it. Throws `PolicyFileError`. */
  validatePolicy(text: string): PolicyFile {
    return parsePolicy(text, this.policy.path);
  }

  /** Validates and saves a policy. Only a command on this machine calls this; nothing on the link does. */
  writePolicy(policy: unknown): PolicyFile {
    const saved = savePolicyFile(this.policy.path, policy);
    this.policy.refresh(true);
    return saved;
  }

  listPending(): PendingConsent[] {
    return this.consent.pendingList();
  }

  listApproved(): ApprovedBundle[] {
    return this.consent.approvedList();
  }

  listDeclined(): DeclinedBundle[] {
    return this.consent.deniedList();
  }

  /** Looks a request up by its code or digest, to show it before it is approved. */
  find(codeOrDigest: string): PendingConsent | undefined {
    return this.consent.findPending(codeOrDigest);
  }

  /** Approves a waiting request by its short code (`7KQ-2PD`) or its digest. `undefined`: nothing is waiting under that. */
  approve(codeOrDigest: string): ApprovedBundle | undefined {
    return this.consent.approve(codeOrDigest);
  }

  /** Approves a digest before anything asked about it (an administrator). */
  approveDigest(digest: string, name: string, kind: 'agent' | 'pack' = 'agent'): ApprovedBundle {
    return this.consent.approveDigest(digest, { name, kind });
  }

  deny(codeOrDigest: string): DeclinedBundle | undefined {
    return this.consent.deny(codeOrDigest);
  }

  /** Takes a digest off the approved and declined lists, so it is asked about again. */
  forget(digest: string): boolean {
    return this.consent.forget(digest);
  }

  /** The policy, the waiting requests and the approved digests in words. */
  summary(detail: Detail = 'plain'): string {
    const state = this.policy.state();
    const out: string[] = [];
    if (state.error) out.push(`PROBLEM: ${state.error}`);
    out.push(describePolicy(state.policy, detail));
    const pending = this.listPending();
    out.push(
      pending.length
        ? `Waiting for you:\n${pending.map((p) => describePending(p, detail)).join('\n\n')}`
        : 'Nothing is waiting for your approval.',
    );
    if (detail === 'full') {
      const approved = this.listApproved();
      out.push(
        approved.length
          ? `Approved:\n${approved.map((a) => describeApproved(a, detail)).join('\n')}`
          : 'Approved: none.',
      );
    }
    return out.join('\n\n');
  }
}
