import {
  studioAgentId,
  studioPackName,
  type StudioIssue,
  type StudioOutline,
  type StudioOutlineAgent,
  type StudioPack,
  type ToolKeyAs,
} from '@kramahq/contract';
import type { Tone } from './status';

/*
 * The words and small rules of the Studio, in one place, so every screen says the same thing the same way.
 */

/** A pack's state as a badge: what a person reads, and its tone. */
export function packStateWords(pack: Pick<StudioPack, 'state' | 'latest' | 'waiting'>): {
  label: string;
  tone: Tone;
} {
  if (pack.waiting)
    return { label: `Version ${pack.waiting.version} waits to be allowed`, tone: 'you' };
  if (pack.state === 'new') return { label: 'Not published', tone: 'neutral' };
  if (pack.state === 'changed') return { label: 'Unpublished changes', tone: 'neutral' };
  return {
    label: pack.latest ? `Published, version ${pack.latest.number}` : 'Published',
    tone: 'ok',
  };
}

/** The longest name the Studio offers to make for a pack. The server allows more; a person never needs it. */
export const PACK_NAME_MAX = 40;

/** Lowercase words joined by hyphens, nothing else: "Fact checker!" becomes "fact-checker". */
export function slugify(text: string, max = PACK_NAME_MAX): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.slice(0, max).replace(/-+$/, '');
}

/** A pack name made from the first few words of what the team is for. */
export function nameFromDescription(description: string): string {
  const words = description
    .split(/\s+/)
    .map((w) => slugify(w))
    .filter(Boolean)
    .slice(0, 4);
  return slugify(words.join('-'));
}

/** What is wrong with a pack name, said as what to type; undefined when it is good. */
export function packNameProblem(name: string): string | undefined {
  if (!name) return 'Give the pack a name';
  if (name.length > PACK_NAME_MAX) return `Use at most ${PACK_NAME_MAX} characters`;
  const r = studioPackName.safeParse(name);
  return r.success
    ? undefined
    : (r.error.issues[0]?.message ?? 'Use lowercase letters, digits and hyphens');
}

/** An agent id made from the role a person gave it ("Fact checker" is `fact-checker`). Starts with a letter. */
export function agentIdFrom(role: string): string {
  const slug = slugify(role, 63).replace(/^[^a-z]+/, '');
  return slug;
}

/** What is wrong with an agent id, said as what to type; undefined when it is good. */
export function agentIdProblem(id: string): string | undefined {
  if (!id) return 'Give it a name';
  const r = studioAgentId.safeParse(id);
  return r.success
    ? undefined
    : (r.error.issues[0]?.message ?? 'Use lowercase letters, digits and hyphens');
}

/** A question's name made from its label, as camelCase: "Who is it for?" is `whoIsItFor`. */
export function inputNameFrom(label: string): string {
  const words = label
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    // A name starts with a letter: "3 slides" is `slides`.
    .replace(/^[^A-Za-z]+/, '')
    .trim()
    .split(' ')
    .filter(Boolean);
  const name = words
    .map((w, i) =>
      i === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase(),
    )
    .join('');
  return name.slice(0, 63);
}

/** The first letter as a capital, for a role that starts a sentence ("orchestrator leads" reads as a typo). */
export const capitalise = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** An agent of the outline by its id. */
export const agentOf = (
  outline: StudioOutline,
  id: string | undefined,
): StudioOutlineAgent | undefined => (id ? outline.agents.find((a) => a.id === id) : undefined);

/** The name a person reads for an agent: its role, or its id when it has none. */
export const roleOf = (outline: StudioOutline, id: string | undefined): string =>
  agentOf(outline, id)?.role || id || '';

/** The part of an agent or of the pack a problem is about, in words. */
export const PART_WORDS: Record<NonNullable<StudioIssue['target']>['part'], string> = {
  pack: 'the pack',
  team: 'the team',
  calls: 'who it calls',
  instructions: 'instructions',
  runs_on: 'what it runs on',
  tools: 'tools',
  skills: 'skills',
  secrets: 'secrets',
  source: 'where it comes from',
  inputs: 'what is asked at the start',
  file: 'a file',
};

/** Errors first, then warnings; otherwise in the order the server found them. */
export const sortIssues = (issues: readonly StudioIssue[]): StudioIssue[] =>
  [...issues].sort((a, b) => (a.severity === 'error' ? 0 : 1) - (b.severity === 'error' ? 0 : 1));

/** The kind of answer a start question takes, in words: "Text", "One of: plain, formal". */
export function inputTypeWords(field: { type: string; options?: string[] | undefined }): string {
  switch (field.type) {
    case 'number':
      return 'Number';
    case 'yes_no':
      return 'Yes or no';
    case 'choice':
      return field.options?.length ? `One of: ${field.options.join(', ')}` : 'One of a list';
    default:
      return 'Text';
  }
}

/** The agents `id` can reach by calling, directly or through others (not `id` itself unless there is a loop). */
export function reachableFrom(outline: StudioOutline, id: string): Set<string> {
  const seen = new Set<string>();
  const next = [id];
  while (next.length > 0) {
    const at = agentOf(outline, next.pop());
    for (const c of at?.calls ?? []) {
      if (seen.has(c.agent)) continue;
      seen.add(c.agent);
      next.push(c.agent);
    }
  }
  return seen;
}

/** Agents `caller` could be given to call: not itself, not one it calls already, and none that would make a loop. */
export function possibleCallees(outline: StudioOutline, caller: string): StudioOutlineAgent[] {
  const calls = new Set(agentOf(outline, caller)?.calls.map((c) => c.agent) ?? []);
  return outline.agents.filter(
    (a) => a.id !== caller && !calls.has(a.id) && !reachableFrom(outline, a.id).has(caller),
  );
}

/** Agents that could be given `agent` to call: not itself, not one already calling it, none that would make a loop. */
export function possibleCallers(outline: StudioOutline, agent: string): StudioOutlineAgent[] {
  const below = reachableFrom(outline, agent);
  return outline.agents.filter(
    (a) =>
      a.id !== agent &&
      a.kind !== 'external' &&
      !a.calls.some((c) => c.agent === agent) &&
      !below.has(a.id),
  );
}

/**
 * The server's words for each field of a refused change, by the field's last name (`changes.0.id` is `id`), and what is
 * left for no field. A 422 carries `errors[]`; anything else is one message.
 */
export function studioFieldErrors(err: unknown): {
  fields: Record<string, string>;
  other: string | undefined;
} {
  const fields: Record<string, string> = {};
  const problem = (err as { problem?: { errors?: { field?: string; message?: string }[] } })
    ?.problem;
  const list = problem?.errors ?? [];
  const loose: string[] = [];
  for (const e of list) {
    const field = e.field?.split('.').pop();
    if (field && e.message && !(field in fields) && !/^\d+$/.test(field)) fields[field] = e.message;
    else if (e.message) loose.push(e.message);
  }
  const message = err instanceof Error ? err.message : err ? String(err) : undefined;
  return {
    fields,
    other: loose.length > 0 ? loose.join(' ') : list.length > 0 ? undefined : message,
  };
}

/** An environment variable suggested for a secret: "github-token" is `GITHUB_TOKEN`. */
export const variableFrom = (secret: string): string =>
  secret
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^[^A-Za-z_]+/, '')
    .replace(/_+$/, '')
    .toUpperCase();

/** The part of an address that carries a key (`tavilyApiKey`), when it has one: a key does not belong there. */
export const keyInAddress = (url: string): string | undefined =>
  /[?&]([A-Za-z0-9_.-]*(?:key|token|secret|password))=[^&#]/i.exec(url)?.[1];

/** The address and headers of a tool whose key is in `variable`, sent the way `as` says (the engine's `withKey`). */
export function addressWithKey(
  url: string,
  variable: string,
  as: ToolKeyAs,
): { url: string; headers?: Record<string, string> } {
  const key = `\${${variable}}`;
  if (as.in === 'bearer') return { url, headers: { Authorization: `Bearer ${key}` } };
  if (as.in === 'header') return { url, headers: { [as.name]: `${as.prefix ?? ''}${key}` } };
  const [address, fragment] = url.split('#', 2);
  const join = !address!.includes('?') ? '?' : /[?&]$/.test(address!) ? '' : '&';
  return { url: `${address}${join}${as.name}=${key}${fragment ? `#${fragment}` : ''}` };
}

/** A local id for something that has not been sent yet. Not `crypto.randomUUID`: plain http on a LAN is not secure. */
export const localId = (): string => Date.now().toString(36) + Math.random().toString(36).slice(2);

// ---- changes, publishing, checking (the Changes and Check tabs, the publish, try and file pages) ------------------

/** A state of a pack named in the address (`from`, `to`) in words: "Version 2", "the draft", "the published version". */
export function stateWords(at: string | undefined, fallback: string): string {
  if (at === undefined || at === '') return fallback;
  if (at === 'draft') return 'the draft';
  if (at === 'published') return 'the published version';
  if (/^\d+$/.test(at)) return `version ${at}`;
  return `the save ${at.slice(0, 7)}`;
}

/** The heading of a comparison: "Version 2 compared with the draft". */
export const comparedWords = (from: string | undefined, to: string | undefined): string =>
  capitalise(
    `${stateWords(from, 'the published version')} compared with ${stateWords(to, 'the draft')}`,
  );

/** The note a publish starts with: the first three things that changed, joined by "; ". */
export const publishNoteFrom = (entries: readonly { text: string }[]): string =>
  entries
    .slice(0, 3)
    .map((e) => e.text)
    .join('; ');

/** A git ref as a person reads it: `rev/2` (or `refs/tags/v2`) is "version 2", `refs/heads/main` is "main". */
export function refWords(ref: string): string {
  const short = ref.replace(/^refs\/(heads|tags)\//, '');
  const v = /^(?:rev\/|v(?:ersion-?)?)(\d+)$/.exec(short);
  return v ? `version ${v[1]}` : short;
}

/** What a push did, in one line; undefined when something was refused (that is said with the reasons). */
export function pushWords(r: {
  pushed: readonly string[];
  upToDate: readonly string[];
  rejected: readonly unknown[];
}): string | undefined {
  if (r.rejected.length > 0) return undefined;
  if (r.pushed.length === 0) return 'Already there';
  return `Pushed: ${r.pushed.map(refWords).join(', ')}`;
}

/** What a check of "will it run here" found, in one line. */
export function checkSummary(items: readonly { status: string }[]): string {
  const missing = items.filter((i) => i.status === 'missing' || i.status === 'failed').length;
  if (missing === 0) return 'Everything it needs is here.';
  return missing === 1 ? '1 thing is missing.' : `${missing} things are missing.`;
}

/** The pack file's name: the first file of every pack. */
export const PACK_FILE = 'krama-pack.yaml';

/** The files of a pack by folder, the pack file first: `[['', ['krama-pack.yaml', 'README.md']], ['skills/x', […]]]`. */
export function filesByFolder(paths: readonly string[]): [string, string[]][] {
  const folders = new Map<string, string[]>([['', [PACK_FILE]]]);
  for (const p of paths) {
    if (p === PACK_FILE) continue;
    const at = p.lastIndexOf('/');
    const folder = at < 0 ? '' : p.slice(0, at);
    folders.set(folder, [...(folders.get(folder) ?? []), p]);
  }
  return [...folders.entries()].sort(([a], [b]) =>
    a === '' ? -1 : b === '' ? 1 : a.localeCompare(b),
  );
}
