import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { StudioOptions, StudioPack } from '@kramahq/contract';
import { useId, useState } from 'react';
import {
  downloadStudioPack,
  useDeleteStudioPack,
  useDiscardStudioDraft,
  useStudioChanges,
  useStudioDiff,
  useStudioDocument,
  useStudioOptions,
  useStudioPack,
  type StudioChanges,
} from '@/api/studio';
import { GitHomePushLine } from '@/components/git-home-push';
import { PushDialog } from '@/components/studio/push-dialog';
import { ChangesTab } from '@/components/studio/tab-changes';
import { CheckTab } from '@/components/studio/tab-check';
import { TeamTab } from '@/components/studio/tab-team';
import { WorkTab } from '@/components/studio/tab-work';
import type { StudioTab, StudioTabProps } from '@/components/studio/types';
import { ConfirmDialog, Dialog, Menu, type MenuItem } from '@/components/ui/overlay';
import {
  BackLink,
  Badge,
  Button,
  Field,
  Notice,
  Page,
  PageHeader,
  Skeleton,
  Tabs,
  buttonStyle,
} from '@/components/ui/primitives';
import { SaveState } from '@/components/ui/save-state';
import { useToast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { packStateWords, studioFieldErrors } from '@/lib/studio';
import { LoadError } from '../errors';

const back = (
  <BackLink>
    <Link to="/studio">Studio</Link>
  </BackLink>
);

/** Why there is nothing to publish, when there is not: the draft is what the latest version holds. */
function nothingToPublish(pack: StudioPack): string | undefined {
  if (pack.state === 'published' && pack.latest)
    return `Nothing has changed since version ${pack.latest.number}`;
  return undefined;
}

/** Change what the team is for (`describe`), in a small dialog. */
function DescribeDialog({
  open,
  onClose,
  description,
  changes,
}: {
  open: boolean;
  onClose: () => void;
  description: string;
  changes: StudioChanges;
}) {
  if (!open) return null;
  return <DescribeForm onClose={onClose} description={description} changes={changes} />;
}

function DescribeForm({
  onClose,
  description,
  changes,
}: {
  onClose: () => void;
  description: string;
  changes: StudioChanges;
}) {
  const id = useId();
  const [text, setText] = useState(description);
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string>();
  const empty = !text.trim();
  async function save() {
    setTried(true);
    if (busy || empty) return;
    if (text.trim() === description) return onClose();
    setBusy(true);
    setError(undefined);
    try {
      await changes.send({ op: 'describe', description: text.trim() });
      onClose();
    } catch (e) {
      const r = studioFieldErrors(e);
      setError(r.fields.description ?? r.other ?? Object.values(r.fields)[0]);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title="What is this team for?"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3 pb-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Field
          label="Description"
          htmlFor={`${id}-d`}
          hint="One or two sentences. It is shown wherever the pack is listed."
          error={error ?? (tried && empty ? 'Say in a sentence what the team is for' : undefined)}
        >
          <textarea
            id={`${id}-d`}
            rows={3}
            maxLength={2000}
            value={text}
            data-autofocus
            onChange={(e) => setText(e.target.value)}
            aria-invalid={!!error || (tried && empty)}
            className="w-full"
          />
        </Field>
      </form>
    </Dialog>
  );
}

/** The workspace's lesser actions, behind one button in the header (on a phone too). */
function PackMenu({
  name,
  pack,
  options,
  changes,
}: {
  name: string;
  pack: StudioPack;
  options: StudioOptions | undefined;
  changes: StudioChanges;
}) {
  const navigate = useNavigate();
  const toast = useToast();
  const discard = useDiscardStudioDraft(name);
  const remove = useDeleteStudioPack();
  const [asking, setAsking] = useState<'discard' | 'delete' | 'push'>();
  const [discarding, setDiscarding] = useState(false);
  // Only a pack that was published is listed to copy from; copying one that never was would start from nothing.
  const copyable = options?.packs.some((p) => p.packId === pack.packId);
  const saves = pack.draft?.saves ?? 0;

  const items: MenuItem[] = [
    {
      label: 'Pack file',
      onSelect: () => void navigate({ to: '/studio/p/$name/file', params: { name } }),
    },
    ...(copyable
      ? [
          {
            label: 'Make a copy',
            onSelect: () => void navigate({ to: '/studio/new', search: { from: pack.packId } }),
          },
        ]
      : []),
    {
      label: 'Take out as files',
      onSelect: () =>
        void downloadStudioPack(name).catch((e: unknown) =>
          toast.error(
            'The files were not taken out',
            e instanceof Error ? e.message : 'Try again.',
          ),
        ),
    },
    ...(options?.may.publish
      ? [{ label: 'Push to a git remote…', onSelect: () => setAsking('push') }]
      : []),
    ...(pack.state === 'changed'
      ? [
          {
            label: 'Discard work in progress',
            danger: true,
            onSelect: () => {
              discard.reset();
              setAsking('discard');
            },
          },
        ]
      : []),
    {
      label: 'Delete pack',
      danger: true,
      onSelect: () => {
        remove.reset();
        setAsking('delete');
      },
    },
  ];

  async function doDiscard() {
    setDiscarding(true);
    try {
      // What is still on its way would land after the discard: send it first, then throw it all away.
      await changes.flush();
      await discard.mutateAsync();
      toast.ok('Work in progress discarded');
      setAsking(undefined);
    } catch {
      // Shown in the dialog.
    } finally {
      setDiscarding(false);
    }
  }

  return (
    <>
      <Menu label={`More for ${name}`} items={items} />
      <ConfirmDialog
        open={asking === 'discard'}
        title={`Discard the work in progress on ${name}?`}
        confirmLabel="Discard changes"
        busy={discarding}
        onCancel={() => !discarding && setAsking(undefined)}
        onConfirm={() => void doDiscard()}
      >
        <div className="flex flex-col gap-3">
          <p className="m-0">
            The draft goes back to version {pack.latest?.number ?? 1}.{' '}
            {saves === 1
              ? 'The 1 save made since is thrown away.'
              : `The ${saves} saves made since are thrown away.`}
          </p>
          {discard.isError && <Notice tone="bad">{discard.error.message}</Notice>}
        </div>
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === 'delete'}
        title={`Delete ${name}?`}
        confirmLabel="Delete pack"
        busy={remove.isPending}
        onCancel={() => !remove.isPending && setAsking(undefined)}
        onConfirm={() =>
          remove.mutate(name, {
            onSuccess: () => {
              toast.ok('Pack deleted');
              setAsking(undefined);
              void navigate({ to: '/studio' });
            },
          })
        }
      >
        <div className="flex flex-col gap-3">
          <p className="m-0">
            The pack, its work in progress and its versions are deleted. A pack that runs start with
            cannot be deleted.
          </p>
          {remove.isError && <Notice tone="bad">{remove.error.message}</Notice>}
        </div>
      </ConfirmDialog>
      {options?.may.publish && (
        <PushDialog
          open={asking === 'push'}
          onClose={() => setAsking(undefined)}
          name={name}
          pack={pack}
          options={options}
        />
      )}
    </>
  );
}

/**
 * The pack workspace (UI-SPEC section 5): the header with where the pack stands and where the person's changes are, and
 * four tabs. The tabs are given the pack, the draft, the options and the change queue (`StudioTabProps`).
 */
export function StudioWorkspacePage() {
  const { name } = useParams({ from: '/studio/p/$name' });
  const search = useSearch({ from: '/studio/p/$name' });
  const navigate = useNavigate();
  const pack = useStudioPack(name);
  const document = useStudioDocument(name);
  const options = useStudioOptions();
  const diff = useStudioDiff(name);
  const changes = useStudioChanges(name);
  const [describing, setDescribing] = useState(false);
  const tab: StudioTab = search.tab ?? 'team';

  const failed = pack.error ?? document.error ?? options.error;
  if (failed)
    return (
      <Page>
        <PageHeader title={name} back={back} />
        <LoadError
          error={failed}
          retry={() => {
            void pack.refetch();
            void document.refetch();
            void options.refetch();
          }}
        />
      </Page>
    );

  const setTab = (t: StudioTab) =>
    void navigate({
      to: '/studio/p/$name',
      params: { name },
      search: t === 'team' ? {} : { tab: t },
      replace: true,
    });

  const state = pack.data ? packStateWords(pack.data) : undefined;
  const errors = document.data?.issues.filter((i) => i.severity === 'error').length ?? 0;
  const entries = diff.data?.entries.length ?? 0;
  const props: StudioTabProps | undefined =
    pack.data && document.data && options.data
      ? { name, pack: pack.data, document: document.data, options: options.data, changes }
      : undefined;
  const idle = pack.data ? nothingToPublish(pack.data) : undefined;
  const waiting = pack.data?.waiting;

  /** "Try it" and "Publish": in the header from a tablet up, a sticky row at the bottom on a phone. */
  const actions = (phone: boolean) =>
    pack.data ? (
      <>
        <Link
          to="/studio/p/$name/try"
          params={{ name }}
          className={buttonStyle({ size: phone ? 'lg' : 'md', className: cn(phone && 'flex-1') })}
        >
          Try it
        </Link>
        {idle ? (
          <Button
            size={phone ? 'lg' : 'md'}
            disabled
            className={cn(phone && 'flex-1')}
            aria-describedby={phone ? 'studio-publish-why-phone' : 'studio-publish-why'}
          >
            Publish
          </Button>
        ) : (
          <Link
            to="/studio/p/$name/publish"
            params={{ name }}
            className={buttonStyle({
              variant: 'primary',
              size: phone ? 'lg' : 'md',
              className: cn(phone && 'flex-1'),
            })}
          >
            Publish
          </Link>
        )}
      </>
    ) : null;

  return (
    <Page className="max-md:pb-0">
      <PageHeader
        back={
          // On a phone the menu sits at the end of the back link's row, beside nothing it could be mistaken for.
          <div className="flex min-h-10 items-center justify-between gap-3">
            {back}
            {pack.data && (
              <div className="md:hidden">
                <PackMenu name={name} pack={pack.data} options={options.data} changes={changes} />
              </div>
            )}
          </div>
        }
        title={name}
        sub={
          <div className="flex flex-col gap-2">
            {pack.data ? (
              <p className="m-0 break-words">
                {pack.data.description}{' '}
                <Button
                  variant="ghost"
                  size="sm"
                  className="hit -my-1 -ml-1 h-7 px-2 align-baseline pointer-coarse:h-8"
                  onClick={() => setDescribing(true)}
                  aria-label="Edit the description"
                >
                  Edit
                </Button>
              </p>
            ) : (
              <Skeleton className="h-5 w-72 max-w-full" />
            )}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {state && <Badge tone={state.tone}>{state.label}</Badge>}
              <SaveState
                state={changes.state}
                pending={changes.pending}
                lastSavedAt={changes.lastSavedAt}
                error={changes.error}
              />
            </div>
            {pack.data?.home && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
                <span className="text-ink3">Git home:</span>
                <GitHomePushLine
                  push={pack.data.home.push}
                  repository={pack.data.home.repository}
                  retry
                  size="compact"
                />
              </div>
            )}
          </div>
        }
      >
        {pack.data && (
          <div className="flex items-center gap-2 max-md:hidden">
            {actions(false)}
            <PackMenu name={name} pack={pack.data} options={options.data} changes={changes} />
          </div>
        )}
      </PageHeader>
      {idle && (
        <p id="studio-publish-why" className="-mt-2 mb-4 text-[13px] text-ink3 max-md:hidden">
          {idle}
        </p>
      )}

      {(waiting || errors > 0) && (
        <div className="mb-6 flex flex-col gap-3">
          {waiting && (
            <Notice
              tone="warn"
              action={
                <Link
                  to="/studio/p/$name/publish"
                  params={{ name }}
                  className={buttonStyle({ size: 'sm' })}
                >
                  Review and allow
                </Link>
              }
            >
              Version {waiting.version} is published but not in use yet. It asks for access nobody
              has allowed.
            </Notice>
          )}
          {errors > 0 && (
            <Notice
              tone="bad"
              action={
                <Button variant="ghost" size="sm" onClick={() => setTab('check')}>
                  Show them
                </Button>
              }
            >
              {errors === 1
                ? '1 thing needs fixing before this pack can be tried or published.'
                : `${errors} things need fixing before this pack can be tried or published.`}
            </Notice>
          )}
        </div>
      )}

      <Tabs
        label="Parts of the pack"
        idPrefix="studio-pack"
        value={tab}
        onChange={setTab}
        options={[
          { value: 'team', label: 'Team' },
          { value: 'work', label: 'How it works' },
          { value: 'changes', label: 'Changes', ...(entries > 0 ? { count: entries } : {}) },
          {
            value: 'check',
            label: 'Check',
            ...(errors > 0 ? { count: errors, countTone: 'bad' as const } : {}),
          },
        ]}
        className="-mx-4 mb-6 px-4 md:mx-0 md:px-0"
      />
      <div role="tabpanel" aria-labelledby={`studio-pack-${tab}`} className="min-w-0">
        {!props ? (
          <div className="flex flex-col gap-3" aria-busy="true">
            <Skeleton className="h-24 rounded-card" />
            <Skeleton className="h-24 rounded-card" />
          </div>
        ) : tab === 'team' ? (
          <TeamTab {...props} />
        ) : tab === 'work' ? (
          <WorkTab {...props} />
        ) : tab === 'changes' ? (
          <ChangesTab {...props} />
        ) : (
          <CheckTab {...props} />
        )}
      </div>

      {pack.data && (
        <div className="sticky bottom-0 z-10 -mx-4 mt-8 flex flex-col gap-2 border-t border-line bg-bg px-4 py-3 md:hidden">
          {/* A disabled Publish says why, beside it. */}
          {idle && (
            <p id="studio-publish-why-phone" className="m-0 text-[13px] text-ink3">
              {idle}
            </p>
          )}
          <div className="flex items-center gap-2">{actions(true)}</div>
        </div>
      )}

      <DescribeDialog
        open={describing}
        onClose={() => setDescribing(false)}
        description={pack.data?.description ?? ''}
        changes={changes}
      />
    </Page>
  );
}
