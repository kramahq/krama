// Gives the published packages the version of a tag, for the job that publishes it (.github/workflows/release.yml).
//   node scripts/tag-version.mjs v0.3.0          -> npm's "latest" tag
//   node scripts/tag-version.mjs v0.3.0-beta.1   -> npm's "next" tag
// Changes package.json files in the working folder only; nothing is committed. Internal dependencies are
// `workspace:*`, so each published package asks for the others at this same version.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The packages on npm. */
const PUBLISHED = ['apps/cli', 'packages/contract', 'packages/sdk', 'runner/runner-cli'];
/** The server is not published by itself, but the web app and `krama status` show its version. */
const VERSIONED = [...PUBLISHED, 'apps/server'];

/** `v0.3.0` -> latest, `v0.3.0-beta.1` -> next. Throws for anything that is not a version. */
export function parseTag(tag) {
  const m = /^v((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})(-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/.exec(
    tag ?? '',
  );
  if (!m || /[-.]0\d+(\.|$)/.test(m[2] ?? ''))
    throw new Error(`"${tag}" is not a version. Use a tag like v0.3.0 or v0.3.0-beta.1`);
  return { version: m[1] + (m[2] ?? ''), channel: m[2] ? 'next' : 'latest' };
}

/** npm never takes a version twice, and a package that kept old code under this version would break the others. */
async function taken(name, version) {
  const res = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2f')}/${version}`);
  if (res.status !== 200 && res.status !== 404)
    throw new Error(`npm answered ${res.status} when asked for ${name}@${version}`);
  return res.status === 200;
}

async function main() {
  const { version, channel } = parseTag(process.argv[2]);
  const fileOf = (dir) => fileURLToPath(new URL(`../${dir}/package.json`, import.meta.url));
  // A second attempt of the same run may find the packages the first attempt published.
  if (!(Number(process.env.GITHUB_RUN_ATTEMPT) > 1)) {
    const names = PUBLISHED.map((dir) => JSON.parse(readFileSync(fileOf(dir), 'utf8')).name);
    const found = await Promise.all(names.map((n) => taken(n, version)));
    const old = names.filter((_, i) => found[i]);
    if (old.length)
      throw new Error(`${old.join(', ')} ${version} is on npm already. Use a higher version`);
  }
  for (const dir of VERSIONED) {
    const text = readFileSync(fileOf(dir), 'utf8');
    writeFileSync(fileOf(dir), text.replace(/("version": ")[^"]+(")/, `$1${version}$2`));
  }
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\nchannel=${channel}\n`);
  console.log(`${version} (${channel})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}tag-version: ${e.message}`);
    process.exitCode = 1;
  });
