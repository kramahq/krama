// Gives the published packages the version of a test tag, for the job that publishes it (.github/workflows/release.yml).
//   node scripts/tag-version.mjs v0.2.0-beta.1
// Changes package.json files in the working folder only; nothing is committed. Internal dependencies are
// `workspace:*`, so each published package asks for the others at this same version.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The packages on npm, and the server, whose version the web app and `krama status` show. */
export const VERSIONED = [
  'apps/cli',
  'apps/server',
  'packages/contract',
  'packages/sdk',
  'runner/runner-cli',
];

/** `v0.2.0-beta.1` -> `0.2.0-beta.1`. Throws for anything that is not a test version. */
export function versionOf(tag) {
  const m = /^v(\d+\.\d+\.\d+)(-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/.exec(tag ?? '');
  if (!m) throw new Error(`"${tag}" is not a version tag. Use one like v0.2.0-beta.1`);
  if (!m[2])
    throw new Error(
      `${tag} is a full version. A tag publishes test versions only, like ${tag}-beta.1; run the release workflow for ${tag}`,
    );
  if (/(^|[-.])0\d+(\.|$)/.test(m[2]))
    throw new Error(`"${tag}" has a number that starts with 0, which npm refuses`);
  return m[1] + m[2];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const version = versionOf(process.argv[2]);
    for (const dir of VERSIONED) {
      const file = fileURLToPath(new URL(`../${dir}/package.json`, import.meta.url));
      const text = readFileSync(file, 'utf8');
      writeFileSync(file, text.replace(/("version": ")[^"]+(")/, `$1${version}$2`));
    }
    console.log(version);
  } catch (e) {
    console.error(`tag-version: ${e.message}`);
    process.exit(1);
  }
}
