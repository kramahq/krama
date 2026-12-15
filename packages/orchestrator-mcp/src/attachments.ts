import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Run } from '@kramahq/contract';
import { DomainError, safeFileName, uniqueFileNames, type Ports } from '@kramahq/engine';
import { z } from 'zod';
import { ScopeError } from './errors.js';
import type { ToolCtx, ToolDef } from './tools.js';

/**
 * Files a person attached to a run. The artifact store holds them and the run holds only their ids; what is put in a
 * workspace is a copy that can be rebuilt, never the record. Agents get them in the workspace, by reference, or both.
 */
export type AttachmentDelivery = 'workspace' | 'reference' | 'both';

export interface AttachmentSettings {
  delivery: AttachmentDelivery;
  /** The run's shared workspace folder, where `inputs/` goes. Without it nothing is copied into a workspace. */
  workspaceDir?: ((runId: string) => string) | undefined;
}

/** A link an agent can fetch an artifact from, valid for `ttlSeconds`; `undefined` when this server has no address to give. */
export type DownloadUrl = (artifactId: string, ttlSeconds: number) => Promise<string | undefined>;

/** What a worker needs to reach Krama's file tools: an MCP entry and the environment variable holding its token. */
export type WorkerAccess = (
  run: Run,
  backend: string,
) => { mcp: Record<string, unknown>; env: Record<string, string> } | undefined;

/** One attached file as agents and prompts see it. */
export interface AttachedFile {
  id: string;
  /** The name it has under `inputs/`: safe as a path, and different from every other attachment's. */
  name: string;
  mediaType: string;
  size: number;
  sha256: string;
  /** Where it is in the workspace, relative to it (`inputs/<name>`); absent when nothing is copied. */
  path?: string;
}

export const INPUTS_DIR = 'inputs';
export const MANIFEST_FILE = 'manifest.json';
/** How long a link handed to an agent works. */
export const DOWNLOAD_TTL_SECONDS = 300;

const copies = (d: AttachmentDelivery): boolean => d === 'workspace' || d === 'both';

/**
 * The run's attachments with their names settled: the same list gives the same names every time (a second `a.txt` is
 * `a (2).txt`, in attachment order), and none can be `manifest.json`. An id with no artifact any more is left out.
 */
export async function attachedFiles(
  ports: Pick<Ports, 'artifacts'>,
  run: Run,
  delivery: AttachmentDelivery,
): Promise<AttachedFile[]> {
  const found = [];
  for (const id of run.input.attachments ?? []) {
    const a = await ports.artifacts.get(id);
    if (a) found.push(a);
  }
  const names = uniqueFileNames(
    found.map((a) => safeFileName(a.name)),
    [MANIFEST_FILE],
  );
  return found.map((a, i) => ({
    id: a.id,
    name: names[i]!,
    mediaType: a.mediaType,
    size: a.size,
    sha256: a.sha256,
    ...(copies(delivery) ? { path: `${INPUTS_DIR}/${names[i]!}` } : {}),
  }));
}

const intact = (path: string, size: number): boolean => {
  try {
    const s = statSync(path);
    return s.isFile() && s.size === size;
  } catch {
    return false;
  }
};

/** For a store that cannot place a file itself: read it in pieces and write it out, read-only. */
async function copyByReading(ports: Pick<Ports, 'artifacts'>, f: AttachedFile, dest: string) {
  const part = `${dest}.part`;
  const fh = await open(part, 'w');
  try {
    const step = 4 * 1024 * 1024;
    for (let at = 0; at < f.size; at += step) {
      const piece = await ports.artifacts.read(f.id, { start: at, end: at + step - 1 });
      if (!piece) throw new DomainError('not_found', `Content of ${f.id} is missing`);
      await fh.write(piece.bytes);
    }
  } finally {
    await fh.close();
  }
  chmodSync(part, 0o444);
  try {
    chmodSync(dest, 0o666);
  } catch {
    /* nothing there yet */
  }
  renameSync(part, dest);
}

/**
 * Makes `inputs/` in the run's workspace match its attachments, and returns them. It only does what is missing: a file
 * that is already there with the right size is left alone unless `verify` asks for every file to be checked against the
 * stored bytes (the first time a run is driven by this process). Repeating it is harmless, which is what recovery needs.
 * With delivery `reference`, nothing is copied.
 */
export async function ensureInputs(
  ports: Pick<Ports, 'artifacts'>,
  settings: AttachmentSettings,
  run: Run,
  opts: { verify?: boolean } = {},
): Promise<AttachedFile[]> {
  const files = await attachedFiles(ports, run, settings.delivery);
  if (files.length === 0 || !copies(settings.delivery) || !settings.workspaceDir) return files;
  const root = settings.workspaceDir(run.id);
  mkdirSync(join(root, INPUTS_DIR), { recursive: true });
  for (const f of files) {
    const dest = join(root, INPUTS_DIR, f.name);
    if (!opts.verify && intact(dest, f.size)) continue;
    if (ports.artifacts.materialize) await ports.artifacts.materialize(f.id, dest);
    else await copyByReading(ports, f, dest);
  }
  const manifest = join(root, INPUTS_DIR, MANIFEST_FILE);
  const text = `${JSON.stringify({ attachments: manifestOf(files) }, null, 2)}\n`;
  let current: string | undefined;
  try {
    current = readFileSync(manifest, 'utf8');
  } catch {
    /* not written yet */
  }
  if (current !== text) {
    mkdirSync(dirname(manifest), { recursive: true });
    const tmp = `${manifest}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, manifest);
  }
  return files;
}

/** What `inputs/manifest.json` and `attachments_list` give for each file. */
export const manifestOf = (files: readonly AttachedFile[]) =>
  files.map((f) => ({
    id: f.id,
    name: f.name,
    mediaType: f.mediaType,
    size: f.size,
    sha256: f.sha256,
    ...(f.path ? { path: f.path } : {}),
  }));

const humanSize = (n: number): string =>
  n < 1000
    ? `${n} B`
    : n < 1e6
      ? `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)} KB`
      : n < 1e9
        ? `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`
        : `${(n / 1e9).toFixed(1)} GB`;

/** The "Attached files" block of a prompt: one line per file, saying what it is and where to find it. Empty when there are none. */
export function attachedFilesBlock(files: readonly AttachedFile[]): string {
  if (files.length === 0) return '';
  const lines = files.map((f) => {
    const where = f.path
      ? `in the workspace at \`${f.path}\``
      : 'not on disk: read it with `attachment_read`';
    return `- \`${f.name}\` (${f.id}) — ${f.mediaType}, ${humanSize(f.size)} — ${where}`;
  });
  const onDisk = files.some((f) => f.path);
  return [
    '### Attached files',
    '',
    `The person attached ${files.length === 1 ? 'this file' : 'these files'} to the run.${onDisk ? ' Files under `inputs/` are read-only: do not edit or delete them.' : ''}`,
    '',
    ...lines,
    ...(files.some((f) => !f.path)
      ? [
          '',
          'For a large or binary file `attachment_url` gives a download link, but downloading needs a tool you are allowed to use for fetching.',
        ]
      : []),
  ].join('\n');
}

const def = <S extends z.ZodRawShape>(t: ToolDef<S>): ToolDef<S> => t;

/** The tools that fetch an attached file; every agent of a run that has attachments gets them, workers included. */
export const ATTACHMENT_TOOL_NAMES: readonly string[] = [
  'attachments_list',
  'attachment_url',
  'attachment_read',
];

/** Largest image `attachment_read` returns, in bytes. */
export const MAX_READ_IMAGE_BYTES = 4 * 1024 * 1024;
/** Most text bytes one `attachment_read` call returns (also the default). */
export const MAX_READ_TEXT_BYTES = 256 * 1024;
/** How much of a file is looked at to tell text from binary. */
const SNIFF_BYTES = 8 * 1024;
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;
const TEXT_TYPES =
  /^(text\/|application\/(json|xml|yaml|x-yaml|csv|markdown|[a-z.+-]*\+(json|xml)))/;

/** A tool result that is MCP content blocks (an image, say) instead of JSON; `summary` is what the record and structured result keep. */
export class ToolContent {
  constructor(
    readonly content: (
      { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
    )[],
    readonly summary: Record<string, unknown>,
  ) {}
}

/** Where a UTF-8 character that starts at or before `end` (exclusive) stops, so a cut never splits one. */
function utf8Boundary(b: Uint8Array, end: number): number {
  let i = end;
  // Back up over continuation bytes to the lead byte of the last character, then see if all of it is inside.
  let back = 0;
  while (i > 0 && back < 3 && (b[i - 1]! & 0xc0) === 0x80) {
    i--;
    back++;
  }
  if (i === 0) return end;
  const lead = b[i - 1]!;
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return back + 1 >= need ? end : i - 1;
}

const looksLikeText = (head: Uint8Array, whole: boolean): boolean => {
  if (head.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: !whole });
    return true;
  } catch {
    return false;
  }
};

const attachmentsOf = async (c: ToolCtx) => {
  const r = await c.ports.store.runs.get(c.scope.runId);
  if (!r) throw new DomainError('not_found', `Run ${c.scope.runId} not found`);
  return r.value.run;
};

export const ATTACHMENT_TOOLS = [
  def({
    name: 'attachments_list',
    title: 'List attached files',
    description:
      'List the files attached to this run. Each has id, name, mediaType, size, sha256, `path` in the workspace when the file is there, and `url` to download it when it is not copied; call `attachment_url` for a fresh link.',
    input: {},
    run: async (c) => {
      const run = await attachmentsOf(c);
      const delivery = c.attachments.delivery;
      const files = await attachedFiles(c.ports, run, delivery);
      const withUrl = delivery !== 'workspace';
      return {
        attachments: await Promise.all(
          manifestOf(files).map(async (f) => {
            const url = withUrl ? await linkFor(c, f.id) : undefined;
            return { ...f, ...(url ? { url: url.url } : {}) };
          }),
        ),
      };
    },
  }),

  def({
    name: 'attachment_url',
    title: 'Get a download link for an attached file',
    description:
      'Get a download link for one attached file. It works for a few minutes, and a link from this server works once, so ask again for another. Only files attached to your own run can be fetched.',
    input: { id: z.string().describe('The attachment id from attachments_list') },
    run: async (c, a) => {
      const run = await attachmentsOf(c);
      // The token says which run is asking; only that run's own attachments can be linked, never another run's.
      if (!(run.input.attachments ?? []).some((x) => x === a.id))
        throw new ScopeError('out_of_scope', 'That file is not attached to your run');
      const link = await linkFor(c, a.id);
      if (!link) throw new DomainError('not_found', `No download link is available for ${a.id}`);
      const meta = await c.ports.artifacts.get(a.id);
      return {
        id: a.id,
        ...(meta ? { name: meta.name, mediaType: meta.mediaType, size: meta.size } : {}),
        url: link.url,
        expiresInSeconds: DOWNLOAD_TTL_SECONDS,
        singleUse: !link.presigned,
      };
    },
  }),
  def({
    name: 'attachment_read',
    title: 'Read an attached file',
    description:
      'Read one attached file through this tool, with no download. A png, jpeg, gif or webp up to 4 MB comes back as an image. A text file comes back as text, up to 256 KB a call: page with `offset` and `length` (bytes) while `more` is true. Anything else says why it cannot be read here.',
    input: {
      id: z.string().describe('The attachment id from attachments_list'),
      offset: z.number().int().min(0).optional().describe('Byte to start at (text only)'),
      length: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Bytes to return (text only, at most 256 KB)'),
    },
    run: async (c, a) => {
      const run = await attachmentsOf(c);
      if (!(run.input.attachments ?? []).some((x) => x === a.id))
        throw new ScopeError('out_of_scope', 'That file is not attached to your run');
      const meta = await c.ports.artifacts.get(a.id);
      if (!meta) throw new DomainError('not_found', `Attachment ${a.id} no longer exists`);
      const files = await attachedFiles(c.ports, run, c.attachments.delivery);
      const onDisk = files.find((f) => f.id === a.id)?.path;
      const info = { id: meta.id, name: meta.name, mediaType: meta.mediaType, size: meta.size };
      const refuse = (reason: string) => ({
        ...info,
        readable: false,
        reason,
        instead: onDisk
          ? `Open it from the workspace at \`${onDisk}\`.`
          : 'Call `attachment_url` for a download link; downloading needs a tool you are allowed to use for fetching.',
      });
      const type = meta.mediaType.split(';')[0]!.trim().toLowerCase();

      if (IMAGE_TYPES.test(type)) {
        if (meta.size > MAX_READ_IMAGE_BYTES)
          return refuse(
            `The image is ${meta.size} bytes; this tool returns images up to ${MAX_READ_IMAGE_BYTES}.`,
          );
        const got = await c.ports.artifacts.read(a.id, { start: 0, end: meta.size - 1 });
        if (!got) throw new DomainError('not_found', `Content of ${a.id} is missing`);
        const summary = { ...info, readable: true, kind: 'image' };
        return new ToolContent(
          [
            { type: 'image', data: Buffer.from(got.bytes).toString('base64'), mimeType: type },
            { type: 'text', text: `${meta.name} (${meta.mediaType}, ${meta.size} bytes)` },
          ],
          summary,
        );
      }

      const headLen = Math.min(meta.size, SNIFF_BYTES);
      const head =
        headLen === 0
          ? new Uint8Array()
          : (await c.ports.artifacts.read(a.id, { start: 0, end: headLen - 1 }))?.bytes;
      if (!head) throw new DomainError('not_found', `Content of ${a.id} is missing`);
      if (
        !(TEXT_TYPES.test(type) ? !head.includes(0) : looksLikeText(head, meta.size <= SNIFF_BYTES))
      )
        return refuse(`This is not a text or image file this tool can show (${meta.mediaType}).`);

      const want = Math.min(a.length ?? MAX_READ_TEXT_BYTES, MAX_READ_TEXT_BYTES);
      let start = Math.min(a.offset ?? 0, meta.size);
      let bytes: Uint8Array = new Uint8Array();
      if (start < meta.size) {
        const got = await c.ports.artifacts.read(a.id, {
          start,
          end: Math.min(start + want + 3, meta.size) - 1,
        });
        if (!got) throw new DomainError('not_found', `Content of ${a.id} is missing`);
        // Start on a character: skip continuation bytes an offset landed in the middle of.
        let skip = 0;
        while (skip < 3 && skip < got.bytes.length && (got.bytes[skip]! & 0xc0) === 0x80) skip++;
        start += skip;
        const room = Math.max(0, Math.min(want, got.bytes.length - skip));
        let end = skip + room;
        // Not the end of the file: do not cut a character in two; always move at least one whole character.
        if (start + room < meta.size) end = Math.max(utf8Boundary(got.bytes, end), skip);
        if (end === skip && got.bytes.length > skip) {
          const lead = got.bytes[skip]!;
          end = Math.min(
            got.bytes.length,
            skip + (lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1),
          );
        }
        bytes = got.bytes.subarray(skip, end);
      }
      return {
        ...info,
        readable: true,
        kind: 'text',
        offset: start,
        returned: bytes.length,
        more: start + bytes.length < meta.size,
        text: new TextDecoder().decode(bytes),
      };
    },
  }),
] as const;

/** The store's own presigned URL when it has one; otherwise a one-use link on this server. */
async function linkFor(
  c: ToolCtx,
  id: string,
): Promise<{ url: string; presigned: boolean } | undefined> {
  const direct = await c.ports.artifacts.urlFor?.(id, { ttlSeconds: DOWNLOAD_TTL_SECONDS });
  if (direct) return { url: direct, presigned: true };
  const own = await c.downloadUrl?.(id, DOWNLOAD_TTL_SECONDS);
  return own ? { url: own, presigned: false } : undefined;
}
