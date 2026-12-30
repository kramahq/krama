import { parseDocument } from 'yaml';

/*
 * `SKILL.md`: a block of YAML between two lines of dashes with a name and a description, and what the agent reads when it
 * uses the skill.
 */

const FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export interface SkillFile {
  name: string;
  description: string;
  body: string;
}

/** What a `SKILL.md` says, or why it is not one. */
export function readSkill(text: string): SkillFile | { problem: string } {
  const m = FRONTMATTER.exec(text);
  if (!m)
    return { problem: 'it does not begin with a name and a description between two lines of ---' };
  const doc = parseDocument(m[1]!);
  const data: unknown = doc.errors.length ? undefined : doc.toJS();
  if (typeof data !== 'object' || data === null || Array.isArray(data))
    return { problem: 'the part between the two lines of --- is not valid YAML' };
  const { name, description } = data as Record<string, unknown>;
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    typeof description !== 'string' ||
    !description.trim()
  )
    return { problem: 'it needs a name and a description' };
  return { name, description, body: text.slice(m[0].length).replace(/^(\r?\n)+/, '') };
}

const ended = (body: string): string => `${body.replace(/\s+$/, '')}\n`;

/** A new `SKILL.md`. */
export const newSkill = (s: SkillFile): string =>
  [
    '---',
    `name: ${s.name}`,
    `description: ${JSON.stringify(s.description)}`,
    '---',
    '',
    ended(s.body),
  ].join('\n');

/** The same file with another description and text. Everything else it sets, comments included, stays as it is written. */
export function rewriteSkill(
  text: string,
  to: Pick<SkillFile, 'description' | 'body'>,
): { text: string } | { problem: string } {
  const now = readSkill(text);
  if ('problem' in now) return now;
  const doc = parseDocument(FRONTMATTER.exec(text)![1]!);
  if (now.description !== to.description) doc.set('description', to.description);
  return { text: `---\n${doc.toString({ lineWidth: 0 }).trimEnd()}\n---\n\n${ended(to.body)}` };
}
