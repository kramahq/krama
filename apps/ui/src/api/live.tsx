import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { EventEnvelope } from '@kramahq/contract';
import type { ActivityItem, EventStream, Page, StreamStatus } from '@kramahq/sdk';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api } from './client';
import { keys } from './queries';

interface LiveState {
  status: StreamStatus;
  reason?: string | undefined;
}
const Ctx = createContext<LiveState>({ status: 'connecting' });

/** The state of the connection that keeps every screen current. */
export const useLiveStatus = (): LiveState => useContext(Ctx);

/**
 * What an event means for what is on screen. Run and decision events refetch the lists and the run being looked at; the
 * request is coalesced, so a burst of events costs one refetch.
 */
export function invalidateFor(qc: QueryClient, e: EventEnvelope): void {
  const t = e.type;
  if (
    t.startsWith('run.') ||
    t.startsWith('phase.') ||
    t.startsWith('cost.') ||
    t.startsWith('budget.')
  ) {
    void qc.invalidateQueries({ queryKey: ['runs'] });
    // A run starting, queuing or ending changes what the organisation is using.
    void qc.invalidateQueries({ queryKey: ['usage'] });
    if (e.runId) void qc.invalidateQueries({ queryKey: keys.run(e.runId) });
  }
  // A schedule changes by itself (it fires, pauses after running once), and a run it started changes its last run.
  if (t.startsWith('schedule.') || t.startsWith('run.')) {
    void qc.invalidateQueries({ queryKey: keys.schedules });
  }
  if (t.startsWith('decision.') || t.startsWith('run.')) {
    void qc.invalidateQueries({ queryKey: ['decisions'] });
    void qc.invalidateQueries({ queryKey: ['run-decisions'] });
  }
}

/** Opens the platform-wide stream (`runs` and `inbox`) once for the whole app. */
export function LiveProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [state, setState] = useState<LiveState>({ status: 'connecting' });
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const queue: EventEnvelope[] = [];
    const flush = () => {
      pending.current = undefined;
      for (const e of queue.splice(0)) invalidateFor(qc, e);
    };
    const stream: EventStream = api.events({
      topics: ['runs', 'inbox'],
      onEvent: (e) => {
        queue.push(e);
        pending.current ??= setTimeout(flush, 150);
      },
      onStatus: (status, info) => setState({ status, reason: info?.reason }),
      // Our position is too old: take a fresh snapshot of everything on screen instead of replaying.
      onGone: () => void qc.invalidateQueries(),
    });
    return () => {
      stream.close();
      clearTimeout(pending.current);
    };
  }, [qc]);

  return <Ctx.Provider value={state}>{children}</Ctx.Provider>;
}

/** An `activity.*` event as a row of the feed. */
export function activityFromEvent(e: EventEnvelope): ActivityItem | undefined {
  if (!e.type.startsWith('activity.') || !e.runId) return undefined;
  const d = (e.data ?? {}) as Record<string, unknown>;
  const kind = String(d.kind ?? e.type.slice('activity.'.length));
  const known = [
    'tool_call',
    'tool_result',
    'thinking',
    'status',
    'message',
    'artifact',
    'decision',
  ] as const;
  const type = (known as readonly string[]).includes(kind)
    ? (kind as ActivityItem['type'])
    : 'status';
  const agent = d.agent as ActivityItem['agent'] | undefined;
  return {
    id: e.id,
    at: e.at,
    type,
    runId: e.runId,
    ...(agent ? { agent } : {}),
    ...(typeof d.phaseId === 'string' ? { phaseId: d.phaseId } : {}),
    ...(typeof d.text === 'string' ? { text: d.text } : {}),
    ...(typeof d.toolName === 'string' ? { toolName: d.toolName } : {}),
    ...(typeof d.isError === 'boolean' ? { isError: d.isError } : {}),
    ...(typeof d.durationMs === 'number' ? { durationMs: d.durationMs } : {}),
    // The same `data` the activity list carries (tool, server and agent lifecycle live in `raw`), so the Live view reads a
    // row that arrived by the stream exactly as one that was fetched.
    ...(d.raw !== undefined
      ? { data: { ...(d.channel !== undefined ? { channel: d.channel } : {}), raw: d.raw } }
      : {}),
  };
}

/** One connection per run, however many parts of the screen follow it (the header's note, the Live view, the feed). */
interface SharedStream {
  stream: EventStream;
  state: LiveState;
  subs: Set<(s: LiveState) => void>;
}
const streams = new WeakMap<QueryClient, Map<string, SharedStream>>();

function followRun(
  qc: QueryClient,
  runId: string,
  key: readonly unknown[],
  onState: (s: LiveState) => void,
): () => void {
  let byRun = streams.get(qc);
  if (!byRun) {
    byRun = new Map();
    streams.set(qc, byRun);
  }
  let shared = byRun.get(runId);
  if (!shared) {
    const s: SharedStream = {
      state: { status: 'connecting' },
      subs: new Set(),
      stream: undefined as unknown as EventStream,
    };
    s.stream = api.events({
      topics: [`run:${runId}`],
      onEvent: (e) => {
        const item = activityFromEvent(e);
        if (!item) return;
        qc.setQueryData<Page<ActivityItem>>(key, (old) => {
          const items = old?.items ?? [];
          return items.some((i) => i.id === item.id)
            ? old
            : { ...(old ?? {}), items: [...items, item] };
        });
      },
      onStatus: (status, info) => {
        s.state = { status, reason: info?.reason };
        for (const f of s.subs) f(s.state);
      },
      onGone: () => void qc.invalidateQueries({ queryKey: key }),
    });
    byRun.set(runId, s);
    shared = s;
  }
  const s = shared;
  s.subs.add(onState);
  if (s.state.status !== 'connecting')
    queueMicrotask(() => s.subs.has(onState) && onState(s.state));
  return () => {
    s.subs.delete(onState);
    if (s.subs.size === 0) {
      s.stream.close();
      if (byRun.get(runId) === s) byRun.delete(runId);
    }
  };
}

/**
 * A run's activity: what has happened so far, plus what arrives while the screen is open. It has its own connection, so it
 * can show "reconnecting" for this run alone, and it resumes from where it left off. Parts of a screen that follow the same
 * run share that connection.
 */
export function useActivity(runId: string): {
  items: ActivityItem[];
  loading: boolean;
  /** Set when the first load failed; `retry` asks again. */
  error: Error | null;
  retry: () => void;
  status: StreamStatus;
  reason?: string | undefined;
} {
  const qc = useQueryClient();
  // A new array every render would restart the stream every render, so the key is made once per run.
  const key = useMemo(() => keys.activity(runId), [runId]);
  const snapshot = useQuery({
    queryKey: key,
    queryFn: () => api.runs.allActivity(runId),
    staleTime: Infinity,
  });
  const [conn, setConn] = useState<LiveState>({ status: 'connecting' });

  useEffect(() => followRun(qc, runId, key, setConn), [qc, runId, key]);

  const items = useMemo(() => snapshot.data?.items ?? [], [snapshot.data]);
  return {
    items,
    loading: snapshot.isLoading,
    error: snapshot.error,
    retry: () => void snapshot.refetch(),
    ...conn,
  };
}
