import {
  WorkspaceError,
  type WorkspaceBrowser,
  type WorkspaceEntry,
  type WorkspaceErrorCode,
  type WorkspaceFileRange,
  type WorkspaceGitStatus,
  type WorkspaceInfo,
} from '@kramahq/engine';
import {
  ControlRequestError,
  LinkError,
  type ParamsIn,
  type ResultOut,
} from '@kramahq/runner-link';
import type { RunnerHub } from './hub.js';
import { RunnerUnavailableError } from './hub.js';

export interface RunnerWorkspaceBrowserOptions {
  hub: RunnerHub;
  /** The organisation whose runs are browsed: a run placed for another is not found. */
  orgId: string;
  /** How long one request may take. Default 30 s. */
  requestTimeoutMs?: number;
}

const SAFE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

const CODES: Record<string, WorkspaceErrorCode> = {
  not_found: 'not_found',
  invalid_params: 'invalid',
  forbidden: 'forbidden',
  policy_denied: 'forbidden',
  too_large: 'too_large',
};

/**
 * The engine's `WorkspaceBrowser` answered by runners: each call is a `workspace.*` control request to the runner that
 * holds the run (ADR-0035). The control plane never reads an agent's disk. Where a run is comes from the hub's record of
 * the agents it started, which outlives the agents' own records; a run the hub has not seen (the server restarted) is
 * looked for on the organisation's connected runners, and remembered once found.
 */
export class RunnerWorkspaceBrowser implements WorkspaceBrowser {
  constructor(private readonly o: RunnerWorkspaceBrowserOptions) {}

  async list(runId: string): Promise<WorkspaceInfo[]> {
    if (!SAFE.test(runId)) return [];
    const placed = this.o.hub.placementOf(runId);
    if (placed && placed.orgId === this.o.orgId)
      return (await this.ask(placed.runnerId, 'workspace.list', { runId: runId as never }))
        .workspaces;
    return (await this.find(runId))?.workspaces ?? [];
  }

  async tree(
    runId: string,
    workspaceId: string,
    path = '',
  ): Promise<{ entries: WorkspaceEntry[]; truncated: boolean }> {
    const runner = await this.runnerOf(runId, workspaceId);
    const r = await this.ask(runner, 'workspace.tree', {
      runId: runId as never,
      workspaceId,
      path: this.path(path),
    });
    return { entries: r.entries, truncated: r.truncated };
  }

  async read(
    runId: string,
    workspaceId: string,
    path: string,
    range: { offset?: number; maxBytes?: number } = {},
  ): Promise<WorkspaceFileRange> {
    const runner = await this.runnerOf(runId, workspaceId);
    const r = await this.ask(runner, 'workspace.read', {
      runId: runId as never,
      workspaceId,
      path: this.path(path),
      ...(range.offset !== undefined ? { offset: range.offset } : {}),
      ...(range.maxBytes !== undefined ? { maxBytes: range.maxBytes } : {}),
    });
    return {
      size: r.sizeBytes,
      offset: r.offset,
      bytes: Buffer.from(r.data, 'base64'),
      eof: r.eof,
      ...(r.modifiedAt ? { modifiedAt: r.modifiedAt } : {}),
    };
  }

  async gitStatus(runId: string, workspaceId: string): Promise<WorkspaceGitStatus> {
    const runner = await this.runnerOf(runId, workspaceId);
    return await this.ask(runner, 'workspace.gitStatus', {
      runId: runId as never,
      workspaceId,
    });
  }

  async diff(
    runId: string,
    workspaceId: string,
    base?: string,
  ): Promise<{ base: string; diff: string; truncated: boolean }> {
    const runner = await this.runnerOf(runId, workspaceId);
    const r = await this.ask(runner, 'workspace.diff', {
      runId: runId as never,
      workspaceId,
      ...(base !== undefined ? { base } : {}),
    });
    return { base: r.base ?? base ?? 'HEAD', diff: r.diff, truncated: r.truncated };
  }

  // ---- helpers ---------------------------------------------------------------

  /** A path as the runner takes it. A path that leaves the workspace is refused here, before anything is sent. */
  private path(path: string): string {
    if (path.split('/').includes('..') || path.split('\\').includes('..'))
      throw new WorkspaceError('forbidden', 'The path leaves the workspace');
    if (
      path.includes('\0') ||
      path.includes('\\') ||
      path.startsWith('/') ||
      /^[A-Za-z]:/.test(path) ||
      path.length > 4096
    )
      throw new WorkspaceError('invalid', 'The path must be relative to the workspace');
    return path;
  }

  private async runnerOf(runId: string, workspaceId: string): Promise<string> {
    if (!SAFE.test(runId) || !SAFE.test(workspaceId))
      throw new WorkspaceError('not_found', 'No such workspace');
    const placed = this.o.hub.placementOf(runId);
    if (placed && placed.orgId === this.o.orgId) return placed.runnerId;
    const found = await this.find(runId);
    if (!found) throw new WorkspaceError('not_found', 'No such workspace');
    return found.runnerId;
  }

  /** Asks the organisation's connected runners which of them holds a run no record names. */
  private async find(
    runId: string,
  ): Promise<{ runnerId: string; workspaces: WorkspaceInfo[] } | undefined> {
    for (const r of this.o.hub.runners({ orgId: this.o.orgId, connected: true })) {
      try {
        const { workspaces } = await this.ask(r.runnerId, 'workspace.list', {
          runId: runId as never,
        });
        if (workspaces.length) {
          this.o.hub.place(runId, { runnerId: r.runnerId, orgId: this.o.orgId });
          return { runnerId: r.runnerId, workspaces };
        }
      } catch {
        // that runner cannot say; try the next
      }
    }
    return undefined;
  }

  private async ask<M extends WorkspaceMethod>(
    runnerId: string,
    method: M,
    params: ParamsIn<M>,
  ): Promise<ResultOut<M>> {
    try {
      return await this.o.hub.request(runnerId, method, params, {
        deadlineMs: this.o.requestTimeoutMs ?? 30_000,
      });
    } catch (e) {
      throw asWorkspaceError(e);
    }
  }
}

type WorkspaceMethod =
  'workspace.list' | 'workspace.tree' | 'workspace.read' | 'workspace.gitStatus' | 'workspace.diff';

function asWorkspaceError(e: unknown): WorkspaceError {
  if (e instanceof WorkspaceError) return e;
  if (e instanceof ControlRequestError)
    return new WorkspaceError(CODES[e.error.code] ?? 'unavailable', e.error.message);
  if (e instanceof RunnerUnavailableError)
    return new WorkspaceError(
      'unavailable',
      'The machine that holds this workspace is not connected',
    );
  if (e instanceof LinkError)
    return new WorkspaceError(
      'unavailable',
      'The machine that holds this workspace did not answer',
    );
  return new WorkspaceError('unavailable', e instanceof Error ? e.message : String(e));
}
