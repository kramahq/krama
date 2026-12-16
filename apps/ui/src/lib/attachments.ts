import { API_BASE } from '@/api/client';
import { currentToken } from '@/api/auth';

/** The only types ever shown with an <img>. SVG can carry script, so it is a download like any other file. */
const PASSIVE_IMAGES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
]);
export const isPassiveImage = (mediaType: string | undefined): boolean =>
  !!mediaType && PASSIVE_IMAGES.has(mediaType.toLowerCase().split(';')[0]!.trim());

/** Bigger images get an icon: decoding a huge file just for a thumbnail is not worth it. */
export const THUMBNAIL_MAX_BYTES = 10 * 1024 * 1024;

/** "1.4 MB". Binary steps, as file managers show them. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** Shortens the middle and keeps the end, so the extension stays visible. */
export function middleTruncate(name: string, max = 34): string {
  if (name.length <= max) return name;
  const tail = Math.ceil((max - 1) * 0.4);
  return `${name.slice(0, max - 1 - tail)}…${name.slice(name.length - tail)}`;
}

export type FileKind = 'image' | 'audio' | 'video' | 'document' | 'other';
export function fileKind(mediaType: string | undefined): FileKind {
  const t = (mediaType ?? '').toLowerCase();
  if (t.startsWith('image/')) return 'image';
  if (t.startsWith('audio/')) return 'audio';
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('text/') || t === 'application/pdf' || t.includes('document')) return 'document';
  return 'other';
}

export interface AttachLimits {
  maxBytes: number;
  maxPerRun: number;
  maxTotalBytes: number;
}

/** The same file picked twice: same name, size and last-modified time. */
export const fileKey = (f: File): string => `${f.name}\u0000${f.size}\u0000${f.lastModified}`;

/** Why a file cannot be attached, in words for the person, or undefined when it can. `count` and `total` are what is already attached. */
export function refusal(
  file: File,
  limits: AttachLimits,
  have: { count: number; total: number },
): string | undefined {
  if (file.size === 0) return `“${file.name}” is empty, so it was not attached.`;
  if (file.size > limits.maxBytes)
    return `“${file.name}” is ${formatBytes(file.size)}. One file can be at most ${formatBytes(limits.maxBytes)}.`;
  if (have.count >= limits.maxPerRun)
    return `“${file.name}” was not attached. A run takes at most ${limits.maxPerRun} ${limits.maxPerRun === 1 ? 'file' : 'files'}.`;
  if (have.total + file.size > limits.maxTotalBytes)
    return `“${file.name}” was not attached. Files on one run can add up to at most ${formatBytes(limits.maxTotalBytes)}.`;
  return undefined;
}

/** An artifact's bytes. The content route needs the bearer token, so an <img src> cannot point at it. */
export async function fetchArtifactBlob(id: string, signal?: AbortSignal): Promise<Blob> {
  const token = currentToken();
  const res = await fetch(`${API_BASE}/artifacts/${encodeURIComponent(id)}/content`, {
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error(`Could not load the file (HTTP ${res.status}).`);
  return res.blob();
}

/** The text of a changed file, or the diff of a turn, by its hash (the route needs the bearer token). */
export async function fetchChangeContent(
  runId: string,
  sha256: string,
  signal?: AbortSignal,
): Promise<string> {
  const token = currentToken();
  const res = await fetch(
    `${API_BASE}/runs/${encodeURIComponent(runId)}/changes/content/${encodeURIComponent(sha256)}`,
    {
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      ...(signal ? { signal } : {}),
    },
  );
  if (!res.ok) throw new Error(`Could not load the content (HTTP ${res.status}).`);
  return res.text();
}

/** Saves bytes under a name. The type is flattened so the browser can only save it, never open it. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  // Revoked after the click has been handled, or some browsers cancel the save.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
