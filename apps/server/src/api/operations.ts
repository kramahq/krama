import { ORG_LOCAL, type OrgId, type Operation } from '@kramahq/contract';
import { rolesIn, type EventLog, type IdGenerator } from '@kramahq/engine';
import type { Principal } from './auth.js';
import type { Handlers } from './context.js';
import { ApiProblem, notFound } from './problems.js';

export interface OperationContext {
  /** Aborted when the operation is canceled. Long work should stop when it fires. */
  signal: AbortSignal;
  /** Reports progress (0 to 1) and an optional message; published as `operation.progress`. */
  progress(fraction: number, message?: string): void;
}

export interface StartOperation {
  type: string;
  /** The principal that asked for it; only they and an admin of its organisation can read or cancel it. */
  owner: string;
  /** The organisation it was asked for in. Default `org_local`. */
  orgId?: OrgId;
  message?: string;
}

interface Record_ {
  op: Operation;
  owner: string;
  orgId: OrgId;
  controller: AbortController;
}

/** Runs long work and answers for it. */
export interface Operations {
  start(
    o: StartOperation,
    run: (c: OperationContext) => Promise<Record<string, unknown> | void>,
  ): Operation | Promise<Operation>;
  /** The operation, if `principal` may see it in `orgId`. One of another organisation is not found. */
  get(id: string, principal: Principal, orgId?: OrgId): Operation | Promise<Operation>;
  /** Asks the work to stop. A finished operation cannot be canceled; canceling twice is harmless. */
  cancel(id: string, principal: Principal, orgId?: OrgId): Promise<Operation>;
}

export const queuedOperation = (ids: IdGenerator, o: StartOperation): Operation => {
  const id = ids.next('op');
  return {
    id,
    type: o.type,
    status: 'queued',
    progress: 0,
    ...(o.message ? { message: o.message } : {}),
    links: { self: { href: `/api/v1/operations/${id}` } },
  };
};

/** What a caller is told of work that threw: a problem meant for them, and nothing of any other error. */
export const operationProblem = (e: unknown): NonNullable<Operation['error']> =>
  e instanceof ApiProblem
    ? e.problem
    : {
        type: 'https://kramahq.dev/problems/internal',
        title: 'Operation failed',
        status: 500,
        code: 'internal',
        detail: 'The operation failed',
      };

/** Only in the organisation it was made in: the same person acting in another organisation does not see it there. */
export const seesOperation = (
  rec: { owner: string; orgId: OrgId },
  p: Principal,
  orgId: OrgId,
): boolean =>
  rec.orgId === orgId && (rec.owner === p.id || rolesIn(p, rec.orgId).includes('admin'));

export async function publishOperation(log: EventLog, type: string, op: Operation): Promise<void> {
  try {
    await log.append({
      type,
      subject: { type: 'operation', id: op.id },
      data: { operation: structuredClone(op) },
    });
  } catch {
    // Publishing is best effort: the status route still answers truthfully.
  }
}

const KEPT = 500;

/**
 * Long-running work behind `202 Accepted`: a pack install, a test run, an export. The registry runs it, keeps its
 * status for `GET /operations/{id}`, and publishes `operation.*` events on the `operations:{id}` topic. It lives in
 * memory, so a restart forgets finished operations; work that must survive a restart records its own state. Servers that
 * share a database use `SharedRequests` instead.
 */
export class OperationRegistry implements Operations {
  private readonly ops = new Map<string, Record_>();

  constructor(
    /** Where `operation.*` events go: one log, or the log of the organisation an operation belongs to. */
    private readonly events: EventLog | ((orgId: OrgId) => EventLog),
    private readonly ids: IdGenerator,
    private readonly now: () => Date = () => new Date(),
  ) {}

  start(
    o: StartOperation,
    run: (c: OperationContext) => Promise<Record<string, unknown> | void>,
  ): Operation {
    const controller = new AbortController();
    const op = queuedOperation(this.ids, o);
    const rec: Record_ = { op, owner: o.owner, orgId: o.orgId ?? ORG_LOCAL, controller };
    this.ops.set(op.id, rec);
    this.evict();
    void this.execute(rec, run);
    return structuredClone(op);
  }

  private async execute(
    rec: Record_,
    run: (c: OperationContext) => Promise<Record<string, unknown> | void>,
  ): Promise<void> {
    const { op, controller } = rec;
    // Let `start` hand back the queued operation before any work begins.
    await Promise.resolve();
    if (controller.signal.aborted) return;
    op.status = 'running';
    op.startedAt = this.now().toISOString();
    await this.publish('operation.progress', rec);
    // A cancel can arrive while that event is written; the work must not start after it.
    if (controller.signal.aborted) return;
    try {
      const result = await run({
        signal: controller.signal,
        progress: (fraction, message) => {
          if (op.status !== 'running') return;
          op.progress = Math.min(Math.max(fraction, 0), 1);
          if (message !== undefined) op.message = message;
          void this.publish('operation.progress', rec);
        },
      });
      if (op.status !== 'running') return; // canceled while it ran: the answer is already given
      op.status = 'succeeded';
      op.progress = 1;
      if (result) op.result = result;
      op.endedAt = this.now().toISOString();
      await this.publish('operation.succeeded', rec);
    } catch (e) {
      if (op.status !== 'running') return;
      op.status = 'failed';
      op.endedAt = this.now().toISOString();
      op.error = operationProblem(e);
      await this.publish('operation.failed', rec);
    }
  }

  /** The operation, if `principal` may see it in `orgId` (its owner, or an admin there). One of another organisation is not found. */
  get(id: string, principal: Principal, orgId: OrgId = ORG_LOCAL): Operation {
    const rec = this.ops.get(id);
    if (!rec || !seesOperation(rec, principal, orgId)) throw notFound('Operation', id);
    return structuredClone(rec.op);
  }

  /** Asks the work to stop. A finished operation cannot be canceled; canceling twice is harmless. */
  async cancel(id: string, principal: Principal, orgId: OrgId = ORG_LOCAL): Promise<Operation> {
    const rec = this.ops.get(id);
    if (!rec || !seesOperation(rec, principal, orgId)) throw notFound('Operation', id);
    const { op } = rec;
    if (op.status === 'canceled') return structuredClone(op);
    if (op.status === 'succeeded' || op.status === 'failed')
      throw new ApiProblem('conflict', `The operation already ${op.status}`);
    op.status = 'canceled';
    op.endedAt = this.now().toISOString();
    rec.controller.abort();
    // The contract has no `operation.canceled` event: a cancel is a failure with a `canceled` status in its data.
    await this.publish('operation.failed', rec);
    return structuredClone(op);
  }

  private async publish(type: string, rec: Record_): Promise<void> {
    await publishOperation(
      typeof this.events === 'function' ? this.events(rec.orgId) : this.events,
      type,
      rec.op,
    );
  }

  private evict(): void {
    if (this.ops.size <= KEPT) return;
    for (const [id, r] of this.ops) {
      if (this.ops.size <= KEPT) break;
      if (r.op.status !== 'queued' && r.op.status !== 'running') this.ops.delete(id);
    }
  }
}

export function operationHandlers(): Handlers {
  return {
    getOperation: (req) => req.ctx.operations.get(req.params['id']!, req.principal, req.orgId),
    cancelOperation: (req) =>
      req.ctx.operations.cancel(req.params['id']!, req.principal, req.orgId),
  };
}
