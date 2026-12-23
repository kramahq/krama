import type { Artifact } from '@kramahq/contract';
import type { ArtifactCatalog, Clock, IdGenerator, PutArtifact } from '@kramahq/engine';

export interface CatalogedArtifactsOptions {
  /** Where metadata lives (the database's catalog). */
  catalog: ArtifactCatalog;
  ids: IdGenerator;
  clock: Clock;
}

/**
 * The half of an artifact store that is the same wherever the bytes are: the records in the catalogue, their versions and
 * their status. A store on disk and one in object storage both extend it and add only how bytes are written and read.
 */
export abstract class CatalogedArtifacts {
  constructor(private readonly records: CatalogedArtifactsOptions) {}

  /** Records bytes that are already stored, as the next version of `prev` when it supersedes one. */
  protected async recordArtifact(
    i: Omit<PutArtifact, 'bytes'>,
    sha: string,
    size: number,
    prev: Artifact | undefined,
  ): Promise<Artifact> {
    const { catalog, ids, clock } = this.records;
    const a: Artifact = {
      id: ids.next('art'),
      ...(i.runId ? { runId: i.runId as Artifact['runId'] } : {}),
      ...(i.phaseId ? { phaseId: i.phaseId } : {}),
      ...(i.stepId ? { stepId: i.stepId as Artifact['stepId'] } : {}),
      name: i.name,
      type: i.type,
      mediaType: i.mediaType,
      size,
      sha256: sha,
      version: (prev?.version ?? 0) + 1,
      ...(prev ? { supersedes: prev.id } : {}),
      status: 'draft',
      producer: i.producer,
      ...(i.summary ? { summary: i.summary } : {}),
      ...(i.derivedFrom ? { derivedFrom: i.derivedFrom as Artifact['derivedFrom'] } : {}),
      ...(i.meta ? { meta: i.meta } : {}),
      renditions: [],
      createdAt: clock.now().toISOString(),
      links: {},
    };
    if (prev) await catalog.put({ ...prev, status: 'superseded' });
    await catalog.put(a);
    return a;
  }

  get(id: string): Promise<Artifact | undefined> {
    return this.records.catalog.get(id);
  }

  /** Version chain from oldest to newest. */
  async versions(id: string): Promise<Artifact[]> {
    const { catalog } = this.records;
    let cur = await catalog.get(id);
    if (!cur) return [];
    while (cur.supersedes) {
      const prev = await catalog.get(cur.supersedes);
      if (!prev) break;
      cur = prev;
    }
    const chain: Artifact[] = [];
    for (let next: Artifact | undefined = cur; next; next = await catalog.findSuperseding(next.id))
      chain.push(next);
    return chain;
  }

  listByRun(
    runId: string,
    filter?: { phaseId?: string; type?: string; status?: Artifact['status'] },
  ): Promise<Artifact[]> {
    return this.records.catalog.listByRun(runId, filter);
  }

  async setStatus(id: string, status: Artifact['status']): Promise<Artifact> {
    const a = await this.records.catalog.get(id);
    if (!a) throw new Error(`Artifact ${id} not found`);
    const next = { ...a, status };
    await this.records.catalog.put(next);
    return next;
  }
}
