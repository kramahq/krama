import { Link } from '@tanstack/react-router';
import { FileText, PackageOpen } from 'lucide-react';
import { formatBytes } from '@/lib/attachments';
import { cn } from '@/lib/cn';
import { artifactRef, useProducedFiles, type FileRef } from '@/lib/run-files';
import { FileViewer } from './file-viewer';
import { Badge, Button, Card, Disclosure, EmptyState, Notice, Skeleton } from './ui/primitives';

/** A row of a file list. The chosen one carries the ink bar the Inbox uses for the open item. */
const fileRow = (active: boolean) =>
  cn(
    'relative flex min-w-0 flex-col px-3 py-2 text-inherit no-underline transition-colors duration-150 hover:bg-hover pointer-coarse:py-3',
    active &&
      'bg-hover before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-ink',
  );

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
        className={fileRow(active)}
      >
        <span className="flex min-w-0 items-center gap-2">
          <FileText className="size-4 shrink-0 text-ink3" aria-hidden />
          <span className="truncate text-sm font-medium text-ink">{file.name}</span>
        </span>
        {(dir || file.size !== undefined) && (
          <span className="flex min-w-0 gap-3 pl-6 text-xs text-ink3">
            {dir && <span className="truncate">{dir}</span>}
            {file.size !== undefined && (
              <span className="measured shrink-0">{formatBytes(file.size)}</span>
            )}
          </span>
        )}
      </Link>
    </li>
  );
}

/** What the run produced, openable: the files the agents wrote first, and what they saved along the way below. */
export function RunArtifacts({ runId, selected }: { runId: string; selected: string | undefined }) {
  const { files, artifacts } = useProducedFiles(runId);
  if (files.isPending || artifacts.isPending)
    return (
      <div className="grid gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <Skeleton className="h-40 rounded-card" />
        <Skeleton className="h-80 rounded-card" />
      </div>
    );
  if (files.isError && artifacts.isError)
    return (
      <Notice
        tone="bad"
        title="The files of this run did not load"
        action={
          <Button size="sm" onClick={() => void artifacts.refetch()}>
            Try again
          </Button>
        }
      >
        {artifacts.error.message}
      </Notice>
    );
  const made = files.data ?? [];
  const records = artifacts.data?.items ?? [];
  const saved = records.map(artifactRef);
  if (made.length === 0 && saved.length === 0)
    return files.isError ? (
      <Notice
        tone="bad"
        title="The files of this run did not load"
        action={
          <Button size="sm" onClick={() => void files.refetch()}>
            Try again
          </Button>
        }
      >
        {files.error.message}
      </Notice>
    ) : (
      <Card>
        <EmptyState title="No files yet" icon={<PackageOpen aria-hidden />}>
          When the agents write a document, a page or any other file, it appears here
        </EmptyState>
      </Card>
    );
  const main = made.length ? made : saved;
  const open = [...made, ...saved].find((f) => f.key === selected) ?? main[0]!;
  return (
    <div className="grid gap-4 lg:grid-cols-[18rem_minmax(0,1fr)] lg:items-start">
      <nav aria-label="Files from this run" className="flex min-w-0 flex-col gap-3">
        {files.isError && (
          <p className="m-0 text-[13px] text-ink3">
            The files in the workspace cannot be listed right now. What the agents saved is shown.
          </p>
        )}
        <Card className="scroll-thin max-h-64 overflow-hidden overflow-y-auto lg:max-h-[70vh]">
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
            {main.map((f) => (
              <Item key={f.key} runId={runId} file={f} active={f.key === open.key} />
            ))}
          </ul>
        </Card>
        {records.length > 0 && (
          <Disclosure title={`Saved versions and details (${records.length})`}>
            <ul className="m-0 flex list-none flex-col gap-4 p-0">
              {records.map((a) => (
                <li key={a.id} className="flex flex-col gap-1.5 text-[13px]">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      to="/runs/$runId"
                      params={{ runId }}
                      search={{ tab: 'artifacts', file: `art:${a.id}` }}
                      replace
                      className="font-medium break-all text-ink underline decoration-line2 underline-offset-4"
                    >
                      {a.name}
                    </Link>
                    <Badge>{a.status.replace('_', ' ')}</Badge>
                  </div>
                  <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-ink2">
                    {a.phaseId && (
                      <>
                        <dt className="text-ink3">Phase</dt>
                        <dd className="measured m-0 break-all">{a.phaseId}</dd>
                      </>
                    )}
                    <dt className="text-ink3">Version</dt>
                    <dd className="measured m-0">{a.version}</dd>
                    <dt className="text-ink3">Saved</dt>
                    <dd className="measured m-0">
                      {new Date(a.createdAt).toLocaleString('en-GB')}
                    </dd>
                    <dt className="text-ink3">By</dt>
                    <dd className="m-0 break-all">{a.producer.name ?? a.producer.type}</dd>
                    <dt className="text-ink3">Type</dt>
                    <dd className="measured m-0 break-all">{a.mediaType}</dd>
                    <dt className="text-ink3">SHA-256</dt>
                    <dd className="measured m-0 break-all">{a.sha256}</dd>
                    {a.summary && (
                      <>
                        <dt className="text-ink3">Summary</dt>
                        <dd className="m-0 break-words">{a.summary}</dd>
                      </>
                    )}
                  </dl>
                </li>
              ))}
            </ul>
          </Disclosure>
        )}
      </nav>
      <div className="min-w-0">
        <FileViewer key={open.key} runId={runId} file={open} />
      </div>
    </div>
  );
}
