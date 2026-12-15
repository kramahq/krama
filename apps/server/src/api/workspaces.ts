import { Readable } from 'node:stream';
import { WorkspaceError, type Engine, type WorkspaceBrowser } from '@kramahq/engine';
import { parseGitStatus } from '@kramahq/runner-core';
import { orgOf, type ApiRequest, type Handlers } from './context.js';
import { ApiProblem, notFound } from './problems.js';
import { RawBody, mediaTypeOfPath, negotiate } from './raw.js';

// Kept for the tests that read it from here.
export { parseGitStatus };

/** The same rule the runtime applies to the names it puts in a workspace path. */
const SAFE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** What one read of a file asks of the runner; the protocol allows 512 KiB. */
const CHUNK = 256 * 1024;

async function requireRun(org: Engine, runId: string): Promise<void> {
  if (!SAFE.test(runId) || !(await org.ports.store.runs.get(runId))) throw notFound('Run', runId);
}

/** The port that looks into workspaces: answered by the runner that holds them, never by this server's disk. */
function browserOf(req: ApiRequest): WorkspaceBrowser {
  const browser = orgOf(req).ports.workspaces;
  if (!browser) throw new ApiProblem('not_implemented', 'This server cannot browse workspaces');
  return browser;
}

/** A workspace failure as the problem the API has always answered with. */
function problem(e: unknown, field = 'path'): never {
  if (!(e instanceof WorkspaceError)) throw e;
  switch (e.code) {
    case 'not_found':
      throw notFound('Path', field);
    case 'forbidden':
      throw new ApiProblem('forbidden', e.message);
    case 'too_large':
      throw new ApiProblem('payload_too_large', e.message);
    case 'invalid':
      throw new ApiProblem('validation_failed', e.message, {
        errors: [{ field, message: e.message }],
      });
    default:
      throw new ApiProblem(
        'unavailable',
        'The machine that holds this workspace cannot be reached right now',
        { headers: { 'retry-after': '5' } },
      );
  }
}

/** Runs a call on the port for a workspace that exists: the run, then the workspace by its id. */
async function inWorkspace<T>(
  req: ApiRequest,
  call: (b: WorkspaceBrowser, runId: string, wid: string) => Promise<T>,
  field = 'path',
): Promise<T> {
  const runId = req.params['id']!;
  const wid = req.params['wid']!;
  await requireRun(orgOf(req), runId);
  const browser = browserOf(req);
  try {
    const known = await browser.list(runId);
    if (!known.some((w) => w.id === wid)) throw notFound('Workspace', wid);
    return await call(browser, runId, wid);
  } catch (e) {
    if (e instanceof ApiProblem) throw e;
    return problem(e, field);
  }
}

export function workspaceHandlers(): Handlers {
  return {
    listWorkspaces: async (req) => {
      const id = req.params['id']!;
      await requireRun(orgOf(req), id);
      try {
        const items = await browserOf(req).list(id);
        // The location is the runner's own name for it, relative to where it keeps workspaces: never a path on its disk.
        return {
          items: items.map((w) => ({
            id: w.id,
            mode: w.mode,
            path: w.mode === 'shared' ? `runs/${id}/shared` : `runs/${id}/agents/${w.id}`,
            agents: w.agents,
          })),
        };
      } catch (e) {
        if (e instanceof ApiProblem) throw e;
        return problem(e);
      }
    },

    getWorkspaceTree: async (req) => {
      const { path } = req.query as { path?: string };
      const r = await inWorkspace(req, (b, run, wid) => b.tree(run, wid, path ?? ''));
      return { items: r.entries };
    },

    getWorkspaceFile: async (req) => {
      const { path } = req.query as { path: string };
      return await inWorkspace(req, async (b, run, wid) => {
        const first = await b.read(run, wid, path, { offset: 0, maxBytes: CHUNK });
        const size = first.size;
        const mediaType = mediaTypeOfPath(path);
        const modified = first.modifiedAt ? Math.floor(Date.parse(first.modifiedAt)) : 0;
        const neg = negotiate(req, size, { etag: `"${size}-${modified}"`, mediaType });
        if (neg.kind === 'not_modified' || neg.kind === 'unsatisfiable') return neg.response;
        const start = neg.range ? neg.range.start : 0;
        const end = neg.range ? neg.range.end : size - 1;
        return new RawBody(Readable.from(chunks(b, run, wid, path, first, start, end)), {
          status: neg.kind === 'partial' ? 206 : 200,
          mediaType,
          headers: neg.headers,
        });
      });
    },

    getWorkspaceGitStatus: async (req) => inWorkspace(req, (b, run, wid) => b.gitStatus(run, wid)),

    getWorkspaceDiff: async (req) => {
      const { base } = req.query as { base?: string };
      if (base !== undefined && (!REF.test(base) || base.startsWith('-')))
        throw new ApiProblem('validation_failed', 'The base is not a valid reference', {
          errors: [{ field: 'base', message: 'Use a branch, tag or commit' }],
        });
      const r = await inWorkspace(req, (b, run, wid) => b.diff(run, wid, base), 'base');
      if (r.truncated) throw new ApiProblem('payload_too_large', 'The diff is too large to return');
      return { base: r.base, diff: r.diff };
    },
  };
}

const REF = /^[A-Za-z0-9._/~^@{}-]{1,200}$/;

/** The bytes `start..end` (inclusive) of a file, read from the runner a piece at a time, reusing the first piece. */
async function* chunks(
  b: WorkspaceBrowser,
  runId: string,
  wid: string,
  path: string,
  first: { offset: number; bytes: Uint8Array },
  start: number,
  end: number,
): AsyncGenerator<Uint8Array> {
  let pos = start;
  while (pos <= end) {
    let piece: { offset: number; bytes: Uint8Array } | undefined =
      pos >= first.offset && pos < first.offset + first.bytes.length ? first : undefined;
    if (!piece) {
      const r = await b.read(runId, wid, path, {
        offset: pos,
        maxBytes: Math.min(CHUNK, end - pos + 1),
      });
      if (r.bytes.length === 0) return; // the file shrank
      piece = r;
    }
    const from = pos - piece.offset;
    const out = piece.bytes.subarray(from, Math.min(piece.bytes.length, from + (end - pos + 1)));
    yield out;
    pos += out.length;
  }
}
