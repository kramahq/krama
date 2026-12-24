import { Textarea } from '@/components/ui/base/textarea';
import type { StudioDocument, StudioIssue } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useParams, useSearch } from '@tanstack/react-router';
import { ArrowLeft, CircleAlert, FileText, TriangleAlert } from 'lucide-react';
import { useId, useState } from 'react';
import {
  saveBlob,
  studioKeys,
  useStudioChanges,
  useStudioDocument,
  useStudioFile,
  type StudioChanges,
} from '@/api/studio';
import {
  BackLink,
  Button,
  Card,
  Notice,
  Page,
  PageHeader,
  Skeleton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { PACK_FILE, filesByFolder } from '@/lib/studio';
import { LoadError } from '../errors';

/** The problems that are about one file: the pack file holds everything that is not about another file. */
function issuesOf(document: StudioDocument, path: string): StudioIssue[] {
  const others = new Set(document.files.map((f) => f.path));
  return document.issues.filter((i) =>
    path === PACK_FILE
      ? !(i.target?.part === 'file' && others.has(i.path))
      : i.path === path || i.path.startsWith(`${path}:`),
  );
}

/** What a refused save said: the server's sentence, then each of its `errors[]`. */
function refusalLines(e: unknown): { title: string; lines: string[] } {
  if (e instanceof ApiError) {
    const errors = (e.problem as { errors?: { field?: string; message: string }[] } | undefined)
      ?.errors;
    return { title: e.message, lines: (errors ?? []).map((x) => x.message) };
  }
  return { title: e instanceof Error ? e.message : String(e), lines: [] };
}

function FileList({
  name,
  document,
  chosen,
  className,
}: {
  name: string;
  document: StudioDocument;
  chosen: string;
  className?: string;
}) {
  const groups = filesByFolder(document.files.map((f) => f.path));
  return (
    <nav aria-label="Files" className={cn('flex min-w-0 flex-col gap-4', className)}>
      {groups.map(([folder, paths]) => (
        <div key={folder || '.'} className="flex flex-col gap-1">
          {folder && <span className="measured px-1 text-xs break-all text-ink3">{folder}/</span>}
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {paths.map((p) => {
              const on = p === chosen;
              return (
                <li key={p}>
                  <Link
                    to="/studio/p/$name/file"
                    params={{ name }}
                    search={{ path: p }}
                    replace
                    aria-current={on ? 'page' : undefined}
                    className={cn(
                      'flex min-h-11 items-center gap-2 rounded-control border px-3 py-2 text-ink no-underline transition-colors duration-150',
                      on ? 'border-ink bg-hover' : 'border-line bg-raised hover:bg-hover',
                    )}
                  >
                    <FileText className="size-4 shrink-0 text-ink3" aria-hidden />
                    <span className="measured min-w-0 text-[13px] break-all">
                      {folder ? p.slice(folder.length + 1) : p}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function FileIssues({ issues }: { issues: StudioIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <section className="flex flex-col gap-2">
      <h2 className="m-0 text-sm font-medium">
        {issues.length === 1 ? '1 problem in this file' : `${issues.length} problems in this file`}
      </h2>
      <Card className="overflow-hidden">
        <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
          {issues.map((i, n) => (
            <li key={`${i.code}-${i.path}-${n}`} className="flex items-start gap-3 p-3">
              {i.severity === 'error' ? (
                <CircleAlert className="mt-0.5 size-4 shrink-0 text-bad" aria-label="Error" />
              ) : (
                <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-label="Warning" />
              )}
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="text-sm break-words">{i.message}</span>
                {i.fix && <span className="text-[13px] break-words text-ink2">{i.fix}</span>}
                <span className="measured text-xs break-all text-ink3">{i.path}</span>
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </section>
  );
}

const blockClass =
  'measured scroll-thin m-0 max-h-[70dvh] min-h-48 w-full min-w-0 overflow-auto panel p-4 text-xs leading-5 whitespace-pre';

function FileContent({
  name,
  document,
  path,
  changes,
}: {
  name: string;
  document: StudioDocument;
  path: string;
  changes: StudioChanges;
}) {
  const id = useId();
  const toast = useToast();
  const qc = useQueryClient();
  const isPack = path === PACK_FILE;
  const file = useStudioFile(name, isPack ? undefined : path);
  const [editing, setEditing] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<{ title: string; lines: string[] }>();
  /** The save went through, and left this file with a problem that stops the pack: what it is. */
  const [brokenBy, setBrokenBy] = useState<string>();
  const text = isPack ? document.text : file.data?.content;
  const known = isPack || document.files.some((f) => f.path === path);

  const save = async () => {
    if (editing === undefined) return;
    setSaving(true);
    setRefused(undefined);
    try {
      // `.then` (not a bare await) tells the queue this page shows a refusal itself, so it does not toast it too.
      const r = await changes
        .send(
          isPack ? { op: 'writePack', text: editing } : { op: 'writeFile', path, content: editing },
        )
        .then((x) => x);
      if (!isPack) await qc.invalidateQueries({ queryKey: studioKeys.file(name, path) });
      setEditing(undefined);
      const broken = issuesOf(r.document, path).filter((i) => i.severity === 'error');
      setBrokenBy(broken[0]?.message);
      if (broken.length === 0) toast.ok(`${path} is saved`);
    } catch (e) {
      setRefused(refusalLines(e));
    } finally {
      setSaving(false);
    }
  };

  let body;
  if (!known)
    body = (
      <Notice tone="bad" title="This pack has no such file">
        <span className="measured break-all">{path}</span>
      </Notice>
    );
  else if (!isPack && file.isPending) body = <Skeleton className="h-96 rounded-card" />;
  else if (!isPack && file.isError)
    body = (
      <Notice
        tone="bad"
        title="The file could not be read"
        action={
          <Button size="sm" className="pointer-coarse:h-11" onClick={() => void file.refetch()}>
            Try again
          </Button>
        }
      >
        {file.error.message}
      </Notice>
    );
  else if (!isPack && file.data?.binary)
    body = <Notice>This file is not text, so it is not shown here.</Notice>;
  else if (editing !== undefined)
    body = (
      <div className="flex flex-col gap-3">
        {refused && (
          <Notice tone="bad" title="This was not saved">
            <span className="block break-words">{refused.title}</span>
            {refused.lines.length > 0 && (
              <ul className="m-0 flex list-disc flex-col gap-0.5 pt-1 pl-5">
                {refused.lines.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
            )}
          </Notice>
        )}
        <label htmlFor={`${id}-text`} className="sr-only">
          {path}
        </label>
        <Textarea
          id={`${id}-text`}
          className={cn(blockClass, 'h-[70dvh] resize-y')}
          wrap="off"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          value={editing}
          onChange={(e) => setEditing(e.target.value)}
        />
      </div>
    );
  else
    body = (
      <>
        {file.data?.truncated && (
          <Notice>This file is too long to show whole; the end is cut.</Notice>
        )}
        {brokenBy && (
          <Notice
            tone="bad"
            title={
              isPack
                ? 'Saved, but the pack cannot be read like this'
                : 'Saved, but this file has a problem'
            }
          >
            {brokenBy} The pack cannot be tried or published until this is fixed. Edit the file
            again, or undo the save on the Changes tab.
          </Notice>
        )}
        <pre className={blockClass} tabIndex={0} aria-label={path}>
          {text}
        </pre>
      </>
    );

  const editable =
    document.editable &&
    known &&
    (isPack || (file.data && !file.data.binary && !file.data.truncated));
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 className="measured m-0 min-w-0 text-[13px] font-normal break-all text-ink2">{path}</h2>
        <div className="flex items-center gap-2">
          {editing !== undefined ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                className="pointer-coarse:h-11"
                disabled={saving}
                onClick={() => {
                  setEditing(undefined);
                  setRefused(undefined);
                }}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                className="pointer-coarse:h-11"
                busy={saving}
                onClick={() => void save()}
              >
                Save
              </Button>
            </>
          ) : (
            <>
              {isPack && (
                <Button
                  size="sm"
                  className="pointer-coarse:h-11"
                  onClick={() =>
                    saveBlob(new Blob([document.text], { type: 'text/yaml' }), PACK_FILE)
                  }
                >
                  Download
                </Button>
              )}
              {editable && (
                <Button
                  size="sm"
                  className="pointer-coarse:h-11"
                  onClick={() => setEditing(text ?? '')}
                >
                  Edit
                </Button>
              )}
            </>
          )}
        </div>
      </div>
      {body}
      <FileIssues issues={issuesOf(document, path)} />
    </div>
  );
}

/** The pack file and the files beside it (UI-SPEC 6.4). The file shown is `?path=`; the pack file by default. */
export function StudioFilePage() {
  const { name } = useParams({ from: '/studio/p/$name/file' });
  const search = useSearch({ from: '/studio/p/$name/file' });
  const changes = useStudioChanges(name);
  const doc = useStudioDocument(name);
  const chosen = search.path ?? PACK_FILE;
  // Below lg one pane at a time: the list until a file is chosen, then the file.
  const showing = search.path !== undefined;

  return (
    <Page>
      <PageHeader
        title="Pack file"
        sub="Exactly what runs. Everything the Studio changes is written here; what it has no control for is left as it was written."
        back={
          <BackLink>
            <Link to="/studio/p/$name" params={{ name }}>
              {name}
            </Link>
          </BackLink>
        }
      />
      {doc.isError ? (
        <LoadError error={doc.error} retry={() => void doc.refetch()} />
      ) : !doc.data ? (
        <div className="grid gap-6 lg:grid-cols-[280px_minmax(0,1fr)]" aria-busy="true">
          <div className="flex flex-col gap-2">
            <Skeleton className="h-11 rounded-control" />
            <Skeleton className="h-11 rounded-control" />
          </div>
          <Skeleton className="h-96 rounded-card max-lg:hidden" />
        </div>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[280px_minmax(0,1fr)] lg:items-start">
          <FileList
            name={name}
            document={doc.data}
            chosen={chosen}
            className={cn(showing && 'max-lg:hidden', 'lg:sticky lg:top-6')}
          />
          <div className={cn('flex min-w-0 flex-col gap-3', !showing && 'max-lg:hidden')}>
            <Link
              to="/studio/p/$name/file"
              params={{ name }}
              search={{}}
              replace
              className="-ml-1 inline-flex min-h-11 items-center gap-1.5 self-start rounded-control px-1 text-[13px] text-ink2 no-underline hover:text-ink lg:hidden"
            >
              <ArrowLeft className="size-3.5 text-ink3" aria-hidden />
              Files
            </Link>
            <FileContent
              key={chosen}
              name={name}
              document={doc.data}
              path={chosen}
              changes={changes}
            />
          </div>
        </div>
      )}
    </Page>
  );
}
