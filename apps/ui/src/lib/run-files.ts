import { useQuery } from '@tanstack/react-query';
import type { Artifact } from '@kramahq/contract';
import { API_BASE, api } from '@/api/client';
import { currentOrg, currentToken } from '@/api/auth';
import { fetchArtifactBlob } from './attachments';

/**
 * Where a file a run produced can be read from: a file in one of the run's workspaces (what the agents wrote), or an
 * artifact they saved. `key` is how the address bar names it.
 */
export type FileRef =
  | { kind: 'workspace'; key: string; workspace: string; path: string; name: string; size?: number }
  | { kind: 'artifact'; key: string; id: string; name: string; size: number; mediaType: string };

export const workspaceRef = (workspace: string, path: string, size?: number): FileRef => ({
  kind: 'workspace',
  key: `ws:${workspace}:${path}`,
  workspace,
  path,
  name: path.split('/').pop()!,
  ...(size !== undefined ? { size } : {}),
});

export const artifactRef = (
  a: Pick<Artifact, 'name' | 'size' | 'mediaType'> & { id: string },
): FileRef => ({
  kind: 'artifact',
  key: `art:${a.id}`,
  id: a.id,
  name: a.name,
  size: a.size,
  mediaType: a.mediaType,
});

export type Preview = 'html' | 'markdown' | 'image' | 'text' | 'none';

const TEXT_EXT =
  /\.(txt|log|json|jsonl|csv|tsv|ya?ml|toml|ini|xml|svg|css|scss|[cm]?[jt]sx?|py|rb|go|rs|java|kt|c|h|cpp|cs|php|sh|ps1|sql|diff|patch)$/i;

/** How a file is shown, by its name and, for an artifact, its type. An SVG can carry script, so it is shown as text. */
export function previewOf(name: string, mediaType?: string): Preview {
  const type = (mediaType ?? '').toLowerCase().split(';')[0]!.trim();
  if (/\.(html?|xhtml)$/i.test(name) || type === 'text/html') return 'html';
  if (/\.(md|markdown)$/i.test(name) || type === 'text/markdown') return 'markdown';
  if (/\.(png|jpe?g|gif|webp|avif)$/i.test(name)) return 'image';
  if (TEXT_EXT.test(name) || type.startsWith('text/') || type === 'application/json') return 'text';
  if (!name.includes('.') && !type) return 'text';
  return 'none';
}

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
};
export const imageTypeOf = (name: string): string =>
  IMAGE_TYPES[name.split('.').pop()!.toLowerCase()] ?? 'image/png';

/** A file's bytes. The routes need the token, so nothing can point a `src` or an `href` at them. */
export async function fetchFile(runId: string, ref: FileRef, signal?: AbortSignal): Promise<Blob> {
  if (ref.kind === 'artifact') return fetchArtifactBlob(ref.id, signal);
  const token = currentToken();
  const org = token ? undefined : currentOrg();
  const query = new URLSearchParams({ path: ref.path });
  const res = await fetch(
    `${API_BASE}/runs/${encodeURIComponent(runId)}/workspaces/${encodeURIComponent(ref.workspace)}/file?${query}`,
    {
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(org ? { 'x-krama-org': org } : {}),
      },
      ...(signal ? { signal } : {}),
    },
  );
  if (!res.ok)
    throw new Error(
      res.status === 404
        ? 'This file is no longer in the workspace.'
        : res.status === 503
          ? 'The machine that holds this file cannot be reached right now.'
          : `Could not load the file (HTTP ${res.status}).`,
    );
  return res.blob();
}

export const useWorkspaces = (runId: string) =>
  useQuery({
    queryKey: ['run-workspaces', runId] as const,
    queryFn: ({ signal }) => api.api.listWorkspaces({ params: { id: runId }, signal }),
    retry: false,
  });

export const useWorkspaceTree = (runId: string, wid: string, path: string) =>
  useQuery({
    queryKey: ['run-tree', runId, wid, path] as const,
    queryFn: ({ signal }) =>
      api.api.getWorkspaceTree({ params: { id: runId, wid }, query: path ? { path } : {}, signal }),
    retry: false,
  });

export const useRunArtifacts = (runId: string) =>
  useQuery({
    queryKey: ['run-artifacts', runId] as const,
    queryFn: ({ signal }) =>
      api.api.listRunArtifacts({ params: { id: runId }, query: { limit: 200 }, signal }),
    refetchInterval: 15_000,
  });

export const useRunCost = (runId: string) =>
  useQuery({
    queryKey: ['run-cost', runId] as const,
    queryFn: ({ signal }) => api.api.getRunCost({ params: { id: runId }, signal }),
    refetchInterval: 15_000,
  });

// A workspace can hold a whole repository; the list of what a run produced reads only so far into it.
const MAX_DIRS = 40;
const MAX_FILES = 400;

async function walk(
  runId: string,
  wid: string,
  signal: AbortSignal,
): Promise<{ path: string; size?: number }[]> {
  const out: { path: string; size?: number }[] = [];
  const queue = [''];
  for (let dirs = 0; queue.length && dirs < MAX_DIRS && out.length < MAX_FILES; dirs++) {
    const path = queue.shift()!;
    const { items } = await api.api.getWorkspaceTree({
      params: { id: runId, wid },
      query: path ? { path } : {},
      signal,
    });
    for (const e of items) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      if (e.type === 'dir') queue.push(e.path);
      else if (out.length < MAX_FILES)
        out.push({ path: e.path, ...(e.size !== undefined ? { size: e.size } : {}) });
    }
  }
  return out;
}

const RANK: Record<Preview, number> = { html: 0, image: 1, none: 1, markdown: 2, text: 3 };

/** What a person most likely came for first: a page, then pictures and documents, then the rest. */
export function sortFiles(files: FileRef[]): FileRef[] {
  const label = (f: FileRef) => (f.kind === 'workspace' ? f.path : f.name);
  return [...files].sort(
    (a, b) => RANK[previewOf(a.name)] - RANK[previewOf(b.name)] || label(a).localeCompare(label(b)),
  );
}

/**
 * The files in the run's workspaces that the run produced. When the agents' changes were recorded, those are the
 * answer (a cloned repository is not something the run made); otherwise it is what the workspaces hold.
 */
export function pickProduced(
  present: { workspace: string; path: string; size?: number }[],
  changed: ReadonlySet<string>,
): FileRef[] {
  const made = present.filter((f) => changed.has(`${f.workspace}:${f.path}`));
  return sortFiles(
    (made.length ? made : present).map((f) => workspaceRef(f.workspace, f.path, f.size)),
  );
}

/** Everything a person can open from this run: the files the agents wrote, and the artifacts they saved. */
export function useProducedFiles(runId: string) {
  const files = useQuery({
    queryKey: ['run-produced', runId] as const,
    queryFn: async ({ signal }) => {
      const { items: workspaces } = await api.api.listWorkspaces({ params: { id: runId }, signal });
      const present = (
        await Promise.all(
          workspaces.map(async (w) =>
            (await walk(runId, w.id, signal)).map((f) => ({ workspace: w.id, ...f })),
          ),
        )
      ).flat();
      const changed = new Set<string>();
      if (present.length) {
        try {
          const sets = await api.api.listRunChanges({
            params: { id: runId },
            query: { limit: 200 },
            signal,
          });
          for (const s of sets.items)
            for (const f of s.files) changed.add(`${s.workspaceId}:${f.path}`);
        } catch {
          // no recorded changes: the workspace listing stands on its own
        }
      }
      return pickProduced(present, changed);
    },
    retry: false,
    refetchInterval: 15_000,
  });
  const artifacts = useRunArtifacts(runId);
  return { files, artifacts };
}
