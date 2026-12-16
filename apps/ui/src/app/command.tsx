import { useNavigate } from '@tanstack/react-router';
import { CornerDownLeft, Package, Play, Plus, Search, type LucideIcon } from 'lucide-react';
import { useMemo, useState, type KeyboardEvent } from 'react';
import { useCapabilities, useMe, usePacks, useRuns } from '@/api/queries';
import { useModal } from '@/components/ui/overlay';
import { Kbd } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { RUN_STATUS } from '@/lib/status';
import { NAV, visibleItems } from './nav';

interface Entry {
  id: string;
  label: string;
  /** What kind of thing it is, said beside it: "Run, needs you", "Pack". */
  kind: string;
  icon: LucideIcon;
  go: () => void;
}

const MAX = 8;

/**
 * Jump anywhere by name: a screen, a run, a pack. Opened with Ctrl K (or the "Jump to" row of the menu); the arrow
 * keys move, Enter goes, Escape closes. It only reads what the app already has, so it opens at once.
 */
export function CommandPalette({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const panel = useModal<HTMLDivElement>(true, onClose);
  const caps = useCapabilities();
  const me = useMe();
  const runs = useRuns();
  const packs = usePacks();
  const [text, setText] = useState('');
  const [at, setAt] = useState(0);

  const entries = useMemo<Entry[]>(() => {
    const screens: Entry[] = [
      {
        id: 'new-run',
        label: 'New run',
        kind: 'Start',
        icon: Plus,
        go: () => void navigate({ to: '/runs/new' }),
      },
      ...NAV.flatMap((g) => visibleItems(g, caps.data, me.data?.roles)).map((i) => ({
        id: `nav:${i.to}`,
        label: i.label,
        kind: 'Screen',
        icon: i.icon,
        go: () => void navigate({ to: i.to }),
      })),
    ];
    const runEntries: Entry[] = (runs.data?.items ?? []).map((r) => ({
      id: `run:${r.id}`,
      label: r.title,
      kind: `Run, ${RUN_STATUS[r.status].label.toLowerCase()}`,
      icon: Play,
      go: () => void navigate({ to: '/runs/$runId', params: { runId: r.id } }),
    }));
    const packEntries: Entry[] = (packs.data?.items ?? []).map((p) => ({
      id: `pack:${p.id}`,
      label: p.name,
      kind: 'Pack',
      icon: Package,
      go: () => void navigate({ to: '/packs/$packId', params: { packId: p.id } }),
    }));
    const q = text.trim().toLowerCase();
    // With nothing typed it is a list of places; runs and packs appear as soon as there is something to match.
    if (!q) return screens.slice(0, MAX);
    return [...screens, ...runEntries, ...packEntries]
      .filter((e) => e.label.toLowerCase().includes(q))
      .slice(0, MAX);
  }, [text, caps.data, me.data, runs.data, packs.data, navigate]);

  const current = Math.min(at, Math.max(0, entries.length - 1));
  const choose = (e: Entry | undefined) => {
    if (!e) return;
    onClose();
    e.go();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setAt((current + 1) % Math.max(1, entries.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setAt((current - 1 + entries.length) % Math.max(1, entries.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(entries[current]);
    }
  };

  return (
    <div className="fixed inset-0 z-[55] flex items-start justify-center p-3 pt-[12dvh] md:p-6 md:pt-[16dvh]">
      <div className="absolute inset-0 animate-fade bg-scrim" aria-hidden onClick={onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Jump to"
        className="relative flex w-full max-w-xl animate-pop flex-col overflow-hidden rounded-card border border-line2 bg-raised shadow-pop"
      >
        <div className="flex items-center gap-3 border-b border-line px-4">
          <Search className="size-4 shrink-0 text-ink3" aria-hidden />
          <input
            data-autofocus
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setAt(0);
            }}
            onKeyDown={onKey}
            role="combobox"
            aria-expanded="true"
            aria-controls="jump-list"
            aria-activedescendant={entries[current] ? `jump-${current}` : undefined}
            aria-label="A screen, a run or a pack"
            placeholder="A screen, a run or a pack"
            className="h-12 min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 outline-none"
          />
          <Kbd>Esc</Kbd>
        </div>
        <ul
          id="jump-list"
          role="listbox"
          aria-label="Matches"
          className="scroll-thin m-0 max-h-[50dvh] list-none overflow-y-auto p-1.5"
        >
          {entries.length === 0 && (
            <li className="px-3 py-6 text-center text-ink3">
              Nothing is called that. Try part of a run&rsquo;s title or a pack&rsquo;s name
            </li>
          )}
          {entries.map((e, i) => (
            <li
              key={e.id}
              id={`jump-${i}`}
              role="option"
              aria-selected={i === current}
              onMouseMove={() => setAt(i)}
              onClick={() => choose(e)}
              className={cn(
                'flex min-h-10 cursor-pointer items-center gap-3 rounded-md px-3 pointer-coarse:min-h-11',
                i === current ? 'bg-hover text-ink' : 'text-ink2',
              )}
            >
              <e.icon className="size-4 shrink-0 text-ink3" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{e.label}</span>
              <span className="shrink-0 text-[13px] text-ink3">{e.kind}</span>
              {i === current && (
                <CornerDownLeft className="size-3.5 shrink-0 text-ink3" aria-hidden />
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
