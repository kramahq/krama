import type { StudioHistory, StudioSave, StudioVersion } from '@kramahq/contract';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import {
  useRollbackStudioPack,
  useStudioDiff,
  useStudioHistory,
  useUndoStudioChanges,
} from '@/api/studio';
import { ConfirmDialog, Menu, type MenuItem } from '@/components/ui/overlay';
import { Badge, Button, Card, Notice, Section, Skeleton } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { relativeTime } from '@/lib/format';
import { comparedWords } from '@/lib/studio';
import { ChangeList } from './change-list';
import { PermissionList } from './permission-list';
import type { StudioTabProps } from './types';

/** "Ann, 12 min. ago", with a badge before the name when an agent made it. */
function ByLine({ by, at }: { by: StudioSave['by']; at: string }) {
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink3">
      {by.kind === 'agent' && <Badge tone="info">Agent</Badge>}
      <span>
        {by.name}, {relativeTime(at)}
      </span>
    </span>
  );
}

function RowsSkeleton() {
  return (
    <div className="flex flex-col gap-2" aria-busy="true">
      <Skeleton className="h-14 rounded-card" />
      <Skeleton className="h-14 rounded-card" />
    </div>
  );
}

/** What changed: since the version published, or between the two states named in the address. */
function WhatChanged({ name, pack, from, to }: StudioTabProps & { from?: string; to?: string }) {
  const navigate = useNavigate();
  const diff = useStudioDiff(name, from, to);
  const latest = pack.latest?.number;
  const comparing = from !== undefined || to !== undefined;
  const title = comparing
    ? comparedWords(from, to)
    : latest
      ? `Since version ${latest}`
      : 'In this pack so far';
  const empty = comparing
    ? 'The two are the same.'
    : latest
      ? `Nothing has changed since version ${latest}.`
      : 'Nothing is in this pack yet.';
  const backToDraft = () =>
    void navigate({
      to: '/studio/p/$name',
      params: { name },
      search: { tab: 'changes' },
      replace: true,
    });

  return (
    <Section
      title={title}
      {...(comparing
        ? {
            action: (
              <Button
                variant="ghost"
                size="sm"
                className="pointer-coarse:h-11"
                onClick={backToDraft}
              >
                {latest ? `Show changes since version ${latest}` : 'Show the work in progress'}
              </Button>
            ),
          }
        : {})}
    >
      {diff.isPending ? (
        <RowsSkeleton />
      ) : diff.isError ? (
        <Notice
          tone="bad"
          title="What changed could not be read"
          action={
            <Button size="sm" className="pointer-coarse:h-11" onClick={() => void diff.refetch()}>
              Try again
            </Button>
          }
        >
          {diff.error.message}
        </Notice>
      ) : (
        <>
          {diff.data.newPermissions.length > 0 && (
            <Notice tone="warn" title="Publishing this asks for new access:">
              <div className="pt-2">
                <PermissionList permissions={diff.data.newPermissions} inset />
              </div>
            </Notice>
          )}
          <ChangeList diff={diff.data} empty={empty} details />
        </>
      )}
    </Section>
  );
}

function Saves({ name, saves, mayEdit }: { name: string; saves: StudioSave[]; mayEdit: boolean }) {
  const toast = useToast();
  const undo = useUndoStudioChanges(name);
  const [asking, setAsking] = useState<StudioSave>();
  const goBack = (to: StudioSave, words: string) =>
    undo.mutate(to.id, {
      onSuccess: () => {
        setAsking(undefined);
        toast.ok(words);
      },
      onError: (e) => {
        setAsking(undefined);
        toast.error('The draft did not go back', e.message);
      },
    });

  return (
    <Section title="Saves" sub="Newest first. Each change you make is saved as it happens.">
      <Card className="overflow-hidden">
        <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
          {saves.map((s, i) => {
            const before = saves[i + 1];
            return (
              <li key={s.id} className="flex items-start gap-3 px-3 py-3 md:px-4">
                <div className="flex min-w-0 flex-1 flex-col gap-1 pt-0.5">
                  <span className="text-sm break-words">{s.message}</span>
                  <ByLine by={s.by} at={s.at} />
                </div>
                {mayEdit && i === 0 && before && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="pointer-coarse:h-11"
                    busy={undo.isPending && !asking}
                    onClick={() => goBack(before, `Undone: ${s.message}`)}
                  >
                    Undo
                  </Button>
                )}
                {mayEdit && i > 0 && (
                  <Menu
                    label={`More for the save “${s.message}”`}
                    items={[{ label: 'Go back to here', onSelect: () => setAsking(s) }]}
                  />
                )}
              </li>
            );
          })}
        </ul>
      </Card>
      <ConfirmDialog
        open={asking !== undefined}
        title="Go back to this save?"
        confirmLabel="Go back"
        tone="primary"
        busy={undo.isPending}
        onCancel={() => setAsking(undefined)}
        onConfirm={() => asking && goBack(asking, 'The draft went back to that save')}
      >
        The draft becomes what it was after “{asking?.message}”. The changes made since are undone,
        and stay in this list.
      </ConfirmDialog>
    </Section>
  );
}

function Versions({
  name,
  versions,
  mayPublish,
}: {
  name: string;
  versions: StudioVersion[];
  mayPublish: boolean;
}) {
  const toast = useToast();
  const navigate = useNavigate();
  const rollback = useRollbackStudioPack(name);
  const [asking, setAsking] = useState<StudioVersion>();
  const sorted = [...versions].sort((a, b) => b.number - a.number);

  const read = (v: StudioVersion) => {
    void navigate({
      to: '/studio/p/$name',
      params: { name },
      // A number, so the address reads `from=1` (the route takes it back as a string).
      search: { tab: 'changes', from: v.number as unknown as string, to: 'draft' },
      replace: true,
    });
    window.scrollTo({ top: 0 });
  };
  const goBack = (v: StudioVersion) =>
    rollback.mutate(
      { to: v.number },
      {
        onSuccess: (r) => {
          setAsking(undefined);
          if (r.inUse)
            toast.ok(
              `Went back to version ${v.number}`,
              `Version ${r.version.number} holds what version ${v.number} held, and is in use.`,
            );
          else
            toast.ok(
              `Version ${r.version.number} is published`,
              'It is not in use yet: it asks for access someone has to allow.',
            );
        },
        onError: (e) => {
          setAsking(undefined);
          toast.error(`It did not go back to version ${v.number}`, e.message);
        },
      },
    );

  return (
    <Section
      title="Versions"
      sub={
        !mayPublish && versions.length > 0
          ? 'Going back and publishing take a person who may publish.'
          : undefined
      }
    >
      {sorted.length === 0 ? (
        <p className="m-0 text-sm text-ink3">
          Nothing is published yet. Publishing makes version 1.
        </p>
      ) : (
        <Card className="overflow-hidden">
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
            {sorted.map((v) => {
              const items: MenuItem[] = [
                { label: 'Read this version', onSelect: () => read(v) },
                ...(mayPublish && !v.inUse
                  ? [{ label: 'Go back to this version', onSelect: () => setAsking(v) }]
                  : []),
                ...(mayPublish && v.latest && !v.inUse
                  ? [
                      {
                        label: 'Put into use',
                        onSelect: () =>
                          void navigate({ to: '/studio/p/$name/publish', params: { name } }),
                      },
                    ]
                  : []),
              ];
              return (
                <li key={v.number} className="flex items-start gap-3 px-3 py-3 md:px-4">
                  <div className="flex min-w-0 flex-1 flex-col gap-1 pt-0.5">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">
                        Version <span className="measured">{v.number}</span>
                      </span>
                      {v.inUse && <Badge tone="ok">In use</Badge>}
                      {v.latest && <Badge>Latest</Badge>}
                    </span>
                    {v.note && <span className="text-sm break-words text-ink2">{v.note}</span>}
                    <ByLine by={v.by} at={v.at} />
                  </div>
                  <Menu label={`More for version ${v.number}`} items={items} />
                </li>
              );
            })}
          </ul>
        </Card>
      )}
      <ConfirmDialog
        open={asking !== undefined}
        title={`Go back to version ${asking?.number ?? ''}?`}
        confirmLabel={`Go back to version ${asking?.number ?? ''}`}
        tone="primary"
        busy={rollback.isPending}
        onCancel={() => setAsking(undefined)}
        onConfirm={() => asking && goBack(asking)}
      >
        A new version is published with what version {asking?.number} held, and runs started from
        now on use it. Runs that are going keep the version they started with. Your work in progress
        is not touched.
      </ConfirmDialog>
    </Section>
  );
}

function History({
  name,
  history,
  props,
}: {
  name: string;
  history: StudioHistory;
  props: StudioTabProps;
}) {
  const { may } = props.options;
  return (
    <>
      {history.saves.length > 0 && <Saves name={name} saves={history.saves} mayEdit={may.edit} />}
      <Versions name={name} versions={history.versions} mayPublish={may.publish} />
    </>
  );
}

/**
 * The Changes tab (UI-SPEC 5.3): what changed since the last version (`ChangeList`), the saves, and the versions. A
 * version is read by comparing it with the draft: the `from` and `to` of the address.
 */
export function ChangesTab(props: StudioTabProps) {
  const { name } = props;
  const search = useSearch({ from: '/studio/p/$name' });
  const history = useStudioHistory(name);
  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <WhatChanged
        {...props}
        {...(search.from !== undefined ? { from: search.from } : {})}
        {...(search.to !== undefined ? { to: search.to } : {})}
      />
      {history.isPending ? (
        <RowsSkeleton />
      ) : history.isError ? (
        <Notice
          tone="bad"
          title="The saves and versions could not be read"
          action={
            <Button
              size="sm"
              className="pointer-coarse:h-11"
              onClick={() => void history.refetch()}
            >
              Try again
            </Button>
          }
        >
          {history.error.message}
        </Notice>
      ) : (
        <History name={name} history={history.data} props={props} />
      )}
    </div>
  );
}
