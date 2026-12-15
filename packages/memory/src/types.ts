/**
 * Memory records as files: one idea per markdown file with a YAML header. The folder a file is in is its level
 * (its scope); the header never repeats it.
 */

/** Kinds Krama knows. `kind` is an open string: an unknown kind is kept, not refused. */
export const MEMORY_KINDS = ['fact', 'lesson', 'preference', 'reference'] as const;

export type MemoryStatus = 'proposed' | 'active' | 'retired';

/** The YAML header. Only `id`, `kind`, `summary` and `status` are required. Unknown fields are kept as they are. */
export interface MemoryHeader {
  id: string;
  kind: string;
  /** One or two sentences: what appears in the brief, in search results and in lists. */
  summary: string;
  status: MemoryStatus;
  tags?: string[];
  /** Optional exact-match keys (`tool` is the only one used at first). Most records have none. */
  applies_to?: Record<string, string>;
  /** `untrusted` when derived from outside content. Absent means `trusted`. */
  trust?: 'trusted' | 'untrusted';
  source?: { run?: string; evidence?: string[] };
  /** ISO date the record was last confirmed to be still true. */
  confirmed?: string;
  [extra: string]: unknown;
}

export interface MemoryRecordFile {
  /** Path relative to the memory root, with `/` separators. */
  path: string;
  header: MemoryHeader;
  /** The first `#` heading of the body; the summary when the body has none. */
  title: string;
  /** Markdown after the header, unchanged. */
  body: string;
}

/** What is wrong with a record file. Parsing never throws on bad content; it reports. */
export interface MemoryProblem {
  path: string;
  code: 'no_header' | 'bad_yaml' | 'missing_field' | 'bad_field' | 'secret' | 'bad_path';
  message: string;
}

/** Who a brief is for. A level that needs a value that is absent contributes nothing. */
export interface MemoryContext {
  project?: string;
  agent?: string;
}

/**
 * One level of memory: where its records are for a context. Levels are an ordered list, most general first; when two
 * records disagree the later (more specific) level wins. Adding a level is adding an entry, nothing else.
 */
export interface MemoryLevel {
  name: string;
  /** Folder relative to the memory root, or `undefined` when the context does not reach this level. */
  dir(ctx: MemoryContext): string | undefined;
}

export interface BriefOptions {
  /** Tools the agent has; records whose `applies_to.tool` matches one are included in full. */
  tools?: string[];
  /** Upper bound on the brief, in characters. Default 6000. */
  maxChars?: number;
  /** Times each record was loaded, by id. Least-used records are left out first when the brief is too long. */
  uses?: Record<string, number>;
}

export interface Brief {
  /** Markdown to append to the agent's instructions. Empty when there is nothing to say. */
  text: string;
  /** Ids included in full, ids included as one line, and ids left out for size. */
  full: string[];
  listed: string[];
  dropped: string[];
}
