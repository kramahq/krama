import { CheckCircle2, CircleAlert, X } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { cn } from '@/lib/cn';
import { Button } from './primitives';

/** What a toast says: how it looks, and (for "Undo") what to do about it. */
interface Toast {
  id: number;
  tone: 'ok' | 'bad' | 'info';
  title: string;
  detail?: string | undefined;
  /** For an action that can be taken back: the "Undo" button, and what happens when the time is up. */
  undo?: Undoable | undefined;
}

/**
 * An action that was done at once and can be taken back for a few seconds, instead of asking "are you sure" first.
 * Two shapes use it. The action already happened and `undo` does the inverse (pause and resume). Or the action is held:
 * the screen hides the thing, `undo` shows it again, and `commit` does the real work when the time runs out without
 * an Undo (delete). `commit` also runs when the toast is dismissed or pushed out by newer ones, never after an Undo.
 */
export interface Undoable {
  title: string;
  detail?: string | undefined;
  undo: () => unknown;
  commit?: (() => unknown) | undefined;
  /** How long Undo stays, in ms. Default 8000. */
  ms?: number | undefined;
}

interface ToastApi {
  show(t: Omit<Toast, 'id'>): void;
  ok(title: string, detail?: string): void;
  error(title: string, detail?: string): void;
  /** Says what was done and offers "Undo" for a few seconds. */
  undoable(u: Undoable): void;
}

const Ctx = createContext<ToastApi | null>(null);

export const UNDO_MS = 8000;
const OK_MS = 4500;

export function useToast(): ToastApi {
  const v = useContext(Ctx);
  if (!v) throw new Error('useToast needs a <ToastProvider>');
  return v;
}

const said = (e: unknown) => (e instanceof Error ? e.message : undefined);

/** Whether the key press happened somewhere the person is typing, where Ctrl+Z belongs to the text. */
const typing = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  // The same list, readable at once from a timer or a key press (state is only as new as the last render).
  const live = useRef<Toast[]>([]);
  const next = useRef(1);
  const set = useCallback((fn: (l: Toast[]) => Toast[]) => {
    live.current = fn(live.current);
    setItems(live.current);
  }, []);

  /** Takes a toast away. A held action that was not undone is done now. */
  const dismiss = useCallback(
    (id: number) => {
      const t = live.current.find((x) => x.id === id);
      if (!t) return;
      set((l) => l.filter((x) => x.id !== id));
      void Promise.resolve(t.undo?.commit?.()).catch(() => undefined);
    },
    [set],
  );

  const show = useCallback(
    (t: Omit<Toast, 'id'>) => {
      const id = next.current++;
      const old = live.current;
      // At most four at a time: the oldest go, and an action held in one of them is done, not lost.
      const dropped = old.slice(0, Math.max(0, old.length - 3));
      set((l) => [...l.slice(-3), { ...t, id }]);
      for (const d of dropped) void Promise.resolve(d.undo?.commit?.()).catch(() => undefined);
    },
    [set],
  );

  const undo = useCallback(
    async (id: number) => {
      const t = live.current.find((x) => x.id === id);
      if (!t?.undo) return;
      // Taking it back ends the wait: it is never also done.
      set((l) => l.filter((x) => x.id !== id));
      try {
        await t.undo.undo();
        show({ tone: 'ok', title: 'Undone', detail: t.undo.title });
      } catch (e) {
        show({ tone: 'bad', title: 'Could not undo it', detail: said(e) });
      }
    },
    [set, show],
  );

  const api = useMemo<ToastApi>(
    () => ({
      show,
      ok: (title, detail) => show({ tone: 'ok', title, detail }),
      error: (title, detail) => show({ tone: 'bad', title, detail }),
      undoable: (u) => show({ tone: 'ok', title: u.title, detail: u.detail, undo: u }),
    }),
    [show],
  );

  // Ctrl+Z (Cmd+Z) takes back the latest thing, so the keyboard reaches Undo without tabbing to the end of the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'z' || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey)
        return;
      if (e.defaultPrevented || typing(e.target)) return;
      const last = [...live.current].reverse().find((t) => t.undo);
      if (!last) return;
      e.preventDefault();
      void undo(last.id);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [undo]);

  return (
    <Ctx.Provider value={api}>
      {children}
      <div
        className="pointer-events-none fixed inset-x-4 bottom-[calc(var(--bar-h)+var(--safe-b)+0.75rem)] z-[60] flex flex-col gap-2 md:inset-x-auto md:right-6 md:bottom-6 md:w-96"
        role="region"
        aria-label="Notifications"
        aria-live="polite"
      >
        {items.map((t) => (
          <ToastCard
            key={t.id}
            toast={t}
            onDismiss={() => dismiss(t.id)}
            onUndo={() => void undo(t.id)}
          />
        ))}
      </div>
    </Ctx.Provider>
  );
}

function ToastCard({
  toast: t,
  onDismiss,
  onUndo,
}: {
  toast: Toast;
  onDismiss: () => void;
  onUndo: () => void;
}) {
  const [held, setHeld] = useState(false);
  // Errors stay until dismissed: a failure should not vanish while someone is reading it.
  const ms = t.tone === 'bad' ? undefined : (t.undo?.ms ?? (t.undo ? UNDO_MS : OK_MS));
  useCountdown(ms, held, onDismiss);
  return (
    <div
      role={t.tone === 'bad' ? 'alert' : 'status'}
      // The wait stops while the pointer or the keyboard is on the toast, so there is time to reach "Undo".
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHeld(false);
      }}
      className={cn(
        'pointer-events-auto flex animate-rise items-start gap-3 rounded-card border bg-raised p-3 shadow-pop',
        t.tone === 'bad' ? 'border-bad/40' : 'border-line2',
      )}
    >
      {t.tone === 'bad' ? (
        <CircleAlert className="mt-0.5 size-4 shrink-0 text-bad" aria-hidden />
      ) : (
        <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden />
      )}
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{t.title}</div>
        {t.detail && <div className="prose-lite mt-0.5 text-[13px] text-ink2">{t.detail}</div>}
        {t.undo && <span className="sr-only">Press Undo to take it back.</span>}
      </div>
      {t.undo && (
        <Button size="sm" variant="ghost" className="-my-1 shrink-0" onClick={onUndo}>
          Undo
        </Button>
      )}
      <button
        type="button"
        aria-label="Dismiss"
        onClick={onDismiss}
        className="hit grid size-6 shrink-0 place-items-center rounded-md text-ink3 transition-colors duration-150 hover:bg-hover hover:text-ink"
      >
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}

/** Calls `done` after `ms`, counting only the time it is not `paused`. No `ms`: never. */
function useCountdown(ms: number | undefined, paused: boolean, done: () => void) {
  const left = useRef(ms);
  const last = useRef(done);
  useEffect(() => {
    last.current = done;
  });
  useEffect(() => {
    if (left.current === undefined || paused) return;
    const from = Date.now();
    const timer = setTimeout(() => last.current(), left.current);
    return () => {
      clearTimeout(timer);
      left.current = Math.max(0, (left.current ?? 0) - (Date.now() - from));
    };
  }, [paused]);
}
