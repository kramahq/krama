import { useQuery } from '@tanstack/react-query';
import { ApiError } from '@kramahq/sdk';
import { ChevronDown, ChevronRight, File, Folder, FolderOpen } from 'lucide-react';
import { useState } from 'react';
import { api } from '@/api/client';
import { formatBytes } from '@/lib/attachments';
import { cn } from '@/lib/cn';
import { useWorkspaces, useWorkspaceTree, workspaceRef, type FileRef } from '@/lib/run-files';
import { FileViewer } from './file-viewer';
import { Button, Card, Disclosure, EmptyState, Notice, Segmented, Skeleton } from './ui/primitives';

const unreachable = (e: Error): string =>
  e instanceof ApiError && e.status === 501
    ? 'This server cannot browse workspaces.'
    : e instanceof ApiError && e.status === 503
      ? 'The machine that holds these files cannot be reached right now. Try again when it is online.'
      : e.message;

function Dir({
  runId,
  wid,
  path,
  depth,
  selected,
  onPick,
}: {
  runId: string;
  wid: string;
  path: string;
  depth: number;
  selected: string | undefined;
  onPick: (f: FileRef) => void;
}) {
  const tree = useWorkspaceTree(runId, wid, path);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  if (tree.isPending) return <Skeleton className="mx-3 my-2 h-6" />;
  if (tree.isError)
    return <p className="m-0 px-3 py-2 text-[13px] text-bad">{unreachable(tree.error)}</p>;
  if (tree.data.items.length === 0)
    return (
      <p className="m-0 px-3 py-2 text-[13px] text-ink3">
        {depth === 0 ? 'This workspace is empty.' : 'Empty folder.'}
      </p>
    );
  const toggle = (p: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (!next.delete(p)) next.add(p);
      return next;
    });
  const row =
    'relative flex w-full items-center gap-1.5 py-2 pr-3 text-left text-sm transition-colors duration-150 hover:bg-hover pointer-coarse:py-3';
  return (
    <ul className="m-0 list-none p-0">
      {tree.data.items.map((e) => {
        const pad = { paddingLeft: `${0.75 + depth}rem` };
        if (e.type === 'dir') {
          const isOpen = open.has(e.path);
          const Chevron = isOpen ? ChevronDown : ChevronRight;
          const Icon = isOpen ? FolderOpen : Folder;
          return (
            <li key={e.path}>
              <button
                type="button"
                className={row}
                style={pad}
                aria-expanded={isOpen}
                onClick={() => toggle(e.path)}
              >
                <Chevron className="size-3.5 text-ink3" aria-hidden />
                <Icon className="size-4 text-ink3" aria-hidden />
                <span className="min-w-0 truncate">{e.name}</span>
              </button>
              {isOpen && (
                <Dir
                  runId={runId}
                  wid={wid}
                  path={e.path}
                  depth={depth + 1}
                  selected={selected}
                  onPick={onPick}
                />
              )}
            </li>
          );
        }
        return (
          <li key={e.path}>
            <button
              type="button"
              className={cn(
                row,
                selected === e.path &&
                  'bg-hover font-medium before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-ink',
              )}
              style={pad}
              aria-current={selected === e.path ? 'true' : undefined}
              onClick={() => onPick(workspaceRef(wid, e.path, e.size))}
            >
              <span className="size-3.5" aria-hidden />
              <File className="size-4 shrink-0 text-ink3" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{e.name}</span>
              {e.size !== undefined && (
                <span className="measured shrink-0 text-xs text-ink3">{formatBytes(e.size)}</span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Branch, changed files and the diff, for a workspace that is a git repository. Silent for one that is not. */
function GitState({ runId, wid }: { runId: string; wid: string }) {
  const [show, setShow] = useState(false);
  const status = useQuery({
    queryKey: ['run-git-status', runId, wid] as const,
    queryFn: ({ signal }) => api.api.getWorkspaceGitStatus({ params: { id: runId, wid }, signal }),
    retry: false,
  });
  const diff = useQuery({
    queryKey: ['run-git-diff', runId, wid] as const,
    queryFn: ({ signal }) => api.api.getWorkspaceDiff({ params: { id: runId, wid }, signal }),
    enabled: show,
    retry: false,
  });
  const files = status.data?.files ?? [];
  if (!status.data || (!status.data.branch && files.length === 0)) return null;
  const summary = [
    status.data.branch,
    files.length === 0 ? 'no uncommitted changes' : `${files.length} changed`,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <Card className="px-4 py-1">
      {/* The diff is fetched only once someone opens this. */}
      <Disclosure title="Git" summary={summary} open={show} onOpenChange={setShow}>
        <div className="flex flex-col gap-3 pb-3">
          <p className="m-0 text-[13px] text-ink2">
            {status.data.branch && (
              <>
                On <span className="measured">{status.data.branch}</span>,{' '}
              </>
            )}
            {files.length === 0 ? 'no uncommitted changes' : `${files.length} changed`}
          </p>
          {files.length > 0 && (
            <ul className="measured m-0 flex list-none flex-col gap-0.5 p-0 text-xs">
              {files.map((f) => (
                <li key={f.path} className="flex gap-3">
                  <span className="w-20 shrink-0 text-ink3">{f.status}</span>
                  <span className="min-w-0 break-all">{f.path}</span>
                </li>
              ))}
            </ul>
          )}
          {diff.isError && <p className="m-0 text-[13px] text-bad">{diff.error.message}</p>}
          {diff.data?.diff && (
            <pre className="measured scroll-thin m-0 max-h-96 overflow-auto rounded-control bg-sunk p-3 text-xs leading-5">
              {diff.data.diff}
            </pre>
          )}
        </div>
      </Disclosure>
    </Card>
  );
}

/** The files the agents work on, as they are now: a tree to browse and the same viewer as Artifacts. */
export function RunWorkspace({ runId }: { runId: string }) {
  const list = useWorkspaces(runId);
  const [chosen, setChosen] = useState<string | undefined>(undefined);
  const [file, setFile] = useState<FileRef | undefined>(undefined);
  if (list.isPending)
    return (
      <div className="grid gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <Skeleton className="h-40 rounded-card" />
        <Skeleton className="h-80 rounded-card" />
      </div>
    );
  if (list.isError)
    return (
      <Notice
        tone="bad"
        title="The workspace cannot be shown"
        action={
          <Button size="sm" onClick={() => void list.refetch()}>
            Try again
          </Button>
        }
      >
        {unreachable(list.error)}
      </Notice>
    );
  const items = list.data.items;
  if (items.length === 0)
    return (
      <Card>
        <EmptyState title="No workspace" icon={<Folder aria-hidden />}>
          This run has no files on disk. A workspace appears once an agent starts working
        </EmptyState>
      </Card>
    );
  const ws = items.find((w) => w.id === chosen) ?? items[0]!;
  return (
    <div className="flex flex-col gap-4">
      {items.length > 1 && (
        <Segmented
          label="Workspace"
          value={ws.id}
          className="self-start"
          onChange={(id) => {
            setChosen(id);
            setFile(undefined);
          }}
          options={items.map((w) => ({
            value: w.id,
            label: w.mode === 'shared' ? 'Shared' : w.agents.join(', ') || w.id,
          }))}
        />
      )}
      <div className="grid gap-4 lg:grid-cols-[18rem_minmax(0,1fr)] lg:items-start">
        <div className="flex min-w-0 flex-col gap-3">
          <Card className="scroll-thin max-h-64 overflow-hidden overflow-y-auto py-1 lg:max-h-[70vh]">
            <Dir
              key={ws.id}
              runId={runId}
              wid={ws.id}
              path=""
              depth={0}
              selected={file?.kind === 'workspace' ? file.path : undefined}
              onPick={setFile}
            />
          </Card>
          <Disclosure
            title="Details"
            summary={ws.mode === 'shared' ? 'Shared by all agents' : 'Private to one agent'}
          >
            <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[13px] text-ink2">
              <dt className="text-ink3">Kind</dt>
              <dd className="m-0">
                {ws.mode === 'shared' ? 'shared by all agents' : 'private to one agent'}
              </dd>
              <dt className="text-ink3">Location</dt>
              <dd className="measured m-0 break-all">{ws.path}</dd>
            </dl>
          </Disclosure>
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <GitState runId={runId} wid={ws.id} />
          {file ? (
            <FileViewer key={file.key} runId={runId} file={file} />
          ) : (
            <Card>
              <EmptyState title="No file open" icon={<File aria-hidden />}>
                Choose a file in the list to read it here
              </EmptyState>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
