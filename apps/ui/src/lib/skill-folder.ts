/*
 * Skills in a folder a person chose on their computer. A browser gives every file of it with its path; a skill is each
 * folder with a `SKILL.md`, with everything under it.
 */

export interface PickedSkill {
  /** The folder's path under the chosen one, or its own name when it is the chosen one. */
  path: string;
  name: string;
  description: string;
  files: { path: string; file: File }[];
  scripts: boolean;
  problem?: string;
}

/** What one save may hold: a request is at most 1 MiB, and files travel a third larger than they are. */
export const MAX_PICKED_BYTES = 700 * 1024;
const MAX_FILES = 200;
const SKIP = new Set(['.git', 'node_modules', '.DS_Store', '__pycache__']);

export const FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** What a `SKILL.md` says after its first part: what the agent reads. */
export const skillBody = (text: string): string =>
  text.replace(FRONTMATTER, '').replace(/^(\r?\n)+/, '');

export const skillName = (folder: string): string =>
  folder
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/** One line of the first part, for a list. The server reads it properly, and has the last word on it. */
const described = (text: string): string | undefined => {
  const head = FRONTMATTER.exec(text)?.[1];
  const line = head && /^description:[ \t]*(.*)$/m.exec(head)?.[1]?.trim();
  if (line === undefined) return undefined;
  // Written over several lines (`>` or `|`): the first of them is enough to know it by.
  if (/^[>|][+-]?$/.test(line)) return /^description:.*\r?\n[ \t]+(.*)$/m.exec(head!)?.[1] ?? '';
  return line.replace(/^(["'])(.*)\1$/, '$2');
};

export async function skillsIn(files: readonly File[]): Promise<PickedSkill[]> {
  const all = files
    .map((file) => ({ file, path: file.webkitRelativePath || file.name }))
    .filter((f) => !f.path.split('/').some((p) => SKIP.has(p)));
  const roots = all
    .filter((f) => f.path.endsWith('/SKILL.md'))
    .map((f) => f.path.slice(0, -'/SKILL.md'.length))
    .sort();
  const own = roots.filter((r) => !roots.some((o) => o !== r && r.startsWith(`${o}/`)));
  return Promise.all(
    own.map(async (root) => {
      const under = all
        .filter((f) => f.path.startsWith(`${root}/`))
        .map((f) => ({ file: f.file, path: f.path.slice(root.length + 1) }));
      const text = await under.find((f) => f.path === 'SKILL.md')!.file.text();
      const description = described(text);
      const bytes = under.reduce((n, f) => n + f.file.size, 0);
      const problem =
        description === undefined
          ? 'Its SKILL.md has no name and description at the top'
          : bytes > MAX_PICKED_BYTES || under.length > MAX_FILES
            ? `It is too big to add from here (more than ${MAX_PICKED_BYTES / 1024} KB or ${MAX_FILES} files). Put it in a repository`
            : undefined;
      return {
        path: root,
        name: skillName(root.split('/').pop()!),
        description: description ?? '',
        files: under,
        scripts: under.some((f) => f.path.startsWith('scripts/')),
        ...(problem ? { problem } : {}),
      };
    }),
  );
}

/** A file's bytes, as they travel. */
export async function base64Of(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}
