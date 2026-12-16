import { Link } from '@tanstack/react-router';
import { FileText } from 'lucide-react';
import { cn } from '@/lib/cn';
import { artifactRef, useProducedFiles } from '@/lib/run-files';

const SHOWN = 6;

/**
 * Links to what a run has produced so far, for the places where a person is asked about it (an approval) or comes back
 * for it (a finished run). Nothing is shown while there is nothing to open.
 */
export function RunDeliverables({ runId, className }: { runId: string; className?: string }) {
  const { files, artifacts } = useProducedFiles(runId);
  const made = files.data ?? [];
  const saved = (artifacts.data?.items ?? []).filter((a) => a.status !== 'superseded');
  const list = made.length ? made : saved.map(artifactRef);
  if (list.length === 0) return null;
  return (
    <section aria-label="Files from this run" className={cn('flex flex-col gap-2', className)}>
      <div className="label">Files from this run</div>
      <ul className="m-0 flex list-none flex-wrap items-center gap-2 p-0">
        {list.slice(0, SHOWN).map((f) => (
          <li key={f.key} className="max-w-full min-w-0">
            <Link
              to="/runs/$runId"
              params={{ runId }}
              search={{ tab: 'artifacts', file: f.key }}
              title={f.kind === 'workspace' ? f.path : f.name}
              className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-control border border-line2 bg-raised px-2.5 text-[13px] text-ink no-underline transition-colors duration-150 hover:bg-hover pointer-coarse:h-10"
            >
              <FileText className="size-3.5 shrink-0 text-ink3" aria-hidden />
              <span className="truncate">{f.name}</span>
            </Link>
          </li>
        ))}
        {list.length > SHOWN && (
          <li>
            <Link
              to="/runs/$runId"
              params={{ runId }}
              search={{ tab: 'artifacts' }}
              className="px-1 text-[13px] text-ink2 underline decoration-line2 underline-offset-4 transition-colors duration-150 hover:text-ink"
            >
              and {list.length - SHOWN} more
            </Link>
          </li>
        )}
      </ul>
    </section>
  );
}
