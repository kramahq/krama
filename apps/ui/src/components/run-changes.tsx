import type { ChangedFile, RunChangeSet } from '@kramahq/contract';
import { ChevronDown, ChevronRight, FileDiff } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useChangeContent, useMe, useRunChanges, useRunSteps } from '@/api/queries';
import { Badge, Button, Card, EmptyState, RoleChip, Skeleton } from '@/components/ui/primitives';
import { formatBytes } from '@/lib/attachments';
import {
  CHANGE_LABEL,
  bytesText,
  diffLines,
  groupByStep,
  hashOnly,
  mergedFiles,
  omittedText,
  splitPatch,
  summariseFiles,
} from '@/lib/changes';
import { cn } from '@/lib/cn';
import { clockTime, relativeTime } from '@/lib/format';
import { isAdmin } from '@/lib/runners';
import { LoadError } from '@/pages/errors';

const TONE: Record<ChangedFile['change'], 'ok' | 'info' | 'bad' | 'neutral'> = {
  added: 'ok',
  modified: 'info',
  deleted: 'bad',
  renamed: 'neutral',
};

/** The lines of a diff, coloured, with the sign in words for a screen reader. */
function DiffView({ text }: { text: string }) {
  const lines = diffLines(text);
  if (lines.length === 0) return <p className="m-0 text-sm text-ink3">Nothing to show.</p>;
  return (
    <pre
      className="m-0 max-h-96 overflow-auto rounded-md border border-line bg-sunken p-0 font-mono text-xs leading-5"
      aria-label="Changes in this file"
    >
      {lines.map((l, i) => (
        <div
          key={i}
          className={cn(
            'px-3 whitespace-pre-wrap',
            l.kind === 'add' && 'bg-ok/10 text-ink',
            l.kind === 'del' && 'bg-bad/10 text-ink',
            l.kind === 'hunk' && 'bg-info/10 text-ink3',
            l.kind === 'meta' && 'text-ink3 italic',
          )}
        >
          <span className="sr-only">
            {l.kind === 'add' ? 'Added: ' : l.kind === 'del' ? 'Removed: ' : ''}
          </span>
          <span aria-hidden className="mr-2 inline-block w-3 text-ink3 select-none">
            {l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}
          </span>
          {l.text || ' '}
        </div>
      ))}
    </pre>
  );
}

/** What one file did in one turn: the diff when there is one, else the new content, else why neither is here. */
function FileChange({ runId, set, file }: { runId: string; set: RunChangeSet; file: ChangedFile }) {
  const patch = useChangeContent(runId, set.patch?.sha256);
  const diff = useMemo(
    () => (patch.data ? (splitPatch(patch.data).get(file.path) ?? undefined) : undefined),
    [patch.data, file.path],
  );
  // Without a diff for this file, its new content is the next best thing.
  const content = useChangeContent(
    runId,
    !diff && !patch.isLoading ? file.body?.sha256 : undefined,
  );
  const why = omittedText(file, set.limits.maxFileBytes);
  if (patch.isLoading || content.isLoading) return <Skeleton className="h-16" />;
  if (diff) return <DiffView text={diff} />;
  if (file.change === 'deleted' || file.change === 'renamed')
    return (
      <p className="m-0 text-sm text-ink2">
        {file.change === 'renamed'
          ? `Moved from ${file.from ?? 'another place'}.`
          : 'The file was removed.'}
      </p>
    );
  if (content.data !== undefined)
    return (
      <>
        <p className="m-0 mb-2 text-sm text-ink2">The file as it is now.</p>
        <DiffView
          text={content.data
            .split('\n')
            .map((l) => `+${l}`)
            .join('\n')}
        />
      </>
    );
  if (patch.isError || content.isError)
    return (
      <p className="m-0 text-sm text-bad">Could not load what changed. Try again in a moment.</p>
    );
  return (
    <p className="m-0 text-sm text-ink2">
      {file.binary
        ? 'This file is not text, so there is nothing to show here.'
        : 'The content was not kept.'}
      {why && <span className="block text-ink3">{why}</span>}
    </p>
  );
}

/** One file of a turn: how it changed and, on request, what changed in it. Administrators also see its fingerprint and size. */
function FileRow({
  runId,
  set,
  file,
  admin,
}: {
  runId: string;
  set: RunChangeSet;
  file: ChangedFile;
  admin: boolean;
}) {
  const [open, setOpen] = useState(false);
  const uploaded = !!file.body;
  return (
    <li className="border-t border-line py-2 first:border-t-0">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={TONE[file.change]}>{CHANGE_LABEL[file.change]}</Badge>
        <span className="min-w-0 flex-1 font-mono text-sm break-all">{file.path}</span>
        {admin && (
          <span className="flex flex-wrap items-center gap-2 text-xs text-ink3">
            {file.size !== undefined && <span>{formatBytes(file.size)}</span>}
            <Badge tone={uploaded ? 'ok' : file.change === 'deleted' ? 'neutral' : 'warn'}>
              {uploaded
                ? 'Content uploaded'
                : file.change === 'deleted'
                  ? 'Nothing to upload'
                  : 'Hash only'}
            </Badge>
          </span>
        )}
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          aria-label={`${open ? 'Hide' : 'Show'} changes in ${file.path}`}
        >
          {open ? 'Hide' : 'Show'}
        </Button>
      </div>
      {admin && (
        <dl className="m-0 mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-ink3">
          {file.from && (
            <>
              <dt>Moved from</dt>
              <dd className="m-0 font-mono break-all">{file.from}</dd>
            </>
          )}
          {file.sha256 && (
            <>
              <dt>SHA-256</dt>
              <dd className="m-0 font-mono break-all">{file.sha256}</dd>
            </>
          )}
          {file.previousSha256 && (
            <>
              <dt>Before</dt>
              <dd className="m-0 font-mono break-all">
                {file.previousSha256}
                {file.previousSize !== undefined && ` (${formatBytes(file.previousSize)})`}
              </dd>
            </>
          )}
          {file.omitted && (
            <>
              <dt>Not uploaded</dt>
              <dd className="m-0">{omittedText(file, set.limits.maxFileBytes)}</dd>
            </>
          )}
        </dl>
      )}
      {open && (
        <div className="mt-2">
          <FileChange runId={runId} set={set} file={file} />
        </div>
      )}
    </li>
  );
}

/** One agent turn: a plain line of what changed, and the files behind it. */
function TurnChanges({ runId, set, admin }: { runId: string; set: RunChangeSet; admin: boolean }) {
  const [open, setOpen] = useState(false);
  const heldBack = hashOnly(set);
  return (
    <div className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="m-0 min-w-0 flex-1 text-sm">{summariseFiles(set.files, set.omittedFiles)}</p>
        <span className="text-xs text-ink3" title={new Date(set.at).toLocaleString()}>
          {relativeTime(set.at)}
        </span>
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          aria-label={`${open ? 'Hide' : 'Show'} the files: ${summariseFiles(set.files, set.omittedFiles)}`}
        >
          {open ? (
            <ChevronDown className="size-4" aria-hidden />
          ) : (
            <ChevronRight className="size-4" aria-hidden />
          )}
          {open ? 'Hide files' : 'Show files'}
        </Button>
      </div>
      {open && (
        <div className="mt-2">
          <ul className="m-0 list-none p-0">
            {set.files.map((f) => (
              <FileRow key={f.path} runId={runId} set={set} file={f} admin={admin} />
            ))}
          </ul>
          {set.omittedFiles > 0 && (
            <p className="m-0 mt-2 text-xs text-ink3">
              {set.omittedFiles} more {set.omittedFiles === 1 ? 'file' : 'files'} changed than are
              listed here.
            </p>
          )}
          {admin && (
            <dl className="m-0 mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded-md bg-sunken p-3 text-xs text-ink2">
              <dt>Turn</dt>
              <dd className="m-0 font-mono">{set.turn.turnId}</dd>
              <dt>Ran</dt>
              <dd className="m-0">
                {clockTime(set.turn.startedAt)} to {clockTime(set.turn.endedAt)}
                {set.turn.state && `, ended as ${set.turn.state}`} (
                {set.turn.endedBy.replace(/_/g, ' ')})
              </dd>
              <dt>Found by</dt>
              <dd className="m-0">
                {set.method === 'git'
                  ? 'git (files ignored by git are not included)'
                  : 'comparing the folder'}
                {set.git?.before &&
                  set.git.after &&
                  set.git.before !== set.git.after &&
                  ', with new commits'}
              </dd>
              <dt>Upload limit</dt>
              <dd className="m-0">{bytesText(set.limits.maxFileBytes)} per file</dd>
              <dt>Fingerprint only</dt>
              <dd className="m-0">
                {heldBack.length === 0
                  ? 'none'
                  : `${heldBack.length} ${heldBack.length === 1 ? 'file' : 'files'}: ${heldBack
                      .slice(0, 5)
                      .map((f) => f.path)
                      .join(', ')}${heldBack.length > 5 ? ', …' : ''}`}
              </dd>
              {set.patch && (
                <>
                  <dt>Diff</dt>
                  <dd className="m-0">
                    {formatBytes(set.patch.size)}
                    {set.patch.truncated && ', cut at the runner’s limit'}
                  </dd>
                </>
              )}
              {set.runnerId && (
                <>
                  <dt>Machine</dt>
                  <dd className="m-0 font-mono">{set.runnerId}</dd>
                </>
              )}
            </dl>
          )}
        </div>
      )}
    </div>
  );
}

/** What the Changes view needs of a step. */
interface StepInfo {
  summary: string;
  agent: { role: string };
}

/** A name for a step a person recognises. */
const stepTitle = (step: StepInfo | undefined, set: RunChangeSet): string =>
  step?.summary?.trim() || (set.stepId ? 'A step of this run' : 'Work outside any step');

/** The run's file changes, step by step. Everyone sees what changed; administrators also see the fingerprints and what was held back. */
export function RunChanges({ runId }: { runId: string }) {
  const changes = useRunChanges(runId);
  const steps = useRunSteps(runId);
  const me = useMe();
  const admin = isAdmin(me.data);
  const stepById = useMemo(
    () => new Map((steps.data?.items ?? []).map((s) => [s.id as string, s])),
    [steps.data],
  );
  if (changes.isLoading)
    return (
      <div className="flex flex-col gap-3 px-4 md:px-7">
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
      </div>
    );
  if (changes.isError)
    return <LoadError error={changes.error} retry={() => void changes.refetch()} />;
  const groups = groupByStep(changes.data?.items ?? []);
  if (groups.length === 0)
    return (
      <EmptyState icon={<FileDiff className="size-8" aria-hidden />} title="No file changes yet">
        After each agent turn, the files that changed show up here, step by step.
      </EmptyState>
    );
  return (
    <div className="flex flex-col gap-4 px-4 pb-8 md:px-7">
      {groups.map((g) => {
        const step = g.stepId ? stepById.get(g.stepId) : undefined;
        const files = mergedFiles(g.sets);
        const omitted = g.sets.reduce((n, s) => n + s.omittedFiles, 0);
        return (
          <Card key={g.stepId ?? 'none'} className="p-4">
            <section aria-label={stepTitle(step, g.sets[0]!)}>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="m-0 font-serif text-lg font-normal">
                  {stepTitle(step, g.sets[0]!)}
                </h3>
                {(step?.agent.role ?? g.sets[0]!.agent.role) && (
                  <RoleChip role={(step?.agent.role ?? g.sets[0]!.agent.role)!} />
                )}
                {admin && g.sets.length > 1 && <Badge>{g.sets.length} turns</Badge>}
              </div>
              {g.sets.length > 1 ? (
                <p className="m-0 mt-1 mb-3 text-sm text-ink2">{summariseFiles(files, omitted)}</p>
              ) : (
                <div className="mb-2" />
              )}
              <div className="divide-y divide-line">
                {g.sets.map((s) => (
                  <TurnChanges key={s.id} runId={runId} set={s} admin={admin} />
                ))}
              </div>
            </section>
          </Card>
        );
      })}
    </div>
  );
}
