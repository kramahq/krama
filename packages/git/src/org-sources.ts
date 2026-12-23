import type { OrgId } from '@kramahq/contract';
import { DomainError, requireOrgId } from '@kramahq/engine';
import { Sources, type SourceEvent, type SourcesOptions } from './sources.js';

export interface OrgSourcesOptions {
  /** The directory of one organisation's mirrors, work trees and lock file. Two organisations must never share one. */
  rootFor: (orgId: OrgId) => string;
  /** Directories of one organisation whose repositories are its own (see `SourcesOptions.local`). */
  localFor?: (orgId: OrgId) => readonly string[];
  /** The clones one organisation keeps of remotes it writes to itself (see `SourcesOptions.origin`). */
  originFor?: (orgId: OrgId) => (url: string) => string | undefined;
  /** What holds one organisation's clones still while they are read (see `SourcesOptions.hold`). */
  holdFor?: (orgId: OrgId) => SourcesOptions['hold'];
  /** Where one organisation's pins are kept instead of a file (see `SourcesOptions.lock`). */
  lockFor?: (orgId: OrgId) => SourcesOptions['lock'];
  /** What is the same for every organisation (the git runner, the allow-list, signing). `root` and `onEvent` are set per organisation. */
  common?: Omit<SourcesOptions, 'root' | 'onEvent' | 'local' | 'origin' | 'hold' | 'lock'>;
  /** Told what one organisation's sources did, with the organisation. */
  onEvent?: (orgId: OrgId, e: SourceEvent) => void;
  /** Refuses an organisation the server does not hold (`org_unavailable`), so no mirror is made for it. */
  known?: (orgId: OrgId) => boolean;
}

/**
 * Other people's repositories, per organisation (ADR-0015, ADR-0036): each organisation has mirrors, work trees and a lock
 * file of its own, so a repository one organisation can read is never fetched into, or served from, another's. A mirror is
 * never shared, not even between two organisations that install from the same remote: that remote may be private to one of
 * them, and what its credentials let one organisation fetch is not for another to read.
 */
export class OrgSources {
  private readonly opened = new Map<OrgId, Promise<Sources>>();
  constructor(private readonly o: OrgSourcesOptions) {}

  /** The sources of one organisation, opened (and their directories made) the first time. */
  forOrg(asked: OrgId): Promise<Sources> {
    const orgId = requireOrgId(asked);
    let sources = this.opened.get(orgId);
    if (!sources) {
      if (this.o.known && !this.o.known(orgId))
        return Promise.reject(
          new DomainError('org_unavailable', `This server does not know organisation ${orgId}`, {
            orgId,
          }),
        );
      const { onEvent } = this.o;
      const hold = this.o.holdFor?.(orgId);
      const lock = this.o.lockFor?.(orgId);
      sources = Sources.open({
        ...this.o.common,
        root: this.o.rootFor(orgId),
        ...(this.o.localFor ? { local: this.o.localFor(orgId) } : {}),
        ...(this.o.originFor ? { origin: this.o.originFor(orgId) } : {}),
        ...(hold ? { hold } : {}),
        ...(lock ? { lock } : {}),
        ...(onEvent ? { onEvent: (e: SourceEvent) => onEvent(orgId, e) } : {}),
      });
      sources.catch(() => this.opened.delete(orgId));
      this.opened.set(orgId, sources);
    }
    return sources;
  }
}
