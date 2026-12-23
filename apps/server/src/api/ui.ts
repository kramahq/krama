import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { API_BASE_PATH } from '@kramahq/contract';
import { isLoopback } from './config.js';

/** True when `dir` holds a built web app (an index.html). */
export const hasUi = (dir: string | undefined): dir is string =>
  dir !== undefined && existsSync(join(dir, 'index.html'));

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

/**
 * What a Vite build needs and no more: scripts and fonts from this origin, the API and event streams on this origin,
 * `data:` images (the inline favicon). Styles allow inline because the app sets style attributes at run time.
 */
export const UI_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // blob: is for previews of attached images, which the app fetches with its token and shows from memory.
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  // Only for the sandboxed preview of a file an agent wrote (see FRAME_CSP).
  "frame-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const HTML_HEADERS = {
  'content-security-policy': UI_CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

/**
 * The empty document the app shows agent-written HTML in. That HTML is untrusted, so the document is sandboxed by the
 * response itself (an opaque origin even if it is opened on its own), may run inline script for things like a slide
 * deck's keys, and may load nothing from anywhere, this server included.
 */
export const FRAME_PATH = '/artifact-frame.html';
export const FRAME_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join('; ');

const FRAME_HEADERS = {
  'content-security-policy': FRAME_CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'SAMEORIGIN',
};

const underApi = (path: string): boolean => path === '/api' || path.startsWith('/api/');

/**
 * Maps a request path to a file under `root`, or undefined when the path is not one we will serve: anything that
 * decodes to a parent segment, a backslash, a drive or stream colon, NUL, a dotfile, or that resolves (links included)
 * outside `root`.
 */
export function resolveUnder(root: string, rawPath: string): string | undefined {
  if (rawPath.includes('\\')) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return undefined;
  }
  if (!decoded.startsWith('/')) return undefined;
  const segments = decoded.split('/').slice(1);
  for (const s of segments)
    if (s === '..' || s.startsWith('.') || /[\\\0:]/.test(s)) return undefined;
  const base = resolve(root);
  const file = resolve(base, ...segments);
  if (file !== base && !file.startsWith(base + sep)) return undefined;
  try {
    const real = realpathSync(file);
    const realBase = realpathSync(base);
    if (real !== realBase && !real.startsWith(realBase + sep)) return undefined;
    return real;
  } catch {
    return file; // does not exist (yet): the caller finds that out
  }
}

/**
 * Answers a request no API route took, from the built web app in `root`. Returns false when it is not ours to answer
 * (so the caller sends its JSON 404). Files carry no data and need no token; there is no directory listing.
 */
export async function serveUi(
  root: string,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const path = req.raw.url?.split('?')[0]?.split('#')[0] ?? '/';
  if (underApi(path)) return false;

  const file = resolveUnder(root, path);
  if (file === undefined) return false;

  let target: string | undefined;
  try {
    if (statSync(file).isFile()) target = file;
  } catch {
    /* not there */
  }
  // A deep link such as /runs/abc is the app's own route. Missing files under assets/ stay missing.
  const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
  let isIndex = false;
  if (target === undefined) {
    if ((!wantsHtml && path !== '/') || path.startsWith('/assets/')) return false;
    target = join(root, 'index.html');
    isIndex = true;
  } else if (path === '/index.html') isIndex = true;
  const type = TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream';
  const size = statSync(target).size;
  reply.code(200).header('content-type', type).header('content-length', size);
  if (type.startsWith('text/html'))
    reply.headers(!isIndex && path === FRAME_PATH ? FRAME_HEADERS : HTML_HEADERS);
  else reply.header('x-content-type-options', 'nosniff');
  reply.header(
    'cache-control',
    isIndex || type.startsWith('text/html')
      ? 'no-cache'
      : path.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
  );
  if (req.method === 'HEAD') {
    await reply.send();
    return true;
  }
  await reply.send(createReadStream(target));
  return true;
}

export interface AccessInput {
  /** What the server printed it listens on, e.g. `http://127.0.0.1:4747`. */
  url: string;
  host: string;
  home: string;
  token: string;
  uiServed: boolean;
  /** The token was given to the server (a flag or `KRAMA_TOKEN`), so it is in no file of its home. */
  tokenGiven?: boolean;
  /** The web app was turned off or no folder is set for it, so there is nothing to build or find. */
  uiOff?: boolean;
  /** Whether the output is a terminal. */
  isTTY: boolean;
  /** `--print-link`: show the sign-in link even when the output is not a terminal. */
  printLink: boolean;
}

/**
 * The start-up lines that say where to open the app. The token goes into a link only on a loopback server and only
 * where the output is a terminal (or the person asked): logs are kept, and a token in one is a leaked token.
 */
export function accessLines(a: AccessInput): string[] {
  const base = a.url.replace(/\/+$/, '');
  if (a.uiOff && !a.uiServed) return [`API: ${base}${API_BASE_PATH}`];
  if (!a.uiServed)
    return [
      `The web app was not found. Build it with: pnpm -F @kramahq/ui build (or point to it with --ui-dir <path>)`,
      `API: ${base}${API_BASE_PATH}`,
    ];
  const showToken = isLoopback(a.host) && (a.isTTY || a.printLink);
  if (showToken) return [`Open ${base}/#token=${a.token}`];
  const why = isLoopback(a.host)
    ? ''
    : ' The sign-in link is not printed because the server is reachable from other machines.';
  const where = a.tokenGiven
    ? 'the access token this server was given (KRAMA_TOKEN or --token)'
    : `the token in ${join(a.home, 'token')}`;
  return [`Open ${base}/ and sign in with ${where}.${why}`];
}
