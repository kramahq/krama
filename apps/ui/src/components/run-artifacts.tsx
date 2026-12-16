import { Link } from '@tanstack/react-router';
import { FileText, PackageOpen } from 'lucide-react';
import { LoadError } from '@/pages/errors';
import { formatBytes } from '@/lib/attachments';
import { cn } from '@/lib/cn';
import { artifactRef, useProducedFiles, type FileRef } from '@/lib/run-files';
import { FileViewer } from './file-viewer';
import { Badge, EmptyState, Skeleton } from './ui/primitives';

function Item({ runId, file, active }: { runId: string; file: FileRef; active: boolean }) {
  const dir = file.kind === 'workspace' ? file.path.split('/').slice(0, -1).join('/') : '';
  return (
    <li>
      <Link
        to="/runs/$runId"
        params={{ runId }}
        search={{ tab: 'artifacts', file: file.key }}
        replace
        aria-current={active ? 'true' : undefined}
        className={cn(
          'flex items-center gap-2.5 rounded-lg border px-3 py-2 no-underline',
          active ? 'border-ink bg-raised' : 'border-transparent hover:bg-hover',
        )}
      >
        <FileText className="size-4 shrink-0 text-ink3" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-ink">{file.name}</span>
          <span className="block truncate text-xs text-ink3">
            {[dir, file.size !== undefined ? formatBytes(file.size) : '']
              .filter(Boolean)
              .join(' · ')}
          </span>
        </span>
      </Link>
    </li>
  );
}

/** What the run produced, openable: the files the agents wrote first, and what they saved along the way below. */
export function RunArtifacts({ runId, selected }: { runId: string; selected: string | undefined }) {
  const { files, artifacts } = useProducedFiles(runId);
  if (files.isPending || artifacts.isPending)
    return (
      <div className="px-4 pb-8 md:px-7">
        <Skeleton className="h-48" />
      </div>
    );
  if (files.isError && artifacts.isError)
    return <LoadError error={artifacts.error} retry={() => void artifacts.refetch()} />;
  const made = files.data ?? [];
  const records = artifacts.data?.items ?? [];
  const saved = records.map(artifactRef);
  if (made.length === 0 && saved.length === 0)
    return files.isError ? (
      <LoadError error={files.error} retry={() => void files.refetch()} />
    ) : (
      <EmptyState title="No files yet" icon={<PackageOpen className="size-8" aria-hidden />}>
        When the agents write a document, a page or any other file, it appears here.
      </EmptyState>
    );
  const main = made.length ? made : saved;
  const open = [...made, ...saved].find((f) => f.key === selected) ?? main[0]!;
  return (
    <div className="grid gap-4 px-4 pb-8 md:px-7 lg:grid-cols-[minmax(220px,280px)_minmax(0,1fr)]">
      <nav aria-label="Files from this run" className="flex min-w-0 flex-col gap-4">
        {files.isError && (
          <p className="m-0 text-xs text-ink3">
            The files in the workspace cannot be listed right now. What the agents saved is shown.
          </p>
        )}
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {main.map((f) => (
            <Item key={f.key} runId={runId} file={f} active={f.key === open.key} />
          ))}
        </ul>
        {records.length > 0 && (
          <details className="rounded-lg border border-line p-2">
            <summary className="cursor-pointer text-xs font-medium text-ink2">
              Saved versions and details ({records.length})
            </summary>
            <ul className="m-0 mt-2 flex list-none flex-col gap-3 p-0">
              {records.map((a) => (
                <li key={a.id} className="text-xs">
                  <Link
                    to="/runs/$runId"
                    params={{ runId }}
                    search={{ tab: 'artifacts', file: `art:${a.id}` }}
                    replace
                    className="font-medium break-all text-ink underline decoration-line2 underline-offset-2"
                  >
                    {a.name}
                  </Link>{' '}
                  <Badge>{a.status.replace('_', ' ')}</Badge>
                  <dl className="m-0 mt-1 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-2 text-ink3">
                    {a.phaseId && (
                      <>
                        <dt>Phase</dt>
                        <dd className="m-0">{a.phaseId}</dd>
                      </>
                    )}
                    <dt>Version</dt>
                    <dd className="m-0">{a.version}</dd>
                    <dt>Saved</dt>
                    <dd className="m-0">{new Date(a.createdAt).toLocaleString('en-GB')}</dd>
                    <dt>By</dt>
                    <dd className="m-0 break-all">{a.producer.name ?? a.producer.type}</dd>
                    <dt>Type</dt>
                    <dd className="m-0 break-all">{a.mediaType}</dd>
                    <dt>SHA-256</dt>
                    <dd className="m-0 font-mono break-all">{a.sha256}</dd>
                    {a.summary && (
                      <>
                        <dt>Summary</dt>
                        <dd className="m-0 break-words">{a.summary}</dd>
                      </>
                    )}
                  </dl>
                </li>
              ))}
            </ul>
          </details>
        )}
      </nav>
      <div className="min-w-0">
        <FileViewer key={open.key} runId={runId} file={open} />
      </div>
    </div>
  );
}
