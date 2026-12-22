import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Finds the built web app to serve when no `--ui-dir` is given. First the copy the published package carries: the `ui`
 * folder beside the package.json nearest to `fromFile` (the compiled CLI), which `prepack` fills from `apps/ui/dist`.
 * Then, in a checkout, the first `apps/ui/dist` above `fromFile`. Either counts only once it holds an index.html.
 * Undefined when there is neither.
 */
export function findBuiltUi(fromFile: string, maxLevels = 8): string | undefined {
  return packagedUi(fromFile, maxLevels) ?? checkoutUi(fromFile, maxLevels);
}

/** The `ui` folder of the package `fromFile` belongs to, if it holds a built app. */
function packagedUi(fromFile: string, maxLevels: number): string | undefined {
  let dir = dirname(fromFile);
  for (let i = 0; i < maxLevels; i++) {
    if (existsSync(join(dir, 'package.json'))) {
      const candidate = join(dir, 'ui');
      return existsSync(join(candidate, 'index.html')) ? candidate : undefined;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** The first `apps/ui/dist` above `fromFile` that holds a built app, as in a checkout. */
function checkoutUi(fromFile: string, maxLevels: number): string | undefined {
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
