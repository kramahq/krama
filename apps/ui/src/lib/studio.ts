import {
  studioAgentId,
  studioPackName,
  type StudioIssue,
  type StudioOutline,
  type StudioOutlineAgent,
  type StudioPack,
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
    return { label: `Version ${pack.waiting.version} waits to be allowed`, tone: 'warn' };
  if (pack.state === 'new') return { label: 'Not published', tone: 'neutral' };
  if (pack.state === 'changed') return { label: 'Unpublished changes', tone: 'warn' };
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

/** What the team runs on, in words: the distinct backend labels, in the order the agents come. */
export function runsOnWords(outline: StudioOutline): string {
  const labels: string[] = [];
  for (const a of outline.agents) {
    const l = a.kind === 'external' ? 'Run by someone else' : a.backend?.label;
    if (l && !labels.includes(l)) labels.push(l);
  }
  return labels.join(', ');
}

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

/** A local id for something that has not been sent yet. Not `crypto.randomUUID`: plain http on a LAN is not secure. */
export const localId = (): string => Date.now().toString(36) + Math.random().toString(36).slice(2);
