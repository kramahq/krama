import { Link, useNavigate } from '@tanstack/react-router';
import type { StudioPack } from '@kramahq/contract';
import { ChevronRight, Plus } from 'lucide-react';
import { useState, type CSSProperties } from 'react';
import { useDeleteStudioPack, useStudioOptions, useStudioPacks } from '@/api/studio';
import { EmptyFigure } from '@/components/figures';
import { ConfirmDialog, Menu } from '@/components/ui/overlay';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Notice,
  Page,
  PageHeader,
  Section,
  Skeleton,
  buttonStyle,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { pluralise, relativeTime } from '@/lib/format';
import { packStateWords } from '@/lib/studio';

const rowLink =
  'group flex min-w-0 flex-1 flex-col gap-1 rounded-control px-3 py-3 text-inherit no-underline transition-colors duration-150 hover:bg-hover md:px-4';

/** When it was last touched, and by whom: the draft's last save, or else the version last published. */
function touched(p: StudioPack): string | undefined {
  if (p.draft) return `saved ${relativeTime(p.draft.savedAt)} by ${p.draft.savedBy.name}`;
  if (p.latest) return `published ${relativeTime(p.latest.at)} by ${p.latest.by.name}`;
  return undefined;
}

function PackRow({
  pack,
  index,
  onDelete,
}: {
  pack: StudioPack;
  index: number;
  onDelete: () => void;
}) {
  const navigate = useNavigate();
  const state = packStateWords(pack);
  const when = touched(pack);
  return (
    <li className="flex items-start gap-1 pr-2" style={{ '--i': index } as CSSProperties}>
      <Link to="/studio/p/$name" params={{ name: pack.name }} className={rowLink}>
        <span className="flex min-w-0 flex-col gap-2 lg:flex-row lg:items-center lg:gap-6">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-base font-medium break-words">{pack.name}</span>
            {pack.description && (
              <span className="truncate text-[13px] text-ink2">{pack.description}</span>
            )}
          </span>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink3 lg:justify-end">
            <Badge tone={state.tone}>{state.label}</Badge>
            <span>{pluralise(pack.agents, 'agent')}</span>
            {when && <span>{when}</span>}
          </span>
        </span>
      </Link>
      <div className="pt-2.5 md:pt-3">
        <Menu
          label={`More for ${pack.name}`}
          items={[
            {
              label: 'Try it',
              onSelect: () =>
                void navigate({ to: '/studio/p/$name/try', params: { name: pack.name } }),
            },
            {
              label: 'Make a copy',
              onSelect: () => void navigate({ to: '/studio/new', search: { from: pack.packId } }),
            },
            { label: 'Delete', danger: true, onSelect: onDelete },
          ]}
        />
      </div>
    </li>
  );
}

function YourPacks() {
  const packs = useStudioPacks();
  const remove = useDeleteStudioPack();
  const toast = useToast();
  const [deleting, setDeleting] = useState<string>();
  return (
    <Section title="Your packs">
      {packs.isError ? (
        <Notice
          tone="bad"
          title="Your packs did not load"
          action={
            <Button size="sm" onClick={() => void packs.refetch()}>
              Try again
            </Button>
          }
        >
          {packs.error.message}
        </Notice>
      ) : packs.isLoading ? (
        <Card className="flex flex-col divide-y divide-line">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex flex-col gap-2 p-4">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-4 w-3/4" />
            </div>
          ))}
        </Card>
      ) : (packs.data ?? []).length === 0 ? (
        <Card>
          <EmptyState
            art={<EmptyFigure name="packs" />}
            title="No packs of your own yet"
            action={
              <Link to="/studio/new" className={buttonStyle()}>
                New pack
              </Link>
            }
          >
            Start one from nothing, or copy a pack that is already here and change it.
          </EmptyState>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <ul className="stagger m-0 flex list-none flex-col divide-y divide-line p-0">
            {packs.data!.map((p, i) => (
              <PackRow
                key={p.name}
                pack={p}
                index={i}
                onDelete={() => {
                  remove.reset();
                  setDeleting(p.name);
                }}
              />
            ))}
          </ul>
        </Card>
      )}
      <ConfirmDialog
        open={deleting !== undefined}
        title={`Delete ${deleting ?? ''}?`}
        confirmLabel="Delete pack"
        busy={remove.isPending}
        onCancel={() => {
          if (!remove.isPending) setDeleting(undefined);
        }}
        onConfirm={() =>
          deleting &&
          remove.mutate(deleting, {
            onSuccess: () => {
              toast.ok('Pack deleted');
              setDeleting(undefined);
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
    </Section>
  );
}

function StartFrom() {
  const options = useStudioOptions();
  const packs = (options.data?.packs ?? []).filter((p) => !p.studio);
  return (
    <Section
      title="Start from a pack"
      sub="Packs installed here. Reading one never changes it; a copy is yours."
    >
      {options.isError ? (
        <Notice
          tone="bad"
          title="The packs installed here did not load"
          action={
            <Button size="sm" onClick={() => void options.refetch()}>
              Try again
            </Button>
          }
        >
          {options.error.message}
        </Notice>
      ) : options.isLoading ? (
        <Card className="flex flex-col divide-y divide-line">
          {[0, 1].map((i) => (
            <div key={i} className="flex flex-col gap-2 p-4">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ))}
        </Card>
      ) : packs.length === 0 ? (
        <p className="m-0 text-sm text-ink3">No packs are installed here.</p>
      ) : (
        <Card className="overflow-hidden">
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
            {packs.map((p) => (
              <li
                key={p.packId}
                className="flex flex-col gap-2 pb-3 sm:flex-row sm:items-center sm:gap-3 sm:pr-4 sm:pb-0"
              >
                <Link
                  to="/studio/view/$packId"
                  params={{ packId: p.packId }}
                  className="group flex min-w-0 flex-1 items-start gap-3 px-3 pt-3 text-inherit no-underline transition-colors duration-150 hover:bg-hover sm:py-3 md:px-4"
                  aria-label={`Read ${p.name}`}
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-sm font-medium break-words">{p.name}</span>
                    {p.description && (
                      <span className="line-clamp-2 text-[13px] text-ink2">{p.description}</span>
                    )}
                  </span>
                  <ChevronRight
                    className="mt-0.5 size-4 shrink-0 text-ink3 max-sm:hidden"
                    aria-hidden
                  />
                </Link>
                <Link
                  to="/studio/new"
                  search={{ from: p.packId }}
                  className={buttonStyle({
                    size: 'sm',
                    className: 'mx-3 self-start sm:mx-0 sm:self-center',
                  })}
                  aria-label={`Make a copy of ${p.name}`}
                >
                  Make a copy
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </Section>
  );
}

/** The Studio's front page: the packs made here, and the packs installed here to start from. */
export function StudioHomePage() {
  return (
    <Page>
      <PageHeader title="Studio" sub="Make a team of agents, try it, and put it to work">
        <Link to="/studio/new" className={buttonStyle({ variant: 'primary' })}>
          <Plus className="size-4" aria-hidden />
          New pack
        </Link>
      </PageHeader>
      <div className="flex flex-col gap-10">
        <YourPacks />
        <StartFrom />
      </div>
    </Page>
  );
}
