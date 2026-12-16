/**
 * Approving what runs on this machine, from the terminal (ADR-0035: consent is local and by digest).
 *
 * HANDOVER (M13.3e to M13.3c): the consent API lives in the runner core and is built by M13.3c. This is the thin interface
 * the commands `pending`, `approve` and `deny` need from it. Until `setConsentClientFactory` is given one, the commands say
 * plainly that approving from the terminal is not available in this build. Wiring it is one call in `src/cli.ts`.
 */
export interface PendingApproval {
  /** What `approve` and `deny` take. */
  id: string;
  /** A sentence for the person: what wants to run, and from where. */
  summary: string;
  /** For administrators: the digest and the source. */
  digest?: string;
  source?: string;
  requestedAt?: string;
}

export interface ConsentClient {
  pending(): Promise<PendingApproval[]>;
  approve(id: string): Promise<void>;
  deny(id: string): Promise<void>;
}

/** Makes the client for this machine's runner, or `undefined` when there is none to talk to. */
export type ConsentClientFactory = (host: {
  dirs: { config: string };
}) => ConsentClient | undefined;

let factory: ConsentClientFactory | undefined;

/** Called once by whatever provides the consent API (M13.3c). */
export function setConsentClientFactory(f: ConsentClientFactory | undefined): void {
  factory = f;
}

export function consentClient(host: { dirs: { config: string } }): ConsentClient | undefined {
  return factory?.(host);
}
