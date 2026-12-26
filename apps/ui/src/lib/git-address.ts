/** The parts of a repository a person can point at with one address. */
export interface FolderAddress {
  url: string;
  ref: string;
  path: string;
}

/**
 * The address of a folder as GitHub (`/owner/repo/tree/main/folder`) and GitLab (`/group/repo/-/tree/main/folder`) show
 * it in the browser, split into the repository, the branch and the folder. Undefined for anything else, a plain
 * repository address included. A branch with a slash in its name cannot be told from a folder, so the first part after
 * `tree` is taken as the branch.
 */
export function folderAddress(text: string): FolderAddress | undefined {
  let at: URL;
  try {
    at = new URL(text.trim());
  } catch {
    return undefined;
  }
  if (at.protocol !== 'https:' && at.protocol !== 'http:') return undefined;
  const m =
    /^\/(.+?)\/-\/tree\/([^/]+)(?:\/(.*))?$/.exec(at.pathname) ??
    /^\/([^/]+\/[^/]+)\/tree\/([^/]+)(?:\/(.*))?$/.exec(at.pathname);
  if (!m) return undefined;
  try {
    return {
      url: `${at.origin}/${m[1]!.replace(/\.git$/, '')}.git`,
      ref: decodeURIComponent(m[2]!),
      path: decodeURIComponent(m[3] ?? '').replace(/\/+$/, ''),
    };
  } catch {
    return undefined;
  }
}

/** `https://github.com/owner/repo.git` as a person says it: "owner/repo". Other addresses keep their host. */
export function repositoryName(url: string): string {
  try {
    const at = new URL(url);
    const path = at.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
    if (!path) return url;
    return at.host === 'github.com' ? path : `${at.host}/${path}`;
  } catch {
    return url;
  }
}

/** Where a repository opens in a browser; undefined for an address a browser cannot open (ssh, a folder). */
export function repositoryLink(url: string): string | undefined {
  try {
    const at = new URL(url);
    if ((at.protocol !== 'https:' && at.protocol !== 'http:') || at.username) return undefined;
    return `${at.origin}${at.pathname.replace(/\.git$/, '')}`;
  } catch {
    return undefined;
  }
}
