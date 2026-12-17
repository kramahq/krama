import type { ChangedFile, RunChangeSet } from '@kramahq/contract';
import type { ActivityItem } from '@kramahq/sdk';
import { agentWrites } from './activity';

/** What a person sees for how a file changed. */
export const CHANGE_LABEL: Record<ChangedFile['change'], string> = {
  added: 'Added',
  modified: 'Changed',
  deleted: 'Removed',
  renamed: 'Moved',
};

/** The last part of a path: what a person recognises a file by. */
export const fileName = (path: string): string => path.split('/').at(-1) || path;

/**
 * "3 files changed: README.md, src/app.ts, +1 more" (or "1 file changed: README.md"). Names are shown as written, in the
 * order the runner listed them; `more` counts the ones that are not named, including files the runner left off its list.
 */
export function summariseFiles(
  files: readonly Pick<ChangedFile, 'path'>[],
  omittedFiles = 0,
  show = 2,
): string {
  const total = files.length + omittedFiles;
  if (total === 0) return 'No files changed';
  const names = files.slice(0, show).map((f) => f.path);
  const more = total - names.length;
  return `${total} ${total === 1 ? 'file' : 'files'} changed: ${names.join(', ')}${more > 0 ? `, +${more} more` : ''}`;
}

/** Why a file's content is not here, in a sentence an administrator can act on. */
export function omittedText(
  f: Pick<ChangedFile, 'omitted'>,
  maxFileBytes: number,
): string | undefined {
  switch (f.omitted) {
    case 'too_large':
      return `Larger than the upload limit (${bytesText(maxFileBytes)}); only its name, size and fingerprint were uploaded.`;
    case 'binary':
      return 'Not text; only its name, size and fingerprint were uploaded.';
    case 'turn_limit':
      return 'This turn changed more than the runner uploads at once; only its name, size and fingerprint were uploaded.';
    case 'spool_full':
      return 'The machine was offline for long and could not hold the content; only its name, size and fingerprint were uploaded.';
    case 'policy':
      return 'This machine’s policy does not upload this file’s content.';
    case 'unreadable':
      return 'The machine could not read it as it changed.';
    default:
      return undefined;
  }
}

/** "1 MiB", "256 KiB". */
export function bytesText(n: number): string {
  if (n >= 1024 * 1024) return `${+(n / (1024 * 1024)).toFixed(1)} MiB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KiB`;
  return `${n} bytes`;
}

/** The files of a change set that went up as a hash only. */
export const hashOnly = (set: Pick<RunChangeSet, 'files'>): ChangedFile[] =>
  set.files.filter((f) => !f.body && f.change !== 'deleted');

/** The part of a unified diff for each file, by the path it names (the new one, or the old one for a removal). */
export function splitPatch(patch: string): Map<string, string> {
  const out = new Map<string, string>();
  let current: string[] = [];
  let name: string | undefined;
  const flush = () => {
    if (name !== undefined && current.length) out.set(name, `${current.join('\n')}\n`);
  };
  for (const line of patch.split('\n')) {
    const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (m) {
      flush();
      current = [line];
      name = m[2]!;
    } else if (name !== undefined) current.push(line);
  }
  // The last file has no line after it: drop the empty piece a closing newline leaves.
  if (current.at(-1) === '') current.pop();
  flush();
  return out;
}

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'context';

/** A line of a unified diff, and how to show it. The `diff --git`, `---` and `+++` lines are dropped: the file is named above. */
export function diffLines(diff: string): { kind: DiffLineKind; text: string }[] {
  const out: { kind: DiffLineKind; text: string }[] = [];
  for (const line of diff.split('\n')) {
    if (
      line === '' ||
      /^(diff --git|--- |\+\+\+ |index |new file mode|deleted file mode)/.test(line)
    )
      continue;
    if (line.startsWith('@@')) out.push({ kind: 'hunk', text: line });
    else if (line.startsWith('\\') || line.startsWith('Binary files'))
      out.push({ kind: 'meta', text: line });
    else if (line.startsWith('+')) out.push({ kind: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) out.push({ kind: 'del', text: line.slice(1) });
    else out.push({ kind: 'context', text: line.slice(1) });
  }
  return out;
}

/** Who wrote the files of a turn, as far as the activity feed says. */
export interface Writers {
  /** Per changed path, the roles that wrote it, in first-write order. A path nobody is known to have written is absent. */
  byPath: Map<string, string[]>;
  /** Everyone in `byPath`, in first-write order. */
  roles: string[];
}

/** Whether a recorded path is this workspace file, on whole segments. A relative path has to be the file's own path. */
function namesFile(recorded: string, file: string): boolean {
  const p = recorded.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (p === file) return true;
  return /^(?:\/|[a-z]:\/)/i.test(p) && p.endsWith(`/${file}`);
}

/**
 * A change set is a snapshot of a shared folder after a turn of the lead, so its own `agent` does not say who wrote the
 * files. This reads that from the feed: the writes by agents other than the orchestrator, inside the turn's time window.
 */
export function changeWriters(
  items: readonly ActivityItem[],
  set: {
    turn: Pick<RunChangeSet['turn'], 'startedAt' | 'endedAt'>;
    files: readonly Pick<ChangedFile, 'path'>[];
  },
): Writers {
  const byPath = new Map<string, string[]>();
  const roles: string[] = [];
  const from = Date.parse(set.turn.startedAt);
  const to = Date.parse(set.turn.endedAt);
  const writes = agentWrites(items)
    .filter((w) => w.role !== 'orchestrator')
    .map((w) => ({ ...w, t: Date.parse(w.at) }))
    .filter((w) => w.t >= from && w.t <= to)
    .sort((a, b) => a.t - b.t);
  for (const w of writes) {
    // `/…/deck/a.md` ends in both `deck/a.md` and `a.md`: it is the longer of the two.
    let path: string | undefined;
    for (const f of set.files)
      if (namesFile(w.path, f.path) && (!path || f.path.length > path.length)) path = f.path;
    if (!path) continue;
    const who = byPath.get(path) ?? [];
    if (!who.includes(w.role)) byPath.set(path, [...who, w.role]);
    if (!roles.includes(w.role)) roles.push(w.role);
  }
  return { byPath, roles };
}

export interface StepGroup {
  /** `undefined`: a turn the control plane could not tie to a step; each such turn is a group of its own. */
  stepId: string | undefined;
  sets: RunChangeSet[];
}

/**
 * Change sets grouped by the step they belong to, in the order the first of each was recorded. A turn with no step is
 * its own group, so it can be named by what it changed and when.
 */
export function groupByStep(sets: readonly RunChangeSet[]): StepGroup[] {
  const groups = new Map<string, StepGroup>();
  for (const s of sets) {
    const key = s.stepId ?? `turn:${s.id}`;
    const g = groups.get(key) ?? { stepId: s.stepId, sets: [] };
    g.sets.push(s);
    groups.set(key, g);
  }
  return [...groups.values()];
}

/** The files of several turns, a file that changed twice once (its last change counts). */
export function mergedFiles(sets: readonly RunChangeSet[]): ChangedFile[] {
  const byPath = new Map<string, ChangedFile>();
  for (const s of sets) for (const f of s.files) byPath.set(f.path, f);
  return [...byPath.values()];
}

const LOWER: Record<ChangedFile['change'], string> = {
  added: 'added',
  modified: 'changed',
  deleted: 'removed',
  renamed: 'moved',
};

/**
 * A title for changes that belong to no step, from what they changed: "Added briefing.md and outline.md", "Changed
 * app.ts, added 2 files", "Changed 5 files".
 */
export function changeTitle(
  files: readonly Pick<ChangedFile, 'path' | 'change'>[],
  omitted = 0,
): string {
  if (files.length === 0)
    return omitted ? `Changed ${omitted} ${omitted === 1 ? 'file' : 'files'}` : 'No files changed';
  const kinds = [...new Set(files.map((f) => f.change))];
  const names = (fs: readonly Pick<ChangedFile, 'path'>[]) =>
    fs.length === 1
      ? fileName(fs[0]!.path)
      : fs.length === 2
        ? `${fileName(fs[0]!.path)} and ${fileName(fs[1]!.path)}`
        : `${fs.length} files`;
  const more = omitted ? `, and ${omitted} more` : '';
  if (kinds.length === 1) return `${CHANGE_LABEL[kinds[0]!]} ${names(files)}${more}`;
  if (kinds.length > 2 || files.length > 4) return `Changed ${files.length + omitted} files`;
  const parts = kinds.map((k) => {
    const fs = files.filter((f) => f.change === k);
    return `${LOWER[k]} ${names(fs)}`;
  });
  const t = parts.join(', ');
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}${more}`;
}

/** When a group of turns ran: "17 Dec, 11:30 to 11:32", one time when they started and ended in the same minute. */
export function turnSpan(sets: readonly Pick<RunChangeSet, 'turn' | 'at'>[]): string {
  const starts = sets
    .map((s) => Date.parse(s.turn?.startedAt ?? s.at))
    .filter((n) => !Number.isNaN(n));
  const ends = sets.map((s) => Date.parse(s.turn?.endedAt ?? s.at)).filter((n) => !Number.isNaN(n));
  if (!starts.length || !ends.length) return '';
  const a = new Date(Math.min(...starts));
  const b = new Date(Math.max(...ends));
  const day = a.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const hm = (d: Date) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return hm(a) === hm(b) ? `${day}, ${hm(a)}` : `${day}, ${hm(a)} to ${hm(b)}`;
}
