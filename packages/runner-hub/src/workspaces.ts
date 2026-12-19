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
/** Between a runner's id and a workspace's id there: a runner id never holds one. */
const QUALIFY = '.';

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
 *
 * A run whose agents are on several runners has workspaces on each. Those of the runner it was placed on keep their own
 * ids (`shared`, an agent's id); those of any other runner are named `<runnerId>.<id>`, since two runners may both have
 * a `shared` one. A runner that does not answer leaves its workspaces out of the list rather than hiding the others.
 */
export class RunnerWorkspaceBrowser implements WorkspaceBrowser {
  constructor(private readonly o: RunnerWorkspaceBrowserOptions) {}

  async list(runId: string): Promise<WorkspaceInfo[]> {
    if (!SAFE.test(runId)) return [];
    const [first, ...others] = this.holders(runId);
    if (!first) return (await this.find(runId))?.workspaces ?? [];
    const own = (
      await this.ask(first, 'workspace.list', { runId: runId as never }).catch((e: unknown) => {
        // With nobody else to ask, the run's one machine being away is the answer.
        if (!others.length) throw e;
        return { workspaces: [] as WorkspaceInfo[] };
      })
    ).workspaces;
    const rest = await Promise.all(
      others.map(async (runnerId) => {
        try {
          const r = await this.ask(runnerId, 'workspace.list', { runId: runId as never });
          return r.workspaces.map((w) => ({ ...w, id: `${runnerId}${QUALIFY}${w.id}` }));
        } catch {
          return []; // that machine is away: its workspaces come back with it
        }
      }),
    );
    return [...own, ...rest.flat()];
  }

  /** The runners of this organisation that hold part of the run: the one it was placed on first. */
  private holders(runId: string): string[] {
    return this.o.hub
      .placementsOf(runId)
      .filter((p) => p.orgId === this.o.orgId)
      .map((p) => p.runnerId);
  }

  async tree(
    runId: string,
    workspaceId: string,
    path = '',
  ): Promise<{ entries: WorkspaceEntry[]; truncated: boolean }> {
    const at = await this.where(runId, workspaceId);
    const r = await this.ask(at.runner, 'workspace.tree', {
      runId: runId as never,
      workspaceId: at.workspaceId,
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
    const at = await this.where(runId, workspaceId);
    const r = await this.ask(at.runner, 'workspace.read', {
      runId: runId as never,
      workspaceId: at.workspaceId,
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
    const at = await this.where(runId, workspaceId);
    return await this.ask(at.runner, 'workspace.gitStatus', {
      runId: runId as never,
      workspaceId: at.workspaceId,
    });
  }

  async diff(
    runId: string,
    workspaceId: string,
    base?: string,
  ): Promise<{ base: string; diff: string; truncated: boolean }> {
    const at = await this.where(runId, workspaceId);
    const r = await this.ask(at.runner, 'workspace.diff', {
      runId: runId as never,
      workspaceId: at.workspaceId,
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

  /** The runner that holds a workspace of the run, and the workspace's id there. */
  private async where(
    runId: string,
    workspaceId: string,
  ): Promise<{ runner: string; workspaceId: string }> {
    if (!SAFE.test(runId) || !SAFE.test(workspaceId))
      throw new WorkspaceError('not_found', 'No such workspace');
    const holders = this.holders(runId);
    const dot = workspaceId.indexOf(QUALIFY);
    if (dot > 0) {
      // `<runnerId>.<id>`: a workspace on a runner other than the one the run was placed on.
      const runner = workspaceId.slice(0, dot);
      const inner = workspaceId.slice(dot + 1);
      if (holders.slice(1).includes(runner) && SAFE.test(inner))
        return { runner, workspaceId: inner };
    }
    if (holders[0]) return { runner: holders[0], workspaceId };
    const found = await this.find(runId);
    if (!found) throw new WorkspaceError('not_found', 'No such workspace');
    return { runner: found.runnerId, workspaceId };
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
