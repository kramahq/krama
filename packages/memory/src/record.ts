import { randomBytes } from 'node:crypto';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import type { MemoryHeader, MemoryProblem, MemoryRecordFile } from './types.js';

const REQUIRED = ['id', 'kind', 'summary', 'status'] as const;
/** Known optional fields, in the order they are written. */
const OPTIONAL = ['tags', 'applies_to', 'trust', 'source', 'confirmed'] as const;

const knownSchema = z.looseObject({
  id: z.string(),
  kind: z.string(),
  summary: z.string(),
  status: z.enum(['proposed', 'active', 'retired']),
  tags: z.array(z.string()).optional(),
  applies_to: z.record(z.string(), z.string()).optional(),
  trust: z.enum(['trusted', 'untrusted']).optional(),
  source: z
    .looseObject({ run: z.string().optional(), evidence: z.array(z.string()).optional() })
    .optional(),
  confirmed: z.string().optional(),
});

interface HeaderIssue {
  code: 'missing_field' | 'bad_field';
  message: string;
}

function headerIssues(header: unknown): HeaderIssue[] {
  if (typeof header !== 'object' || header === null || Array.isArray(header)) {
    return [{ code: 'bad_field', message: 'the header must be a map of fields' }];
  }
  const h = header as Record<string, unknown>;
  const issues: HeaderIssue[] = [];
  const missing = new Set<string>();
  for (const key of REQUIRED) {
    const v = h[key];
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) {
      missing.add(key);
      issues.push({
        code: 'missing_field',
        message: `\`${key}\` is required and must not be empty`,
      });
    }
  }
  const result = knownSchema.safeParse(h);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const key = String(issue.path[0] ?? '');
      if (missing.has(key)) continue;
      const where = issue.path.map(String).join('.');
      issues.push({
        code: 'bad_field',
        message: `\`${where}\` is the wrong type: ${issue.message}`,
      });
    }
  }
  return issues;
}

/** Messages for everything wrong with a header; empty when it is valid. Unknown fields are allowed. */
export function validateHeader(header: unknown): string[] {
  return headerIssues(header).map((i) => i.message);
}

interface SecretRule {
  label: string;
  re: RegExp;
}

const SECRET_RULES: SecretRule[] = [
  { label: 'private key block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/ },
  { label: 'API token (sk-)', re: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { label: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/ },
  { label: 'Slack token', re: /\bxox[abpors]-[A-Za-z0-9-]{10,}/ },
  { label: 'AWS access key id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
];

const ASSIGNMENT =
  /(?:password|passwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|token)["']?\s*[:=]\s*["']?([^\s"'#,;]+)/gi;

const PLACEHOLDER_START =
  /^(?:<|\$|\{|%|\[|\*|\.\.\.|your|xxx|changeme|example|redacted|dummy|sample|placeholder)/i;

function isPlaceholder(value: string): boolean {
  if (PLACEHOLDER_START.test(value)) return true;
  // Real credentials mix letters and digits; plain words are prose ("password: required").
  return value.length < 8 || !/[A-Za-z]/.test(value) || !/[0-9]/.test(value);
}

/** Short descriptions of obvious credentials in the text. Never contains the secret itself. Conservative on purpose. */
export function findSecrets(text: string): string[] {
  const found: string[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const rule of SECRET_RULES) {
      if (rule.re.test(line)) found.push(`${rule.label} on line ${i + 1}`);
    }
    for (const m of line.matchAll(ASSIGNMENT)) {
      if (!isPlaceholder(m[1] ?? '')) found.push(`credential assignment on line ${i + 1}`);
    }
  });
  return found;
}

const FENCE = /^\s*(```|~~~)/;

function titleOf(body: string): string | undefined {
  let fenced = false;
  for (const line of body.split('\n')) {
    if (FENCE.test(line)) fenced = !fenced;
    else if (!fenced) {
      const m = /^# +(.+?)\s*#*\s*$/.exec(line);
      if (m?.[1]) return m[1];
    }
  }
  return undefined;
}

const HEADER_BLOCK = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/;

/** Reads one record file. Never throws; bad content comes back as problems and no record. */
export function parseRecord(
  path: string,
  text: string,
): { record?: MemoryRecordFile; problems: MemoryProblem[] } {
  const problems: MemoryProblem[] = [];
  const problem = (code: MemoryProblem['code'], message: string) =>
    problems.push({ path, code, message });

  const src = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, '\n');
  const m = HEADER_BLOCK.exec(src);
  if (!m) {
    problem('no_header', 'the file must start with a YAML header between `---` lines');
    return { problems };
  }

  let raw: unknown;
  try {
    raw = parseYaml(m[1] ?? '');
  } catch (e) {
    problem('bad_yaml', `the header is not valid YAML: ${(e as Error).message.split('\n')[0]}`);
    return { problems };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    if (raw === null || raw === undefined) {
      for (const key of REQUIRED)
        problem('missing_field', `\`${key}\` is required and must not be empty`);
    } else {
      problem('bad_yaml', 'the header must be a map of fields');
    }
    return { problems };
  }

  for (const issue of headerIssues(raw)) problem(issue.code, issue.message);
  for (const s of findSecrets(src)) problem('secret', `looks like a credential (${s}); remove it`);
  if (problems.length > 0) return { problems };

  // A blank line between the header and the body is style, not content.
  const body = src.slice(m[0].length).replace(/^\n/, '');
  const header = raw as MemoryHeader;
  return { record: { path, header, title: titleOf(body) ?? header.summary, body }, problems };
}

/** Stable text for a record: fixed field order, unknown fields last in their original order, LF, one final newline. */
export function serializeRecord(header: MemoryHeader, body: string): string {
  const ordered: Record<string, unknown> = {};
  const known = new Set<string>([...REQUIRED, ...OPTIONAL]);
  for (const key of [...REQUIRED, ...OPTIONAL]) {
    if (header[key] !== undefined) ordered[key] = header[key];
  }
  for (const key of Object.keys(header)) {
    if (!known.has(key) && header[key] !== undefined) ordered[key] = header[key];
  }
  const yaml = stringifyYaml(ordered, { lineWidth: 0 });
  const text = body.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  return text === '' ? `---\n${yaml}---\n` : `---\n${yaml}---\n\n${text}\n`;
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** `mem_` + 10 characters of millisecond time + 16 random ones, Crockford base32, so ids sort by creation. */
export function newRecordId(): string {
  let t = Date.now();
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32]! + time;
    t = Math.floor(t / 32);
  }
  let rand = '';
  for (const b of randomBytes(16)) rand += CROCKFORD[b % 32]!;
  return `mem_${time}${rand}`;
}

export { headerIssues };
