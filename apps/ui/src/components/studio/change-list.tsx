import type { StudioDiff, StudioDiffEntry } from '@kramahq/contract';
import { DiscStack } from '@/components/agent-disc';
import { ChevronDown, Minus, Pencil, Plus } from 'lucide-react';
import { useId, useState } from 'react';
import { Card, Disclosure } from '@/components/ui/primitives';
import { TextDiff } from '@/components/ui/text-diff';
import { cn } from '@/lib/cn';

/** How a changed file's status is said. */
const FILE_STATUS: Record<StudioDiff['files'][number]['status'], string> = {
  added: 'Added',
  modified: 'Changed',
  deleted: 'Removed',
  renamed: 'Renamed',
  other: 'Changed',
};

function KindIcon({ kind }: { kind: StudioDiffEntry['kind'] }) {
  const Icon = kind === 'agent_added' ? Plus : kind === 'agent_removed' ? Minus : Pencil;
  return (
    <span
      className={cn(
        'mt-0.5 grid size-5 shrink-0 place-items-center rounded-md [&_svg]:size-3.5',
        kind === 'agent_added'
          ? 'bg-ok/10 text-ok'
          : kind === 'agent_removed'
            ? 'bg-bad/10 text-bad'
            : 'bg-hover text-ink2',
      )}
      aria-hidden
    >
      <Icon />
    </span>
  );
}

function EntryRow({ entry, open: startOpen }: { entry: StudioDiffEntry; open: boolean }) {
  const id = useId();
  const [open, setOpen] = useState(startOpen);
  const expandable = entry.before !== undefined || entry.after !== undefined;
  const label = (
    <>
      <KindIcon kind={entry.kind} />
      <span className="min-w-0 flex-1 text-sm break-words">{entry.text}</span>
    </>
  );
  if (!expandable) return <li className="flex items-start gap-3 px-3 py-3 md:px-4">{label}</li>;
  return (
    <li className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 w-full items-start gap-3 px-3 py-3 text-left transition-colors duration-150 hover:bg-hover md:px-4"
      >
        {label}
        <ChevronDown
          className={cn(
            'mt-0.5 size-4 shrink-0 text-ink3 transition-transform duration-200 ease-out',
            !open && '-rotate-90',
          )}
          aria-hidden
        />
        <span className="sr-only">{open ? 'Hide the change' : 'Show the change'}</span>
      </button>
      <div id={id} hidden={!open} className="px-3 pb-3 md:px-4">
        {open && <TextDiff before={entry.before} after={entry.after} className="animate-fade" />}
      </div>
    </li>
  );
}

/** Several agents that join or leave at once: one row with their discs, opening onto a row for each. */
function AgentsRow({ entries, open: startOpen }: { entries: StudioDiffEntry[]; open: boolean }) {
  const id = useId();
  const [open, setOpen] = useState(startOpen);
  const kind = entries[0]!.kind;
  return (
    <li className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className="flex min-h-12 w-full items-center gap-3 px-3 py-2.5 text-left transition-colors duration-150 hover:bg-hover md:px-4"
      >
        <KindIcon kind={kind} />
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
          {entries.length} agents {kind === 'agent_added' ? 'join' : 'leave'} the team
          <DiscStack names={entries.map((e) => e.agent ?? e.text)} max={6} size={28} />
        </span>
        <ChevronDown
          className={cn(
            'size-4 shrink-0 text-ink3 transition-transform duration-200 ease-out',
            !open && '-rotate-90',
          )}
          aria-hidden
        />
      </button>
      <ul
        id={id}
        hidden={!open}
        className="m-0 list-none divide-y divide-line border-t border-line p-0 pl-5 md:pl-8"
      >
        {open &&
          entries.map((e, i) => (
            <EntryRow key={`${e.path ?? e.text}-${i}`} entry={e} open={false} />
          ))}
      </ul>
    </li>
  );
}

const GROUPED: ReadonlySet<string> = new Set(['agent_added', 'agent_removed']);

/** The rows of a diff: agents that join (or leave) together are one row, where the first of them was. */
function rowsOf(entries: readonly StudioDiffEntry[]): (StudioDiffEntry | StudioDiffEntry[])[] {
  const rows: (StudioDiffEntry | StudioDiffEntry[])[] = [];
  const done = new Set<string>();
  for (const e of entries) {
    const group = GROUPED.has(e.kind) ? entries.filter((x) => x.kind === e.kind) : [];
    if (group.length < 2) rows.push(e);
    else if (!done.has(e.kind)) rows.push(group);
    done.add(e.kind);
  }
  return rows;
}

/**
 * What changed between two states of a pack, as sentences a person reads, each opening onto the text before and after
 * when there is one. Props only: the Changes tab, the publish page and (later) an agent's proposal all show a `diff`.
 */
export function ChangeList({
  diff,
  empty = 'Nothing has changed.',
  details = false,
  open = false,
  className,
}: {
  diff: StudioDiff;
  /** What is said when nothing differs. */
  empty?: string;
  /** Show the changed files and the raw patch under a "Details" disclosure, for an engineer. */
  details?: boolean;
  /** Rows start open. */
  open?: boolean;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col gap-3', className)}>
      {diff.entries.length === 0 ? (
        <p className="m-0 text-sm text-ink3">{empty}</p>
      ) : (
        <Card className="overflow-hidden">
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
            {rowsOf(diff.entries).map((e, i) =>
              Array.isArray(e) ? (
                <AgentsRow key={`${e[0]!.kind}-all`} entries={e} open={open} />
              ) : (
                <EntryRow key={`${e.kind}-${e.path ?? ''}-${i}`} entry={e} open={open} />
              ),
            )}
          </ul>
        </Card>
      )}
      {details && (diff.files.length > 0 || diff.patch) && (
        <Disclosure
          title="Details"
          summary={diff.files.length === 1 ? '1 file' : `${diff.files.length} files`}
        >
          <div className="flex flex-col gap-3">
            {diff.files.length > 0 && (
              <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                {diff.files.map((f) => (
                  <li key={f.path} className="flex flex-wrap items-baseline gap-x-3 text-[13px]">
                    <span className="measured min-w-0 break-all">{f.path}</span>
                    <span className="text-ink3">{FILE_STATUS[f.status]}</span>
                  </li>
                ))}
              </ul>
            )}
            {diff.patch && (
              <div className="flex flex-col gap-1.5">
                {diff.patchTruncated && (
                  <p className="m-0 text-[13px] text-ink3">
                    It is too long to show whole; the end is cut.
                  </p>
                )}
                <pre className="measured scroll-thin m-0 max-h-96 overflow-auto well p-3 text-xs leading-5">
                  {diff.patch}
                </pre>
              </div>
            )}
          </div>
        </Disclosure>
      )}
    </div>
  );
}
