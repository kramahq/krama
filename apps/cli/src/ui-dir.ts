import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Finds the built web app of a checkout: walks up from `fromFile` (the compiled CLI) and returns the first
 * `apps/ui/dist` that holds an index.html. Undefined when there is none, as in an installed package.
 */
export function findBuiltUi(fromFile: string, maxLevels = 8): string | undefined {
  let dir = dirname(fromFile);
  for (let i = 0; i < maxLevels; i++) {
    const candidate = join(dir, 'apps', 'ui', 'dist');
    if (existsSync(join(candidate, 'index.html'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}
