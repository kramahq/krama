export * from './git.js';
export * from './repo.js';
export { scanText, looksBinary, type SecretFinding } from './secrets.js';
export const PACKAGE_NAME = '@kramahq/git';
export {
  Sources,
  normalizeRemote,
  remoteAllowed,
  type LockEntry,
  type LockFile,
  type MovedTag,
  type RefKind,
  type SourceEvent,
  type SourceRef,
  type SourcesOptions,
} from './sources.js';
export { OrgSources, type OrgSourcesOptions } from './org-sources.js';
