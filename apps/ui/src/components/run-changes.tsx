import type { ChangedFile, RunChangeSet } from '@kramahq/contract';
import { ChevronDown, ChevronRight, FileDiff } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useActivity } from '@/api/live';
import { useChangeContent, useMe, useRunChanges, useRunSteps } from '@/api/queries';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Notice,
  RoleChip,
  Skeleton,
} from '@/components/ui/primitives';
import { formatBytes } from '@/lib/attachments';
import {
  CHANGE_LABEL,
  bytesText,
  changeWriters,
  changeTitle,
  turnSpan,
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
import { isAdmin } from '@/lib/roles';

/** The administrator's facts about a file or a turn: a label column and a value column. */
const FACTS =
  'm-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13px] text-ink2 [&_dt]:pt-px';

const TONE: Record<ChangedFile['change'], 'ok' | 'info' | 'bad' | 'neutral'> = {
  added: 'ok',
  modified: 'info',
  deleted: 'bad',
  renamed: 'neutral',
};

/** Who wrote something, as chips. Nothing when nobody is known. */
function WriterChips({ roles }: { roles: readonly string[] | undefined }) {
  if (!roles?.length) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1" data-testid="writers">
      <span className="sr-only">Written by </span>
      {roles.map((role, i) => (
        <span key={role} className="contents">
          {i > 0 && <span className="sr-only">, </span>}
          <RoleChip role={role} />
        </span>
      ))}
    </span>
  );
}

/** The lines of a diff, coloured, with the sign in words for a screen reader. */
function DiffView({ text }: { text: string }) {
  const lines = diffLines(text);
  if (lines.length === 0) return <p className="m-0 text-sm text-ink3">Nothing to show.</p>;
  return (
    <pre
      className="measured scroll-thin m-0 max-h-96 overflow-x-auto overflow-y-auto rounded-control bg-sunk py-3 text-xs leading-5"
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
            l.kind === 'meta' && 'text-ink3',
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
      <p className="m-0 text-sm text-bad">Could not load what changed. Try again in a moment</p>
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
  writers,
  admin,
}: {
  runId: string;
  set: RunChangeSet;
  file: ChangedFile;
  writers: readonly string[] | undefined;
  admin: boolean;
}) {
  const [open, setOpen] = useState(false);
  const uploaded = !!file.body;
  return (
    <li className="py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Badge tone={TONE[file.change]}>{CHANGE_LABEL[file.change]}</Badge>
        <span className="flex min-w-0 basis-full flex-wrap items-center gap-x-2 gap-y-1 sm:flex-1 sm:basis-0">
          <span className="measured min-w-0 text-[13px] break-all">{file.path}</span>
          <WriterChips roles={writers} />
        </span>
        {admin && (
          <span className="flex flex-wrap items-center gap-2 text-xs text-ink3">
            {file.size !== undefined && <span className="measured">{formatBytes(file.size)}</span>}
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
        <dl className={cn(FACTS, 'mt-2')}>
          {file.from && (
            <>
              <dt className="label">Moved from</dt>
              <dd className="measured m-0 break-all">{file.from}</dd>
            </>
          )}
          {file.sha256 && (
            <>
              <dt className="label">SHA-256</dt>
              <dd className="measured m-0 break-all">{file.sha256}</dd>
            </>
          )}
          {file.previousSha256 && (
            <>
              <dt className="label">Before</dt>
              <dd className="measured m-0 break-all">
                {file.previousSha256}
                {file.previousSize !== undefined && ` (${formatBytes(file.previousSize)})`}
              </dd>
            </>
          )}
          {file.omitted && (
            <>
              <dt className="label">Not uploaded</dt>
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
function TurnChanges({
  runId,
  set,
  writers,
  admin,
}: {
  runId: string;
  set: RunChangeSet;
  writers: Map<string, string[]> | undefined;
  admin: boolean;
}) {
  const [open, setOpen] = useState(false);
  const heldBack = hashOnly(set);
  return (
    <div className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="m-0 min-w-0 basis-full text-sm [overflow-wrap:anywhere] sm:flex-1 sm:basis-0">
          {summariseFiles(set.files, set.omittedFiles)}
        </p>
        <span className="text-[13px] text-ink3" title={new Date(set.at).toLocaleString()}>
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
          <ul className="m-0 list-none divide-y divide-line p-0">
            {set.files.map((f) => (
              <FileRow
                key={f.path}
                runId={runId}
                set={set}
                file={f}
                writers={writers?.get(f.path)}
                admin={admin}
              />
            ))}
          </ul>
          {set.omittedFiles > 0 && (
            <p className="m-0 mt-2 text-[13px] text-ink3">
              {set.omittedFiles} more {set.omittedFiles === 1 ? 'file' : 'files'} changed than are
              listed here.
            </p>
          )}
          {admin && (
            <dl className={cn(FACTS, 'mt-3 rounded-control bg-sunk p-3')}>
              <dt className="label">Turn</dt>
              <dd className="measured m-0 break-all">{set.turn.turnId}</dd>
              <dt className="label">Ran</dt>
              <dd className="m-0">
                {clockTime(set.turn.startedAt)} to {clockTime(set.turn.endedAt)}
                {set.turn.state && `, ended as ${set.turn.state}`} (
                {set.turn.endedBy.replace(/_/g, ' ')})
              </dd>
              <dt className="label">Found by</dt>
              <dd className="m-0">
                {set.method === 'git'
                  ? 'git (files ignored by git are not included)'
                  : 'comparing the folder'}
                {set.git?.before &&
                  set.git.after &&
                  set.git.before !== set.git.after &&
                  ', with new commits'}
              </dd>
              <dt className="label">Upload limit</dt>
              <dd className="m-0">{bytesText(set.limits.maxFileBytes)} per file</dd>
              <dt className="label">Fingerprint only</dt>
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
                  <dt className="label">Diff</dt>
                  <dd className="m-0">
                    {formatBytes(set.patch.size)}
                    {set.patch.truncated && ', cut at the runner’s limit'}
                  </dd>
                </>
              )}
              {set.runnerId && (
                <>
                  <dt className="label">Machine</dt>
                  <dd className="measured m-0 break-all">{set.runnerId}</dd>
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

/** A name for a group a person recognises: the step's own summary, else what the turns changed. */
const stepTitle = (step: StepInfo | undefined, sets: readonly RunChangeSet[]): string =>
  step?.summary?.trim() ||
  (sets[0]!.stepId
    ? 'A step of this run'
    : changeTitle(
        mergedFiles(sets),
        sets.reduce((n, s) => n + s.omittedFiles, 0),
      ));

/** The run's file changes, step by step. Everyone sees what changed; administrators also see the fingerprints and what was held back. */
export function RunChanges({ runId }: { runId: string }) {
  const changes = useRunChanges(runId);
  const steps = useRunSteps(runId);
  const me = useMe();
  const admin = isAdmin(me.data?.roles);
  const { items: activity } = useActivity(runId);
  const writers = useMemo(
    () => new Map((changes.data?.items ?? []).map((s) => [s.id, changeWriters(activity, s)])),
    [changes.data, activity],
  );
  const stepById = useMemo(
    () => new Map((steps.data?.items ?? []).map((s) => [s.id as string, s])),
    [steps.data],
  );
  if (changes.isLoading)
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-28 rounded-card" />
        <Skeleton className="h-28 rounded-card" />
      </div>
    );
  if (changes.isError)
    return (
      <Notice
        tone="bad"
        title="The changes did not load"
        action={
          <Button size="sm" onClick={() => void changes.refetch()}>
            Try again
          </Button>
        }
      >
        {changes.error.message}
      </Notice>
    );
  const groups = groupByStep(changes.data?.items ?? []);
  if (groups.length === 0)
    return (
      <Card>
        <EmptyState icon={<FileDiff aria-hidden />} title="No file changes yet">
          After each agent turn, the files that changed show up here, step by step
        </EmptyState>
      </Card>
    );
  return (
    <div className="flex flex-col gap-6">
      {groups.map((g) => {
        const step = g.stepId ? stepById.get(g.stepId) : undefined;
        const files = mergedFiles(g.sets);
        const omitted = g.sets.reduce((n, s) => n + s.omittedFiles, 0);
        const involved = [...new Set(g.sets.flatMap((s) => writers.get(s.id)?.roles ?? []))];
        // An agent is named only when the record says which one. Once the writers are known, the lead's own chip says nothing more.
        const recorded = step?.agent.role ?? g.sets[0]!.agent.role;
        const roles =
          recorded && !(involved.length && recorded === 'orchestrator')
            ? [...new Set([recorded, ...involved])]
            : involved;
        return (
          <section
            key={g.stepId ?? g.sets[0]!.id}
            aria-label={stepTitle(step, g.sets)}
            className="flex flex-col gap-3"
          >
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="m-0 text-base font-medium [overflow-wrap:anywhere]">
                  {stepTitle(step, g.sets)}
                </h3>
                {roles.length > 0 && (
                  <span className="inline-flex flex-wrap items-center gap-1">
                    {roles.map((role) => (
                      <RoleChip key={role} role={role} />
                    ))}
                  </span>
                )}
                {admin && g.sets.length > 1 && <Badge>{g.sets.length} turns</Badge>}
              </div>
              {!g.stepId && turnSpan(g.sets) && (
                <p className="m-0 text-[13px] text-ink3">{turnSpan(g.sets)}</p>
              )}
              {g.sets.length > 1 && (
                <p className="m-0 text-[13px] text-ink2">{summariseFiles(files, omitted)}</p>
              )}
            </div>
            <Card className="flex flex-col divide-y divide-line">
              {g.sets.map((s) => (
                <TurnChanges
                  key={s.id}
                  runId={runId}
                  set={s}
                  writers={writers.get(s.id)?.byPath}
                  admin={admin}
                />
              ))}
            </Card>
          </section>
        );
      })}
    </div>
  );
}
