import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ApiError } from '@kramahq/sdk';
import type {
  CreateStudioPack,
  FindStudioSkills,
  FoundStudioSkills,
  PublishStudioPack,
  StudioChange,
  StudioChangeResult,
  StudioCheckResult,
  StudioDiff,
  StudioDocument,
  StudioHistory,
  StudioOptions,
  StudioPack,
  StudioPublishPreview,
  StudioPublishResult,
  StudioTrial,
  TryStudioPack,
} from '@kramahq/contract';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useToast } from '@/components/ui/toast';
import { localId } from '@/lib/studio';
import { currentOrg } from './auth';
import { api } from './client';

/*
 * Everything the Studio reads and writes, in one module: the query keys, a hook per operation, and the change queue that
 * carries every edit of a draft to the server (UI-SPEC section 8).
 */

// ---- keys ----------------------------------------------------------------------------------------------------------

/** One place for the Studio's query keys. Everything sits under `studio`, so one invalidation can reach all of it. */
export const studioKeys = {
  all: ['studio'] as const,
  options: ['studio', 'options'] as const,
  packs: ['studio', 'packs'] as const,
  pack: (name: string) => ['studio', 'pack', name] as const,
  /** The draft is `document(name)`; a version or a save adds `at`. */
  document: (name: string, at?: string) =>
    (at === undefined
      ? ['studio', 'document', name]
      : ['studio', 'document', name, at]) as readonly unknown[],
  /** All the diffs of a pack (for invalidation); with `from` and `to`, one of them. */
  diff: (name: string, from?: string, to?: string) =>
    (from === undefined && to === undefined
      ? ['studio', 'diff', name]
      : ['studio', 'diff', name, from ?? 'published', to ?? 'draft']) as readonly unknown[],
  history: (name: string) => ['studio', 'history', name] as const,
  publish: (name: string) => ['studio', 'publish', name] as const,
  trials: (name: string) => ['studio', 'trials', name] as const,
  catalog: (packId: string) => ['studio', 'catalog', packId] as const,
  /** The result of the last "Will it run here" check, kept for the session. */
  check: (name: string) => ['studio', 'check', name] as const,
  /** A file beside the pack file, in the draft. */
  file: (name: string, path: string) => ['studio', 'file', name, path] as const,
};

// ---- reading -------------------------------------------------------------------------------------------------------

export const useStudioOptions = () =>
  useQuery({
    queryKey: studioKeys.options,
    queryFn: () => api.api.getStudioOptions({}) as Promise<StudioOptions>,
    staleTime: 60_000,
  });

export const useStudioPacks = () =>
  useQuery({
    queryKey: studioKeys.packs,
    queryFn: async () => (await api.api.listStudioPacks({})).items as StudioPack[],
  });

export const useStudioPack = (name: string) =>
  useQuery({
    queryKey: studioKeys.pack(name),
    queryFn: () => api.api.getStudioPack({ params: { name } }) as Promise<StudioPack>,
  });

/** The draft (no `at`), or a published version or a save. */
export const useStudioDocument = (name: string, at?: string) =>
  useQuery({
    queryKey: studioKeys.document(name, at),
    queryFn: () =>
      api.api.getStudioDocument({
        params: { name },
        ...(at ? { query: { at } } : {}),
      }) as Promise<StudioDocument>,
  });

/** What differs between two states; by default what is published against the draft. */
export const useStudioDiff = (name: string, from?: string, to?: string) =>
  useQuery({
    queryKey: studioKeys.diff(name, from, to),
    queryFn: () =>
      api.api.getStudioDiff({
        params: { name },
        query: { ...(from ? { from } : {}), ...(to ? { to } : {}) },
      }) as Promise<StudioDiff>,
  });

export const useStudioHistory = (name: string) =>
  useQuery({
    queryKey: studioKeys.history(name),
    queryFn: () => api.api.getStudioHistory({ params: { name } }) as Promise<StudioHistory>,
  });

/** What publishing would do. `enabled` lets the publish page wait until the change queue is empty. */
export const useStudioPublishPreview = (name: string, enabled = true) =>
  useQuery({
    queryKey: studioKeys.publish(name),
    queryFn: () =>
      api.api.previewStudioPublish({ params: { name } }) as Promise<StudioPublishPreview>,
    enabled,
  });

export const useStudioTrials = (name: string) =>
  useQuery({
    queryKey: studioKeys.trials(name),
    queryFn: async () =>
      (await api.api.listStudioTrials({ params: { name } })).items as StudioTrial[],
  });

/** Any pack in the catalogue, read the way the Studio reads its own. */
export const useCatalogPackDocument = (packId: string) =>
  useQuery({
    queryKey: studioKeys.catalog(packId),
    queryFn: () =>
      api.api.getCatalogPackDocument({ params: { id: packId } }) as Promise<StudioDocument>,
    staleTime: 60_000,
  });

/** What a file beside the pack file holds, in the draft. `content` is absent for a binary file. */
export interface StudioFileContent {
  path: string;
  size: number;
  content?: string;
  binary?: boolean;
  truncated?: boolean;
}

export const useStudioFile = (name: string, path: string | undefined) =>
  useQuery({
    queryKey: studioKeys.file(name, path ?? ''),
    queryFn: () =>
      api.api.getStudioFile({
        params: { name },
        query: { path: path ?? '' },
      }) as unknown as Promise<StudioFileContent>,
    enabled: path !== undefined,
  });

/** The skills in a repository, to copy one into a pack. */
export const useFindSkills = () =>
  useMutation({
    mutationFn: (body: FindStudioSkills) =>
      api.api.findStudioSkills({ body }) as Promise<FoundStudioSkills>,
  });

/** The result of the last check of this pack in this session, if there was one. */
export const useStudioCheckResult = (name: string) =>
  useQuery<StudioCheckResult | null>({
    queryKey: studioKeys.check(name),
    queryFn: () => null,
    enabled: false,
    staleTime: Infinity,
    gcTime: Infinity,
  });

// ---- doing ---------------------------------------------------------------------------------------------------------

/** After anything that changes a pack as a whole: its state, its list row, what it would publish, its history. */
export function refreshStudioPack(qc: QueryClient, name: string): Promise<unknown> {
  return Promise.all([
    qc.invalidateQueries({ queryKey: studioKeys.pack(name) }),
    qc.invalidateQueries({ queryKey: studioKeys.packs }),
    qc.invalidateQueries({ queryKey: ['studio', 'document', name] }),
    qc.invalidateQueries({ queryKey: studioKeys.diff(name) }),
    qc.invalidateQueries({ queryKey: studioKeys.history(name) }),
    qc.invalidateQueries({ queryKey: studioKeys.publish(name) }),
    qc.invalidateQueries({ queryKey: studioKeys.options }),
  ]);
}

export function useCreateStudioPack() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateStudioPack) =>
      api.api.createStudioPack({ body }) as Promise<StudioPack>,
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: studioKeys.packs }),
        qc.invalidateQueries({ queryKey: studioKeys.options }),
      ]);
    },
  });
}

export function useDeleteStudioPack() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.api.deleteStudioPack({ params: { name } }),
    onSuccess: async (_r, name) => {
      forgetStudioQueue(name);
      qc.removeQueries({ queryKey: studioKeys.pack(name) });
      await Promise.all([
        qc.invalidateQueries({ queryKey: studioKeys.packs }),
        qc.invalidateQueries({ queryKey: studioKeys.options }),
      ]);
    },
  });
}

export function useDiscardStudioDraft(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.api.discardStudioDraft({ params: { name } }) as Promise<StudioPack>,
    onSuccess: (pack) => {
      qc.setQueryData(studioKeys.pack(name), pack);
      return refreshStudioPack(qc, name);
    },
  });
}

/** Go back to an earlier save of the draft (as a new save). */
export function useUndoStudioChanges(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (to: string) =>
      api.api.undoStudioChanges({ params: { name }, body: { to } }) as Promise<StudioChangeResult>,
    onSuccess: (r) => {
      qc.setQueryData(studioKeys.document(name), r.document);
      return refreshStudioPack(qc, name);
    },
  });
}

export function usePublishStudioPack(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: PublishStudioPack) =>
      api.api.publishStudioPack({ params: { name }, body }) as Promise<StudioPublishResult>,
    onSuccess: (r) => {
      qc.setQueryData(studioKeys.pack(name), r.pack);
      return refreshStudioPack(qc, name);
    },
  });
}

/** Put a published version into use, with the permissions the person allows. */
export function useUseStudioVersion(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { version: number; consent?: { granted: string[] } }) =>
      api.api.useStudioVersion({ params: { name }, body }) as Promise<StudioPublishResult>,
    onSuccess: (r) => {
      qc.setQueryData(studioKeys.pack(name), r.pack);
      return refreshStudioPack(qc, name);
    },
  });
}

export function useRollbackStudioPack(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { to: number; note?: string }) =>
      api.api.rollbackStudioPack({ params: { name }, body }) as Promise<StudioPublishResult>,
    onSuccess: (r) => {
      qc.setQueryData(studioKeys.pack(name), r.pack);
      return refreshStudioPack(qc, name);
    },
  });
}

export type StudioTryResult = Awaited<ReturnType<typeof api.api.tryStudioPack>>;

export function useTryStudioPack(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: TryStudioPack) =>
      api.api.tryStudioPack({ params: { name }, body: body as never }),
    onSuccess: () => qc.invalidateQueries({ queryKey: studioKeys.trials(name) }),
  });
}

export function useSetStudioRemote(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (url: string) =>
      api.api.setStudioRemote({ params: { name }, body: { url } }) as Promise<StudioPack>,
    onSuccess: (pack) => qc.setQueryData(studioKeys.pack(name), pack),
  });
}

export type StudioPushResult = Awaited<ReturnType<typeof api.api.pushStudioPack>>;

export function usePushStudioPack(name: string) {
  return useMutation({
    mutationFn: () => api.api.pushStudioPack({ params: { name } }),
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * "Will it run here": starts the check, asks after it every second until it is done, and keeps the result in the cache
 * for the session (`useStudioCheckResult`).
 */
export function useCheckStudioPack(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (opts: { start?: boolean } = {}): Promise<StudioCheckResult> => {
      let op = await api.api.checkStudioPack({
        params: { name },
        body: opts.start ? { start: true } : {},
      });
      while (op.status === 'queued' || op.status === 'running') {
        await sleep(1000);
        op = (await api.api.getOperation({ params: { id: op.id } })) as typeof op;
      }
      if (op.status !== 'succeeded')
        throw new ApiError(
          op.error?.detail ?? op.error?.title ?? op.message ?? 'The check did not finish',
          op.error?.status ?? 500,
          op.error as never,
        );
      return op.result as unknown as StudioCheckResult;
    },
    onSuccess: (r) => qc.setQueryData(studioKeys.check(name), r),
  });
}

/** Downloads the pack as `<name>.zip` (the draft, or `at`). */
export async function downloadStudioPack(name: string, at?: string): Promise<void> {
  const res = (await api.api.exportStudioPack({
    params: { name },
    ...(at ? { query: { at } } : {}),
  })) as unknown as Response;
  saveBlob(await res.blob(), `${name}.zip`);
}

/** Hands a blob to the browser as a download. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---- the change queue ----------------------------------------------------------------------------------------------

/** Where the queue's changes are. See `SaveState`. */
export type ChangeQueueState = 'saved' | 'saving' | 'offline' | 'refused';

export interface ChangeQueueSnapshot {
  state: ChangeQueueState;
  /** Entries not saved yet, the one on its way included. */
  pending: number;
  /** When the last entry was saved, in this page (ms since the epoch). */
  lastSavedAt: number | undefined;
  /** The server's words for the last refused change, until the next save. */
  error: string | undefined;
  /** The keys of the entries not saved yet: a field with one of these shows the person's text, not the server's. */
  keys: readonly string[];
  /** The queue was found in storage when the page opened, and is still being sent. */
  restored: boolean;
  /** What a person wrote and the server refused, by key: kept to correct or send again, until it is saved or let go. */
  refusedDrafts: ReadonlyMap<string, RefusedDraft>;
}

export interface RefusedDraft {
  /** What was written, in the shape its field uses (a text, a list of steps). */
  draft: unknown;
  /** The server's words. */
  error: string;
}

interface Entry {
  id: string;
  key?: string;
  changes: StudioChange[];
  draft?: unknown;
}

interface Waiter {
  resolve: (r: StudioChangeResult) => void;
  reject: (e: unknown) => void;
  /** Whether the caller is waiting for the answer (called `then`, `catch` or `await`). */
  observed: () => boolean;
}

export interface ChangeQueueHandlers {
  saved: (result: StudioChangeResult) => void;
  /** A change was refused. `observed`: the caller awaited its promise and shows the error itself. */
  refused: (error: unknown, observed: boolean) => void;
}

export interface SendOptions {
  /** Replaces a queued entry with the same key that has not been sent yet: one text field, one entry. */
  key?: string;
  /** What the person wrote (with `key`): kept in `refusedDrafts` when the server refuses it, so it is never lost. */
  draft?: unknown;
}

/** The waits between attempts while the server cannot be reached: 1s, 2s, 5s, then every 10s. */
export const RETRY_DELAYS = [1000, 2000, 5000, 10_000] as const;

/** No answer, a server error or "too many requests": the change is fine, the network or the server is not. */
export function isRetryable(e: unknown): boolean {
  if (e instanceof ApiError) return e.status === 0 || e.status === 429 || e.status >= 500;
  return true;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const defaultStore = (): Store | undefined => {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

/**
 * The changes of one pack's draft on their way to the server: in order, one request at a time, kept in storage so a
 * closed tab or a phone that switched apps loses nothing. One queue per pack per organisation (see `studioQueue`).
 */
export class ChangeQueue {
  private entries: Entry[] = [];
  private waiters = new Map<string, Waiter[]>();
  private inFlight: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private refusedWith: string | undefined;
  private refusedDrafts: ReadonlyMap<string, RefusedDraft> = new Map();
  private lastSavedAt: number | undefined;
  private restored = false;
  private listeners = new Set<() => void>();
  private idle: (() => void)[] = [];
  private debounces = new Set<() => void>();
  private handlers: ChangeQueueHandlers[] = [];
  private snap: ChangeQueueSnapshot;

  constructor(
    readonly storageKey: string,
    private readonly post: (changes: StudioChange[]) => Promise<StudioChangeResult>,
    private readonly store: Store | undefined = defaultStore(),
    private readonly delays: readonly number[] = RETRY_DELAYS,
  ) {
    try {
      const raw = store?.getItem(storageKey);
      const saved = raw ? (JSON.parse(raw) as unknown) : undefined;
      if (Array.isArray(saved))
        this.entries = saved.filter(
          (e): e is Entry => !!e && typeof e === 'object' && Array.isArray((e as Entry).changes),
        );
    } catch {
      this.entries = [];
    }
    this.restored = this.entries.length > 0;
    this.snap = this.makeSnapshot();
  }

  // -- what a screen uses --

  /**
   * Puts changes on the queue (sent together, as one save) and answers with the server's result. With `key`, an entry
   * with the same key that has not been sent yet is taken off the queue first: its callers get this entry's answer.
   */
  send = (
    changes: StudioChange | StudioChange[],
    opts: SendOptions = {},
  ): Promise<StudioChangeResult> => {
    const list = Array.isArray(changes) ? changes : [changes];
    const entry: Entry = {
      id: localId(),
      changes: list,
      ...(opts.key ? { key: opts.key } : {}),
      ...(opts.draft !== undefined ? { draft: opts.draft } : {}),
    };
    const carried: Waiter[] = [];
    if (opts.key) {
      this.setRefused(opts.key, undefined);
      const old = this.entries.find((e) => e.key === opts.key && e.id !== this.inFlight);
      if (old) {
        this.entries = this.entries.filter((e) => e !== old);
        carried.push(...(this.waiters.get(old.id) ?? []));
        this.waiters.delete(old.id);
      }
    }
    this.entries.push(entry);
    let observed = false;
    let resolve!: (r: StudioChangeResult) => void;
    let reject!: (e: unknown) => void;
    const p = new Promise<StudioChangeResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Nobody has to listen: a refusal is reported by the queue (a toast, the save state) when the caller does not.
    p.catch(() => undefined);
    // A thenable of our own, not the promise itself: `await` on a real promise never calls its `then`, so a caller that
    // awaits would not be seen to be listening, and a refusal would be reported twice.
    const watched = {
      then: (...args: Parameters<typeof p.then>) => {
        observed = true;
        return p.then(...args);
      },
      catch: (...args: Parameters<typeof p.catch>) => {
        observed = true;
        return p.catch(...args);
      },
      finally: (...args: Parameters<typeof p.finally>) => p.finally(...args),
      [Symbol.toStringTag]: 'Promise',
    } as Promise<StudioChangeResult>;
    this.waiters.set(entry.id, [...carried, { resolve, reject, observed: () => observed }]);
    this.persist();
    this.emit();
    this.pump();
    return watched;
  };

  /** Lets go of what was refused for `key`: its field shows what is saved again. */
  forgetRefused = (key: string): void => {
    if (!this.refusedDrafts.has(key)) return;
    this.setRefused(key, undefined);
    this.emit();
  };

  /** Sends what the text fields hold now, then waits until nothing is left to send. */
  flush = (): Promise<void> => {
    this.flushDebounces();
    if (this.entries.length === 0 && !this.inFlight) return Promise.resolve();
    this.retryNow();
    return new Promise((r) => this.idle.push(r));
  };

  /** Try at once, without waiting for the next attempt (the network came back, the page became visible). */
  retryNow = (): void => {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pump();
  };

  /** A text field's pending debounce, to be run when the page is hidden or left. Returns how to take it off. */
  registerDebounce = (flush: () => void): (() => void) => {
    this.debounces.add(flush);
    return () => {
      this.debounces.delete(flush);
    };
  };

  flushDebounces = (): void => {
    for (const f of [...this.debounces]) f();
  };

  /** Who hears about saves and refusals: the last one attached. Attaching starts sending what storage held. */
  attach = (h: ChangeQueueHandlers): (() => void) => {
    this.handlers.push(h);
    this.pump();
    return () => {
      this.handlers = this.handlers.filter((x) => x !== h);
    };
  };

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  };

  getSnapshot = (): ChangeQueueSnapshot => this.snap;

  /** Stops everything (the pack was deleted). What was queued is dropped. */
  dispose(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.entries = [];
    this.refusedDrafts = new Map();
    this.persist();
  }

  // -- how it works --

  private setRefused(key: string, refused: RefusedDraft | undefined): void {
    if (!refused && !this.refusedDrafts.has(key)) return;
    const next = new Map(this.refusedDrafts);
    if (refused) next.set(key, refused);
    else next.delete(key);
    this.refusedDrafts = next;
  }

  private get handler(): ChangeQueueHandlers | undefined {
    return this.handlers[this.handlers.length - 1];
  }

  private pump(): void {
    if (this.inFlight || this.timer !== undefined || this.handlers.length === 0) return;
    const entry = this.entries[0];
    if (!entry) return;
    this.inFlight = entry.id;
    this.emit();
    this.post(entry.changes).then(
      (result) => {
        this.inFlight = undefined;
        this.drop(entry);
        this.attempt = 0;
        this.refusedWith = undefined;
        this.lastSavedAt = Date.now();
        if (this.entries.length === 0) this.restored = false;
        this.handler?.saved(result);
        for (const w of this.waiters.get(entry.id) ?? []) w.resolve(result);
        this.waiters.delete(entry.id);
        this.settle();
      },
      (error: unknown) => {
        this.inFlight = undefined;
        if (isRetryable(error)) {
          const wait = this.delays[Math.min(this.attempt, this.delays.length - 1)] ?? 10_000;
          this.attempt++;
          this.timer = setTimeout(() => {
            this.timer = undefined;
            this.pump();
          }, wait);
          this.emit();
          return;
        }
        // The change itself is wrong: sending it again would be refused again.
        this.drop(entry);
        this.refusedWith = error instanceof Error ? error.message : String(error);
        // Something newer from the same field is waiting already: that is the one that counts.
        if (
          entry.key &&
          entry.draft !== undefined &&
          !this.entries.some((e) => e.key === entry.key)
        )
          this.setRefused(entry.key, { draft: entry.draft, error: this.refusedWith });
        if (this.entries.length === 0) this.restored = false;
        const waiters = this.waiters.get(entry.id) ?? [];
        this.waiters.delete(entry.id);
        this.handler?.refused(
          error,
          waiters.some((w) => w.observed()),
        );
        for (const w of waiters) w.reject(error);
        this.settle();
      },
    );
  }

  private drop(entry: Entry): void {
    this.entries = this.entries.filter((e) => e.id !== entry.id);
    this.persist();
  }

  private settle(): void {
    this.emit();
    this.pump();
    if (this.entries.length === 0 && !this.inFlight) {
      const idle = this.idle;
      this.idle = [];
      idle.forEach((r) => r());
    }
  }

  private persist(): void {
    try {
      if (this.entries.length === 0) this.store?.removeItem(this.storageKey);
      else this.store?.setItem(this.storageKey, JSON.stringify(this.entries));
    } catch {
      // Storage is full or refused: the queue still works for as long as the page is open.
    }
  }

  private makeSnapshot(): ChangeQueueSnapshot {
    const pending = this.entries.length;
    return {
      state: this.inFlight
        ? 'saving'
        : this.timer !== undefined
          ? 'offline'
          : pending > 0
            ? 'saving'
            : this.refusedWith !== undefined
              ? 'refused'
              : 'saved',
      pending,
      lastSavedAt: this.lastSavedAt,
      error: this.refusedWith,
      keys: this.entries.flatMap((e) => (e.key ? [e.key] : [])),
      restored: this.restored,
      refusedDrafts: this.refusedDrafts,
    };
  }

  private emit(): void {
    this.snap = this.makeSnapshot();
    this.listeners.forEach((l) => l());
  }
}

const queues = new Map<string, ChangeQueue>();

/** Where a pack's queue is kept: `krama.studio.queue.<org>.<name>`. */
export const studioQueueKey = (name: string): string =>
  `krama.studio.queue.${currentOrg() ?? 'local'}.${name}`;

/** The one queue of a pack (in the current organisation), made on first use. */
export function studioQueue(name: string): ChangeQueue {
  const key = studioQueueKey(name);
  let q = queues.get(key);
  if (!q) {
    q = new ChangeQueue(
      key,
      (changes) =>
        api.api.changeStudioPack({
          params: { name },
          body: { changes: changes as never },
        }) as Promise<StudioChangeResult>,
    );
    queues.set(key, q);
  }
  return q;
}

/** Drops a pack's queue and what it held (the pack is gone). */
export function forgetStudioQueue(name: string): void {
  const key = studioQueueKey(name);
  queues.get(key)?.dispose();
  queues.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    // nothing stored
  }
}

export interface StudioChanges extends ChangeQueueSnapshot {
  /** Puts changes on the queue; the promise answers with the server's result or rejects with its `ApiError`. */
  send: (changes: StudioChange | StudioChange[], opts?: SendOptions) => Promise<StudioChangeResult>;
  /** Resolves when everything queued (and every pending text field) has been sent. */
  flush: () => Promise<void>;
  /** Whether an entry with this key is queued or on its way. */
  holds: (key: string) => boolean;
  /** For `useQueuedText`: a text field's pending debounce, run on `pagehide` and when the page is hidden. */
  registerDebounce: (flush: () => void) => () => void;
  /** Lets go of what was refused for a key (see `refusedDrafts`). */
  forgetRefused: (key: string) => void;
}

/**
 * The change queue of one pack, for a screen. Mount it in every page that edits or reads the draft (workspace, agent,
 * file, publish, try): whichever opens first sends what an earlier page left in storage.
 */
export function useStudioChanges(name: string): StudioChanges {
  const qc = useQueryClient();
  const toast = useToast();
  const queue = useMemo(() => studioQueue(name), [name]);
  const snap = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);

  useEffect(
    () =>
      queue.attach({
        saved: (r) => {
          qc.setQueryData(studioKeys.document(name), r.document);
          void qc.invalidateQueries({ queryKey: studioKeys.pack(name) });
          void qc.invalidateQueries({ queryKey: studioKeys.diff(name) });
          void qc.invalidateQueries({ queryKey: studioKeys.history(name) });
          void qc.invalidateQueries({ queryKey: studioKeys.publish(name) });
          void qc.invalidateQueries({ queryKey: studioKeys.packs });
        },
        refused: (e, observed) => {
          void qc.invalidateQueries({ queryKey: studioKeys.document(name), exact: true });
          if (!observed)
            toast.error(
              'A change was refused',
              e instanceof Error ? e.message : 'The server did not accept it.',
            );
        },
      }),
    [queue, qc, toast, name],
  );

  // The network came back or the page was looked at again: try now. The page is hidden or left: send the text now.
  useEffect(() => {
    const online = () => queue.retryNow();
    const visible = () => {
      if (document.visibilityState === 'hidden') queue.flushDebounces();
      else queue.retryNow();
    };
    const hide = () => queue.flushDebounces();
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('pagehide', hide);
    return () => {
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('pagehide', hide);
    };
  }, [queue]);

  return useMemo(
    () => ({
      ...snap,
      send: queue.send,
      flush: queue.flush,
      holds: (key: string) => snap.keys.includes(key),
      registerDebounce: queue.registerDebounce,
      forgetRefused: queue.forgetRefused,
    }),
    [queue, snap],
  );
}

/**
 * A text field saved through the queue: it keeps the person's text while it types, sends it after `delay` (800ms for a
 * short field, 1200ms for instructions) and at once on blur, and follows the document again once nothing for it is
 * queued and the field is not being edited. A text the server refused stays in the field, with why (`refused`).
 *
 * ```tsx
 * const role = useQueuedText({ changes, key: `role:${id}`, value: agent.role,
 *   change: (role) => ({ op: 'describeAgent', id, role }) });
 * <input value={role.value} onChange={(e) => role.set(e.target.value)} onBlur={role.commit} onFocus={role.focus} />
 * ```
 */
export function useQueuedText({
  changes,
  key,
  value,
  change,
  delay = 800,
}: {
  changes: StudioChanges;
  key: string;
  /** What the document holds. */
  value: string;
  /** The change that saves `text`; undefined to send nothing (an empty required field). */
  change: (text: string) => StudioChange | StudioChange[] | undefined;
  delay?: number;
}): {
  value: string;
  set: (text: string) => void;
  commit: () => void;
  focus: () => void;
  /** The server did not take this text: its words, and what to do with the text. */
  refused: { error: string; retry: () => void; forget: () => void } | undefined;
} {
  const [local, setLocal] = useState<string | undefined>(undefined);
  const latest = useRef<{ text: string | undefined; sent: string | undefined }>({
    text: undefined,
    sent: undefined,
  });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const editing = useRef(false);
  const build = useRef(change);
  useLayoutEffect(() => {
    build.current = change;
  });
  const { send, registerDebounce, holds, forgetRefused } = changes;

  /** Sends the text if it changed; says whether it sent anything. */
  const fire = useCallback((): boolean => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
    const text = latest.current.text;
    if (text === undefined || text === latest.current.sent) return false;
    const c = build.current(text);
    if (!c) return false;
    latest.current.sent = text;
    void send(c, { key, draft: text });
    return true;
  }, [send, key]);

  useEffect(() => registerDebounce(fire), [registerDebounce, fire]);
  // Leaving the screen sends what was typed.
  useEffect(
    () => () => {
      fire();
    },
    [fire],
  );

  // Nothing of this field is waiting and nobody is typing in it: show what the document holds.
  const waiting = holds(key);
  useEffect(() => {
    if (local !== undefined && !waiting && timer.current === undefined && !editing.current) {
      setLocal(undefined);
      latest.current = { text: undefined, sent: undefined };
    }
  }, [local, waiting]);

  const refused = changes.refusedDrafts.get(key);
  const refusedText = typeof refused?.draft === 'string' ? refused.draft : undefined;

  return {
    value: local ?? refusedText ?? value,
    set: (text) => {
      editing.current = true;
      setLocal(text);
      latest.current.text = text;
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = setTimeout(fire, delay);
    },
    commit: () => {
      editing.current = false;
      if (!fire() && !holds(key)) {
        setLocal(undefined);
        latest.current = { text: undefined, sent: undefined };
      }
    },
    focus: () => {
      editing.current = true;
    },
    refused:
      refused && refusedText !== undefined
        ? {
            error: refused.error,
            retry: () => {
              const text = local ?? refusedText;
              const c = build.current(text);
              if (!c) return;
              setLocal(text);
              latest.current = { text, sent: text };
              void send(c, { key, draft: text });
            },
            forget: () => {
              if (timer.current !== undefined) clearTimeout(timer.current);
              timer.current = undefined;
              latest.current = { text: undefined, sent: undefined };
              setLocal(undefined);
              forgetRefused(key);
            },
          }
        : undefined,
  };
}

/**
 * Becomes true once every change of this pack has reached the server: the publish and try pages read the preview or
 * start only then, and say "Sending your last changes" until it is (UI-SPEC section 8).
 */
export function useStudioQueueSent(changes: Pick<StudioChanges, 'flush'>): boolean {
  const [sent, setSent] = useState(false);
  const { flush } = changes;
  useEffect(() => {
    let live = true;
    void flush().then(() => {
      if (live) setSent(true);
    });
    return () => {
      live = false;
    };
  }, [flush]);
  return sent;
}
