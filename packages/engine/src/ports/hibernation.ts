/**
 * What hibernating a waiting run needs from the server (ADR-0035): the sandbox a run holds, a way to save what is in it,
 * to let it go, and to fill a new one. The engine decides when and keeps the record; an adapter (the runner hub, the
 * provisioner and the snapshot storage together) does the work. Every method is safe to repeat: the engine calls each
 * again after a crash.
 */

/** An agent of a run, as the machine that runs it knows it. */
export interface SandboxAgent {
  id: string;
  definitionId: string;
  role: string;
  backend: string;
  /**
   * Whether a new process of this backend continues the conversation from saved session files
   * (`sessionState.restorable` of its descriptor, together with `resumableSessions`).
   */
  restorable: boolean;
}

/** The sandbox a run holds now. */
export interface RunSandbox {
  runnerId: string;
  /** The adapter that made it (`docker`, `kubernetes`, `inprocess`). */
  provisioner: string;
  /** Letting it go frees something. The in-process runner of a local install is shared, so it is not. */
  releasable: boolean;
  /** Its runner is connected now. */
  connected: boolean;
  /** Its runner can save and restore a run (the `run.snapshot` feature). */
  snapshots: boolean;
  /** The run's agents that are running there. */
  agents: SandboxAgent[];
}

/** One saved piece: a workspace, or the session files of a backend or an agent. */
export interface SnapshotPart {
  /** `workspace.shared`, `workspace.<agent>`, `session.backend.<backend>` or `session.agent.<agent>`. */
  id: string;
  kind: 'workspace' | 'session';
  /** Bytes as stored (compressed). */
  bytes: number;
  files: number;
  sha256: string;
}

/** What was saved of a run, once every part is in the organisation's storage. */
export interface StoredSnapshot {
  id: string;
  takenAt: string;
  parts: SnapshotPart[];
  /** Where it is kept, for an administrator (a key, never a credential). */
  location: string;
  /** Whether that storage encrypts at rest. */
  encrypted: boolean;
}

export interface SnapshotRequest {
  /** Chosen by the engine before anything is asked, so a repeat is the same snapshot. */
  snapshotId: string;
  /** The agents whose backend session files are saved too. */
  sessions: string[];
  /** The run is not hibernated when it would take more than this. */
  maxBytes: number;
}

/** A snapshot could not be taken or put back. The message is safe to show. */
export class SnapshotError extends Error {
  override name = 'SnapshotError';
  constructor(
    /** `too_large`: over the organisation's limit. `unavailable`: try again later. `failed`: this snapshot is no good. */
    readonly code: 'too_large' | 'unavailable' | 'failed',
    message: string,
  ) {
    super(message);
  }
}

export interface RunSandboxes {
  /** The sandbox the run holds; `undefined` when it holds none. */
  of(runId: string): Promise<RunSandbox | undefined>;
  /** Stops the run's agents where they run, so nothing writes while the run is saved. Returns the ones it stopped. */
  quiesce(runId: string): Promise<string[]>;
  /**
   * Saves the run's workspaces and the named agents' session files into the organisation's storage and resolves when
   * every byte is there and checked. Asked again with the same `snapshotId`, it answers with the same snapshot.
   */
  snapshot(runId: string, request: SnapshotRequest): Promise<StoredSnapshot>;
  /** Whether every part of a snapshot is still in storage. */
  holds(runId: string, snapshot: StoredSnapshot): Promise<boolean>;
  /**
   * Lets the sandbox go: the runner is told the run is no longer its own (so it can never act for it again) and the
   * sandbox is removed. A sandbox that is already gone is not an error.
   */
  release(runId: string, reason: string): Promise<void>;
  /** Gives the run a sandbox again and resolves when its runner is connected. One that is already there is kept. */
  acquire(runId: string): Promise<{ runnerId: string; provisioner: string }>;
  /** Puts a snapshot back into the run's sandbox. Asked again for a snapshot already put back, it does nothing. */
  restore(runId: string, snapshot: StoredSnapshot): Promise<void>;
  /** Removes what was saved of the run from storage. Nothing saved is not an error. */
  discard(runId: string): Promise<void>;
  /** The runs something is saved of, so what no run names any more can be removed. */
  stored(): Promise<string[]>;
}

/**
 * Where the parts of one organisation's snapshots are kept: each under its run and its own sha256, so a part is written
 * once, checked when it is written, and thrown away with its run. Another organisation's are neither seen nor changed.
 */
export interface SnapshotBlobs {
  /** Whether this storage encrypts what it holds at rest. */
  readonly encrypted: boolean;
  /** Where a run's parts are, for an administrator: a key or a folder, never a credential. */
  location(runId: string): string;
  /**
   * Stores a part. The bytes must have this size and hash, or nothing is kept and it throws. It is written beside its
   * final name and moved there when whole, so a part that is there is complete.
   */
  put(
    runId: string,
    part: { sha256: string; bytes: number },
    chunks: AsyncIterable<Uint8Array>,
  ): Promise<void>;
  /** Whether a part of this size is there. */
  has(runId: string, part: { sha256: string; bytes: number }): Promise<boolean>;
  /** The inclusive byte range `start..end` of a part; `undefined` when the part is missing. */
  read(
    runId: string,
    sha256: string,
    range: { start: number; end: number },
  ): Promise<Uint8Array | undefined>;
  /** Removes every part of a run. A run with none is not an error. */
  remove(runId: string): Promise<void>;
  /** The runs that have parts here. */
  runs(): Promise<string[]>;
}
