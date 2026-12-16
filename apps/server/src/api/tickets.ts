import { createHash, randomBytes } from 'node:crypto';
import { RelayError, RelayFailure, type Relay } from '@kramahq/engine';
import type { Principal } from './auth.js';

export const TICKET_TTL_MS = 60_000;
/** More tickets than this outstanding at once means something is minting them in a loop; the oldest are dropped. */
const MAX_OUTSTANDING = 1000;

interface Entry {
  principal: Principal;
  expiresAt: number;
  /** What the ticket is good for; none means an event stream. A ticket is refused anywhere else. */
  scope: string | undefined;
}

export interface IssueOptions {
  /** Limits the ticket to one thing, such as `artifact:art_…`; `consume` must name the same scope. */
  scope?: string;
  /** How long it lives, in milliseconds. Default: the store's. */
  ttlMs?: number;
}

/** Several servers (M13.6b): a ticket is kept by the server that made it, and any server can ask that one to spend it. */
export interface TicketPeers {
  relay: Relay;
  replicaId: string;
  live(replicaId: string): boolean;
}

/**
 * Single-use, short-lived tickets. A browser `EventSource` cannot send an `Authorization` header, so a caller with the
 * bearer token asks for a ticket and opens the stream with `?ticket=`. Krama also hands an agent a ticket scoped to one
 * artifact, as the link it downloads an attached file from. A ticket works once and only for what it was issued for,
 * and only its hash is kept.
 */
export class TicketStore {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly ttlMs: number = TICKET_TTL_MS,
    private readonly peers?: TicketPeers,
  ) {
    peers?.relay.handle('ticket.consume', (p) => {
      const q = p as { ticket: string; scope?: string };
      return this.consume(q.ticket, q.scope) ?? null;
    });
  }

  private static key(ticket: string): string {
    return createHash('sha256').update(ticket).digest('hex');
  }

  issue(principal: Principal, o: IssueOptions = {}): { ticket: string; expiresAt: string } {
    this.sweep();
    while (this.entries.size >= MAX_OUTSTANDING) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
    // Behind a load balancer the ticket may be used on another server: it says which one holds it.
    const ticket = `tk_${this.peers ? `${this.peers.replicaId}.` : ''}${randomBytes(24).toString('base64url')}`;
    const expiresAt = this.now() + (o.ttlMs ?? this.ttlMs);
    this.entries.set(TicketStore.key(ticket), { principal, expiresAt, scope: o.scope });
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  /**
   * The principal the ticket was issued to. The ticket is spent whether or not it was still valid or the right kind, so
   * a ticket for one thing cannot be tried on another and kept.
   */
  consume(ticket: string | undefined, scope?: string): Principal | undefined {
    if (!ticket) return undefined;
    const k = TicketStore.key(ticket);
    const e = this.entries.get(k);
    if (!e) return undefined;
    this.entries.delete(k);
    return e.expiresAt > this.now() && e.scope === scope ? e.principal : undefined;
  }

  /** `consume`, for a ticket that another server may hold: it is spent there, once. */
  async consumeAnywhere(
    ticket: string | undefined,
    scope?: string,
  ): Promise<Principal | undefined> {
    const holder = this.peers && ticket ? /^tk_([^.]+)\./.exec(ticket)?.[1] : undefined;
    if (!this.peers || !holder || holder === this.peers.replicaId)
      return this.consume(ticket, scope);
    if (!this.peers.live(holder)) return undefined;
    try {
      return (
        ((await this.peers.relay.call(
          holder,
          'ticket.consume',
          { ticket, scope },
          { deadlineMs: 5_000 },
        )) as Principal | null) ?? undefined
      );
    } catch (e) {
      if (e instanceof RelayError || e instanceof RelayFailure) return undefined;
      throw e;
    }
  }

  get size(): number {
    return this.entries.size;
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, e] of this.entries) if (e.expiresAt <= t) this.entries.delete(k);
  }
}
