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
    <section aria-label="Files from this run" className={cn('flex flex-col gap-1.5', className)}>
      <div className="text-[11px] tracking-wide text-ink3 uppercase">Files from this run</div>
      <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
        {list.slice(0, SHOWN).map((f) => (
          <li key={f.key}>
            <Link
              to="/runs/$runId"
              params={{ runId }}
              search={{ tab: 'artifacts', file: f.key }}
              title={f.kind === 'workspace' ? f.path : f.name}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line2 bg-raised px-2.5 py-1.5 text-sm text-ink no-underline hover:bg-hover"
            >
              <FileText className="size-3.5 text-ink3" aria-hidden />
              {f.name}
            </Link>
          </li>
        ))}
        {list.length > SHOWN && (
          <li>
            <Link
              to="/runs/$runId"
              params={{ runId }}
              search={{ tab: 'artifacts' }}
              className="inline-flex px-1.5 py-1.5 text-sm text-ink underline decoration-line2 underline-offset-2"
            >
              and {list.length - SHOWN} more
            </Link>
          </li>
        )}
      </ul>
    </section>
  );
}
