/**
 * Which `replay: never` requests have been opened (on the opener) or received (on the receiver). PROTOCOL.md section 5:
 * such a request is opened at most once, in any session; the receiver aborts a second one with `duplicate_request`.
 *
 * The link keeps one guard per side for its whole life, across sessions. The default remembers ids in memory for as
 * long as the link object lives. An owner whose ids must outlive that (the runner for the life of an agent instance,
 * the control plane for the life of a run) passes its own.
 */
export interface ReplayGuard {
  /** Records the id. `false` when it was already recorded: the request must not be opened (or served) again. */
  claim(requestId: string): boolean;
  /** Forgets the id: the request certainly did not reach the agent or endpoint, so it may be opened again. */
  release(requestId: string): void;
}

export function memoryReplayGuard(): ReplayGuard & { readonly size: number } {
  const ids = new Set<string>();
  return {
    claim: (id) => (ids.has(id) ? false : (ids.add(id), true)),
    release: (id) => void ids.delete(id),
    get size() {
      return ids.size;
    },
  };
}
