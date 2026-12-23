import type { OrgId } from '@kramahq/contract';

/** A long-running operation as every server sees it. */
export interface OperationRecord {
  /** Who asked for it. */
  owner: string;
  /** The operation, as the API answers it. */
  value: unknown;
  /** It has not ended. */
  open: boolean;
  /** It has not ended, and the server that runs it has not said for a while that it is still there. */
  lapsed: boolean;
}

/**
 * The operations servers run for each other's callers. An open one is kept alive by the server that runs it; every write
 * is refused once it has ended, so whoever ends it first (the work, a cancel, or a server that found the other gone) is
 * the one that counts. The clock is the store's own.
 */
export interface OperationRecords {
  add(
    orgId: OrgId,
    id: string,
    o: { owner: string; value: unknown; aliveMs: number },
  ): Promise<void>;
  get(orgId: OrgId, id: string): Promise<OperationRecord | undefined>;
  /** Writes an open operation, and ends it with `end`. With `lapsed`, only one whose server is gone. False: not written. */
  write(
    orgId: OrgId,
    id: string,
    value: unknown,
    o?: { end?: boolean; lapsed?: boolean },
  ): Promise<boolean>;
  /** Says these are still being worked on. Answers the ones that are still open. */
  keepAlive(orgId: OrgId, ids: readonly string[], aliveMs: number): Promise<string[]>;
  /** The operations of every organisation whose server is gone, some at a time. */
  lapsed(limit: number): Promise<{ orgId: OrgId; id: string }[]>;
  /** Removes operations of every organisation that ended this long ago. */
  expire(endedMs: number): Promise<void>;
}

/** What is known of a key someone else used before. */
export interface UsedKey {
  fingerprint: string;
  /** What was answered. Absent: nothing yet. */
  response?: unknown;
  /** Nothing was answered, and the server that was doing it is gone. */
  lapsed: boolean;
}

/** The `Idempotency-Key`s used with any server, by organisation and caller. */
export interface IdempotencyRecords {
  /** Takes the key for `claim`, in one step, or answers how it was used. A key past its time is free again. */
  claim(
    orgId: OrgId,
    q: {
      caller: string;
      key: string;
      claim: string;
      fingerprint: string;
      aliveMs: number;
      keepMs: number;
    },
  ): Promise<UsedKey | undefined>;
  answer(orgId: OrgId, claim: string, response: unknown): Promise<void>;
  /** Gives the key back, so the same request may be made again. */
  abandon(orgId: OrgId, claim: string): Promise<void>;
  keepAlive(orgId: OrgId, claims: readonly string[], aliveMs: number): Promise<void>;
  /** Removes the keys of every organisation that are past their time. */
  expire(): Promise<void>;
}
