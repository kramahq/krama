import { useNavigate } from '@tanstack/react-router';
import { Info, Package, Play, Plus, type LucideIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useCapabilities, useMe, usePacks, useRuns } from '@/api/queries';
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/base/command';
import { Pane } from '@/components/ui/overlay';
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
  const caps = useCapabilities();
  const me = useMe();
  const runs = useRuns();
  const packs = usePacks();
  const [text, setText] = useState('');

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
      {
        id: 'about',
        label: 'About Krama',
        kind: 'Screen',
        icon: Info,
        go: () => void navigate({ to: '/about' }),
      },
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

  const choose = (e: Entry | undefined) => {
    if (!e) return;
    onClose();
    e.go();
  };
  return (
    <Pane title="Jump to" onClose={onClose} className="mt-[14dvh] max-md:mt-4">
      {/* The list is matched above, by name; cmdk only moves the choice and says it. */}
      <Command shouldFilter={false} label="A screen, a run or a pack">
        <CommandInput
          data-autofocus
          value={text}
          onValueChange={setText}
          placeholder="A screen, a run or a pack"
        />
        <CommandList className="scroll-thin max-h-[50dvh] p-1.5">
          <CommandEmpty className="px-3 opacity-60">
            Nothing is called that. Try part of a run&rsquo;s title or a pack&rsquo;s name
          </CommandEmpty>
          {entries.map((e) => (
            <CommandItem
              key={e.id}
              value={e.id}
              onSelect={() => choose(e)}
              className="min-h-11 pointer-coarse:min-h-11"
            >
              <e.icon aria-hidden />
              <span className="min-w-0 flex-1 truncate">{e.label}</span>
              <span className="shrink-0 text-[13px] font-normal opacity-60">{e.kind}</span>
            </CommandItem>
          ))}
        </CommandList>
      </Command>
    </Pane>
  );
}
