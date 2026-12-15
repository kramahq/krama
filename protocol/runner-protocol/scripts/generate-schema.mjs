// Writes (or, with --check, verifies) the committed JSON Schema in schema/v<N>/ from the built zod schemas.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { schemaDirectory } from '../dist/index.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'schema');
const { dir, files } = schemaDirectory();
const target = join(root, dir);
const check = process.argv.includes('--check');

const problems = [];
const onDisk = existsSync(target) ? readdirSync(target) : [];
for (const [name, text] of files) {
  const path = join(target, name);
  if (check) {
    if (!existsSync(path)) problems.push(`missing: schema/${dir}/${name}`);
    else if (readFileSync(path, 'utf8').replace(/\r\n/g, '\n') !== text)
      problems.push(`stale: schema/${dir}/${name}`);
  } else {
    mkdirSync(target, { recursive: true });
    writeFileSync(path, text);
  }
}
for (const name of onDisk) {
  if (files.has(name)) continue;
  if (check) problems.push(`unexpected: schema/${dir}/${name}`);
  else rmSync(join(target, name));
}

if (problems.length > 0) {
  process.stderr.write(`The committed JSON Schema is out of date:\n  ${problems.join('\n  ')}\n`);
  process.stderr.write(
    'Run `pnpm --filter @kramahq/runner-protocol generate` and commit the result.\n',
  );
  process.exit(1);
}
process.stdout.write(`${check ? `schema/${dir} is up to date` : `wrote schema/${dir}`}\n`);
