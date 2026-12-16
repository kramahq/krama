import type { RunnerState } from '@kramahq/contract';
import {
  graceFor,
  nextRunnerState,
  normalizeRunnerGrace,
  type RunnerGracePolicy,
  type RunnerSignal,
} from '../domain/runner-presence.js';
import type { RunnerStatus, RunnerWatch } from '../ports/index.js';

/** Time, injected: the grace period is measured by this clock only, so a test moves it by hand. */
export interface RunnerClock {
  /** Milliseconds since the epoch. */
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemRunnerClock: RunnerClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface RunnerRegistryOptions {
  clock?: RunnerClock;
  /** The grace policy of an organisation. Default: the defaults (15 minutes, longer for unattended runners). */
  policy?: (orgId: string) => Partial<RunnerGracePolicy> | undefined;
  /** What the hub knows of a runner's link session. */
  session?: (runnerId: string) => RunnerStatus['session'];
  /** What the hub knows of a runner's lease on a run. */
  lease?: (runnerId: string, runId: string) => 'held' | 'lapsed' | 'released' | undefined;
  /** A run ended: the hub releases its lease. */
  runEnded?: (runId: string) => void;
  onError?: (e: unknown, where: string) => void;
}

/** One report from the hub about a runner's connection. */
export interface RunnerReport {
  runnerId: string;
  orgId: string;
  signal: RunnerSignal;
  kind?: 'inprocess' | 'client' | 'hosted';
  unattended?: boolean;
}

/**
 * The record of which runners are connected, away or reset, for the engine (ADR-0035). It applies the pure state machine to
 * what the hub reports, tells listeners, and keeps the grace period on an injected clock.
 */
export class RunnerRegistry implements RunnerWatch {
  private readonly clock: RunnerClock;
  private readonly states = new Map<string, RunnerStatus>();
  private readonly listeners = new Set<(s: RunnerStatus, prev: RunnerState | undefined) => void>();

  constructor(private readonly o: RunnerRegistryOptions = {}) {
    this.clock = o.clock ?? systemRunnerClock;
  }

  now(): number {
    return this.clock.now();
  }

  after(ms: number, fn: () => void): () => void {
    const h = this.clock.setTimeout(fn, Math.max(0, ms));
    return () => this.clock.clearTimeout(h);
  }

  policy(orgId: string): RunnerGracePolicy {
    return normalizeRunnerGrace(this.o.policy?.(orgId));
  }

  get(runnerId: string): RunnerStatus | undefined {
    const s = this.states.get(runnerId);
    if (!s) return undefined;
    const session = this.o.session?.(runnerId);
    return { ...s, ...(session ? { session } : {}) };
  }

  list(orgId?: string): RunnerStatus[] {
    return [...this.states.keys()]
      .map((id) => this.get(id)!)
      .filter((s) => !orgId || s.orgId === orgId);
  }

  runEnded(runId: string): void {
    this.o.runEnded?.(runId);
  }

  leaseOf(runnerId: string, runId: string): 'held' | 'lapsed' | 'released' | undefined {
    return this.o.lease?.(runnerId, runId);
  }

  subscribe(
    listener: (status: RunnerStatus, previous: RunnerState | undefined) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Notes that the runner was heard from now (an event, a heartbeat, a request). */
  touch(runnerId: string): void {
    const s = this.states.get(runnerId);
    if (s && s.state !== 'disconnected') s.lastSeen = this.clock.now();
  }

  /**
   * The runner said it now accepts, or no longer accepts, unattended runs. Quiet: the state and its time are as they were;
   * schedules read it, and the grace period of a drop that comes later uses it.
   */
  setUnattended(runnerId: string, unattended: boolean): void {
    const s = this.states.get(runnerId);
    if (s) s.unattended = unattended;
  }

  /** The hub tells what happened to a runner's connection. The state moves by the state machine; listeners hear every report. */
  report(r: RunnerReport): RunnerStatus {
    const now = this.clock.now();
    const prev = this.states.get(r.runnerId);
    const state = nextRunnerState(prev?.state, r.signal);
    // A drop of a runner already away changes nothing (it keeps its first `since`, so the grace period is not extended).
    if (prev && prev.state === state && state === 'disconnected') return this.get(r.runnerId)!;
    const unattended = r.unattended ?? prev?.unattended ?? false;
    const kind = r.kind ?? prev?.kind;
    const graceMs = graceFor(this.policy(r.orgId), { unattended });
    const next: RunnerStatus = {
      runnerId: r.runnerId,
      orgId: r.orgId,
      ...(kind ? { kind } : {}),
      state,
      since: now,
      lastSeen: now,
      unattended,
      graceMs,
      ...(state === 'disconnected'
        ? { graceEndsAt: now + graceMs, lastSeen: prev?.lastSeen ?? now }
        : {}),
    };
    this.states.set(r.runnerId, next);
    const out = this.get(r.runnerId)!;
    for (const fn of [...this.listeners]) {
      try {
        fn(out, prev?.state);
      } catch (e) {
        this.o.onError?.(e, 'runner listener');
      }
    }
    return out;
  }

  /** Forgets a runner (it was revoked or deleted). */
  forget(runnerId: string): void {
    this.states.delete(runnerId);
  }
}
