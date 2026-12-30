import { Input } from '@/components/ui/base/input';
import { useMutation } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { AgentDefinition, Pack } from '@kramahq/contract';
import { Bot, Package, Plus, RefreshCw, Search } from 'lucide-react';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { api } from '@/api/client';
import {
  removeCatalogItem,
  useLibraryAgent,
  useLibraryAgents,
  useLibraryPacks,
  useRefreshLibrary,
  type CatalogKind,
} from '@/api/catalog';
import { useMe, usePack } from '@/api/queries';
import { GitReview, trustWords } from '@/components/catalog/review';
import { Permissions } from '@/components/catalog/permissions';
import { VersionHistory } from '@/components/catalog/history';
import { EmptyFigure } from '@/components/figures';
import { TeamPanel } from '@/components/team-panel';
import { PackSandboxCard } from '@/components/pack-sandbox';
import { Clamp } from '@/components/ui/clamp';
import { ConfirmDialog, Menu } from '@/components/ui/overlay';
import {
  BackLink,
  Badge,
  Button,
  Card,
  Disclosure,
  EmptyState,
  Fact,
  IconButton,
  Notice,
  Page,
  PageHeader,
  RoleChip,
  Section,
  Filters,
  Skeleton,
  LinkButton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { repositoryLink, repositoryName } from '@/lib/git-address';
import { teamNames } from '@/lib/team-map';
import { cn } from '@/lib/cn';
import { pluralise } from '@/lib/format';
import { hideForUndo, releaseHidden } from '@/lib/pending-removals';
import { canAuthor, isAdmin } from '@/lib/roles';
import type { Tone } from '@/lib/status';
import { LoadError } from './errors';

const short = (sha?: string) => (sha ? sha.slice(0, 12) : 'Not pinned');

/** The state of a pack or the source of an agent, in words. Never the raw value. */
const STATUS: Record<string, { label: string; tone: Tone }> = {
  installed: { label: 'Installed', tone: 'ok' },
  update_available: { label: 'Update available', tone: 'info' },
  disabled: { label: 'Disabled', tone: 'warn' },
  available: { label: 'Not installed', tone: 'neutral' },
  draft: { label: 'Draft', tone: 'neutral' },
  git: { label: 'From Git', tone: 'neutral' },
  pack: { label: 'From a pack', tone: 'neutral' },
  local: { label: 'Built in', tone: 'neutral' },
};
const statusOf = (s: string) => STATUS[s] ?? { label: s, tone: 'neutral' as Tone };
const INSTALLED = ['installed', 'update_available', 'disabled', 'git'];

const cardLink =
  'group flex flex-col gap-3 panel panel-link p-4 text-inherit no-underline hover:bg-hover';

interface LibraryRow {
  id: string;
  name: string;
  description: string;
  status: string;
  tags: string[];
  /** The pack comes from this server's official source. */
  official?: boolean;
  /** The facts at the foot of the card, each its own element. */
  foot: { text: string; measured?: boolean }[];
}

function ItemCard({ kind, row, index }: { kind: CatalogKind; row: LibraryRow; index: number }) {
  const s = statusOf(row.status);
  const body = (
    <>
      <div className="flex items-start justify-between gap-3">
        <span className="grid size-9 place-items-center rounded-control bg-hover text-ink2">
          {kind === 'pack' ? (
            <Package className="size-4" aria-hidden />
          ) : (
            <Bot className="size-4" aria-hidden />
          )}
        </span>
        <div className="flex flex-wrap justify-end gap-1.5">
          <Badge tone={s.tone}>{s.label}</Badge>
          {row.official && <Badge tone="info">Official</Badge>}
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-base font-medium">{row.name}</h2>
        {row.description && (
          <p className="m-0 line-clamp-2 text-[13px] text-ink2">{row.description}</p>
        )}
      </div>
      {row.tags.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {row.tags.slice(0, 4).map((t) => (
            <Badge key={t}>{t}</Badge>
          ))}
        </div>
      )}
      <div className="mt-auto flex flex-wrap gap-x-3 gap-y-1 text-[13px] text-ink3">
        {row.foot.map((f) => (
          <span key={f.text} className={cn(f.measured && 'measured')}>
            {f.text}
          </span>
        ))}
      </div>
    </>
  );
  const style = { '--i': index } as CSSProperties;
  return kind === 'pack' ? (
    <Link to="/packs/$packId" params={{ packId: row.id }} className={cardLink} style={style}>
      {body}
    </Link>
  ) : (
    <Link
      to="/agents/$definitionId"
      params={{ definitionId: row.id }}
      className={cardLink}
      style={style}
    >
      {body}
    </Link>
  );
}

function LibraryList({
  kind,
  rows,
  loading,
  refreshing,
  error,
  retry,
  officialSource,
}: {
  kind: CatalogKind;
  rows: LibraryRow[];
  loading: boolean;
  refreshing: boolean;
  error: Error | null;
  retry: () => void;
  officialSource?: { url: string; sha: string };
}) {
  const [adding, setAdding] = useState(false);
  const me = useMe();
  const author = canAuthor(me.data?.roles);
  const admin = isAdmin(me.data?.roles);
  const search = useSearch({ strict: false });
  const navigate = useNavigate();
  const toast = useToast();
  const q = 'q' in search ? (search.q ?? '') : '';
  const filter = 'filter' in search && search.filter === 'installed' ? 'installed' : 'all';
  const title = kind === 'pack' ? 'Packs' : 'Agents';
  const noun = kind === 'pack' ? 'packs' : 'agents';
  const visible = rows.filter(
    (r) =>
      (filter !== 'installed' || INSTALLED.includes(r.status)) &&
      (!q ||
        `${r.name} ${r.description} ${r.tags.join(' ')}`.toLowerCase().includes(q.toLowerCase())),
  );
  const setSearch = (next: { q?: string; filter?: string }) =>
    void navigate({ to: kind === 'pack' ? '/packs' : '/agents', search: next, replace: true });
  const installedCount = rows.filter((r) => INSTALLED.includes(r.status)).length;
  const header = (
    <PageHeader
      title={title}
      sub={
        kind === 'pack'
          ? 'Reusable teams, pinned to the versions you choose'
          : 'Reusable agents for your teams, registered here and started when a run needs them'
      }
    >
      {kind === 'agent' && !adding && (
        <LinkButton variant="ghost">
          <Link to="/agent-catalogue">
            <Search className="size-4" aria-hidden />
            Find an agent
          </Link>
        </LinkButton>
      )}
      {!adding && (
        <IconButton label={`Refresh ${noun}`} onClick={retry} disabled={refreshing}>
          <RefreshCw className={cn(refreshing && 'animate-spin')} aria-hidden />
        </IconButton>
      )}
      {author && !adding && (
        <Button variant="primary" onClick={() => setAdding(true)}>
          <Plus className="size-4" aria-hidden />
          {kind === 'pack' ? 'Add pack' : 'Add agent'}
        </Button>
      )}
    </PageHeader>
  );
  if (error)
    return (
      <Page>
        {header}
        <LoadError error={error} retry={retry} />
      </Page>
    );
  return (
    <Page>
      {header}
      {adding ? (
        // One task at a time: while a source is being reviewed, the review takes the place of the list.
        <GitReview
          key={kind}
          kind={kind}
          onCancel={() => setAdding(false)}
          onDone={(id) => {
            setAdding(false);
            toast.ok(kind === 'pack' ? 'Pack installed' : 'Agent added');
            if (kind === 'pack') void navigate({ to: '/packs/$packId', params: { packId: id } });
            else void navigate({ to: '/agents/$definitionId', params: { definitionId: id } });
          }}
        />
      ) : (
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="order-2 min-w-0 lg:order-1">
              <Filters
                label={`Show ${noun}`}
                value={filter}
                onChange={(f) => setSearch({ ...(q ? { q } : {}), filter: f })}
                options={[
                  { value: 'all', label: 'All', count: rows.length },
                  {
                    value: 'installed',
                    label: kind === 'pack' ? 'Installed' : 'From Git',
                    count: installedCount,
                  },
                ]}
              />
            </div>
            <label className="relative order-1 w-full lg:order-2 lg:w-72">
              <span className="sr-only">Search {noun}</span>
              <Input
                type="search"
                value={q}
                onChange={(e) => setSearch({ q: e.target.value || undefined, filter })}
                placeholder={`Search ${noun}`}
              />
            </label>
          </div>
          {loading ? (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <Skeleton key={i} className="h-36 rounded-card" />
              ))}
            </div>
          ) : rows.length === 0 ? (
            <Card>
              <EmptyState
                art={<EmptyFigure name="packs" />}
                title={`No ${noun} yet`}
                {...(author
                  ? {
                      action: (
                        <Button onClick={() => setAdding(true)}>
                          {kind === 'pack' ? 'Add a pack from Git' : 'Add an agent from Git'}
                        </Button>
                      ),
                    }
                  : {})}
              >
                {author
                  ? `Add ${kind === 'pack' ? 'a pack' : 'an agent'} from Git to review its tools and access`
                  : 'An administrator can add Git sources to this library'}
              </EmptyState>
            </Card>
          ) : visible.length === 0 ? (
            <Card>
              <EmptyState
                title={`No ${noun} match`}
                action={<Button onClick={() => setSearch({})}>Clear filters</Button>}
              >
                Nothing fits this view and search
              </EmptyState>
            </Card>
          ) : (
            <div className="stagger grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {visible.map((r, i) => (
                <ItemCard key={r.id} kind={kind} row={r} index={i} />
              ))}
            </div>
          )}
          {kind === 'pack' && admin && officialSource && rows.some((r) => r.official) && (
            <Disclosure title="More options">
              <div className="flex flex-col gap-2">
                <p className="m-0 text-[13px] text-ink2">
                  Official packs are reviewed and kept in one repository. This server reads them
                  from <span className="measured break-all">{officialSource.url}</span> at commit{' '}
                  <span className="measured">{short(officialSource.sha)}</span>. They change only
                  when whoever runs this server moves that pin; installed packs then show an update
                  to review.
                </p>
                <p className="m-0 text-[13px] text-ink3">
                  To use a fork, start the server with{' '}
                  <span className="measured">KRAMA_OFFICIAL_SOURCE</span> and{' '}
                  <span className="measured">KRAMA_OFFICIAL_SOURCE_SHA</span>, or turn official
                  packs off with <span className="measured">KRAMA_OFFICIAL_SOURCE=off</span>.
                </p>
              </div>
            </Disclosure>
          )}
        </div>
      )}
    </Page>
  );
}

export function PacksPage() {
  const packs = useLibraryPacks();
  const officialSource = (packs.data?.items ?? []).find((p) => p.official)?.official;
  return (
    <LibraryList
      kind="pack"
      {...(officialSource ? { officialSource } : {})}
      rows={(packs.data?.items ?? []).map((p) => {
        const agents = Object.keys(p.agents ?? {}).length || p.roster?.length || 0;
        return {
          id: p.id,
          name: p.name,
          description: p.description,
          status: p.status,
          tags: p.tags,
          official: !!p.official,
          foot: [{ text: `v${p.version}`, measured: true }, { text: pluralise(agents, 'agent') }],
        };
      })}
      loading={packs.isLoading}
      refreshing={packs.isFetching}
      error={packs.error}
      retry={() => void packs.refetch()}
    />
  );
}

export function AgentsPage() {
  const agents = useLibraryAgents();
  return (
    <LibraryList
      kind="agent"
      rows={(agents.data?.items ?? []).map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description,
        status: a.source.type,
        tags: a.capabilities,
        foot: [
          { text: a.backend.wrapper, measured: true },
          ...(a.backend.model ? [{ text: a.backend.model, measured: true }] : []),
        ],
      }))}
      loading={agents.isLoading}
      refreshing={agents.isFetching}
      error={agents.error}
      retry={() => void agents.refetch()}
    />
  );
}

/** Where an item comes from: what identifies it at once, everything else in "Details". */
function SourceFacts({
  source,
  official,
  version,
  engine,
  children,
}: {
  source: Pack['source'] | AgentDefinition['source'];
  official?: { url: string; sha: string };
  version?: string;
  engine?: Pack['engine'];
  /** Who can manage it, when that is not the person reading. */
  children?: ReactNode;
}) {
  const value = 'measured text-[13px]';
  const url = 'url' in source ? source.url : undefined;
  const link = url && repositoryLink(url);
  const digest = 'digest' in source ? source.digest : undefined;
  return (
    <Card className="flex flex-col gap-3 p-4">
      <h2 className="label m-0">Source</h2>
      <dl className="m-0 grid grid-cols-2 gap-3">
        <div className="col-span-2">
          <Fact label="Repository" wrap>
            {!url ? (
              source.type === 'pack' ? (
                'Provided by a pack'
              ) : (
                'Provided by this server'
              )
            ) : link ? (
              <a
                href={link}
                target="_blank"
                rel="noreferrer"
                className="underline decoration-line2 hover:decoration-ink"
              >
                {repositoryName(url)}
              </a>
            ) : (
              <span className={value}>{url}</span>
            )}
          </Fact>
        </div>
        {version && (
          <Fact label="Version">
            <span className={value}>{version}</span>
          </Fact>
        )}
        <Fact label="Commit">
          <span className={value} title={source.sha}>
            {short(source.sha)}
          </span>
        </Fact>
      </dl>
      {(url || official || digest || engine) && (
        <Disclosure quiet title="Details">
          <dl className="m-0 flex flex-col gap-3">
            {url && (
              <Fact label="Address" wrap>
                <span className={value}>{url}</span>
              </Fact>
            )}
            {source.path && (
              <Fact label="Folder" wrap>
                <span className={value}>{source.path}</span>
              </Fact>
            )}
            {source.ref && (
              <Fact label="Branch, tag or commit" wrap>
                <span className={value}>{source.ref}</span>
              </Fact>
            )}
            {source.sha && (
              <Fact label="Full commit" wrap>
                <span className={value}>{source.sha}</span>
              </Fact>
            )}
            {official && (
              <Fact label="Official pin" wrap>
                <span className={value}>{official.sha}</span>
              </Fact>
            )}
            {engine && (
              <Fact label="Krama version it needs" wrap>
                <span className={value}>{engine.requires}</span>
              </Fact>
            )}
            {digest && (
              <Fact label="Configuration digest" wrap>
                <span className={value}>{digest}</span>
              </Fact>
            )}
          </dl>
        </Disclosure>
      )}
      {children}
    </Card>
  );
}

/** Said to somebody who cannot manage the item: who can, or why nobody does from here. */
function WhoManages({ kind, managed }: { kind: CatalogKind; managed: boolean }) {
  return (
    <p className="m-0 text-[13px] text-ink3">
      {managed
        ? `An administrator can update, restore or remove this ${kind}.`
        : `This ${kind === 'pack' ? 'pack' : 'definition'} is provided by the server. Git management is unavailable for it.`}
    </p>
  );
}

function Actions({
  kind,
  id,
  name,
  managed,
  enabled,
  onUpdate,
  onRemoved,
}: {
  kind: CatalogKind;
  id: string;
  name: string;
  managed: boolean;
  enabled?: boolean;
  onUpdate: () => void;
  onRemoved: () => void;
}) {
  const me = useMe();
  const admin = isAdmin(me.data?.roles);
  const refresh = useRefreshLibrary();
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const toggle = useMutation({
    mutationFn: async () => {
      if (enabled) await api.api.disablePack({ params: { id } });
      else await api.api.enablePack({ params: { id } });
    },
    onSuccess: async () => {
      await refresh();
      if (enabled)
        toast.undoable({
          title: 'Pack disabled',
          detail: `New runs cannot use ${name}. Existing runs keep the version they started with`,
          undo: () => enable.mutateAsync(),
        });
      else toast.ok('Pack enabled', 'New runs can use it again');
    },
    onError: (e) =>
      toast.error(enabled ? 'Could not disable the pack' : 'Could not enable the pack', e.message),
  });
  // The inverse of "Disable pack", for its "Undo".
  const enable = useMutation({
    mutationFn: () => api.api.enablePack({ params: { id } }),
    onSuccess: () => refresh(),
  });
  const remove = useMutation({
    mutationFn: () => removeCatalogItem(kind, id),
    onSuccess: async () => {
      await refresh();
      setConfirm(false);
      toast.ok(`${kind === 'pack' ? 'Pack' : 'Agent'} removed`);
      onRemoved();
    },
  });
  /**
   * A pack goes in one click. It leaves the lists at once and the removal is sent when the time for "Undo" is up, so
   * closing the tab inside that time keeps the pack. If the server then refuses (a run is using it) it comes back, with
   * the reason.
   */
  const removeWithUndo = () => {
    hideForUndo('pack', id);
    onRemoved();
    toast.undoable({
      title: 'Pack removed',
      detail: name,
      undo: () => releaseHidden('pack', id),
      commit: async () => {
        try {
          await removeCatalogItem('pack', id);
          await refresh();
        } catch (e) {
          toast.error(`Could not remove ${name}`, e instanceof Error ? e.message : undefined);
        } finally {
          releaseHidden('pack', id);
        }
      },
    });
  };
  const pending = toggle.isPending || remove.isPending;
  // The page of a pack has them behind one button, and says who can manage it beside its source.
  if (kind === 'pack')
    return managed && admin ? (
      <>
        {!enabled && (
          <Button busy={toggle.isPending} onClick={() => toggle.mutate()}>
            Enable pack
          </Button>
        )}
        <Menu
          label="More actions"
          items={[
            { label: 'Check for updates', onSelect: onUpdate, disabled: pending },
            ...(enabled
              ? [{ label: 'Disable pack', onSelect: () => toggle.mutate(), disabled: pending }]
              : []),
            { label: 'Remove pack', onSelect: removeWithUndo, danger: true, disabled: pending },
          ]}
        />
      </>
    ) : null;
  if (!managed || !admin) return <WhoManages kind={kind} managed={managed} />;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <Button onClick={onUpdate} disabled={pending}>
          Check for updates
        </Button>
        <Button
          variant="ghost"
          className="text-bad hover:text-bad"
          disabled={pending}
          onClick={() => {
            remove.reset();
            setConfirm(true);
          }}
        >
          Remove {kind}
        </Button>
      </div>
      <ConfirmDialog
        open={confirm}
        title={`Remove ${name}?`}
        confirmLabel="Confirm removal"
        cancelLabel="Cancel removal"
        busy={remove.isPending}
        onConfirm={() => remove.mutate()}
        onCancel={() => {
          if (!remove.isPending) setConfirm(false);
        }}
      >
        <div className="flex flex-col gap-3">
          <p className="m-0">
            Remove this {kind} from the library? Future runs cannot select it. Active runs may
            prevent removal.
          </p>
          {remove.isError && <Notice tone="bad">{remove.error.message}</Notice>}
        </div>
      </ConfirmDialog>
    </div>
  );
}

/** The frame of a detail page while it loads: the header and the two columns, in grey. */
function DetailSkeleton({ back }: { back: ReactNode }) {
  return (
    <Page>
      <div className="flex flex-col gap-3 pt-6 pb-5 md:pt-8">
        {back}
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-5 w-80 max-w-full" />
      </div>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] lg:items-start">
        <div className="flex flex-col gap-3">
          <Skeleton className="h-9 w-64" />
          <Skeleton className="h-40 rounded-card" />
        </div>
        <Skeleton className="h-48 rounded-card" />
      </div>
    </Page>
  );
}

const packsBack = (
  <BackLink>
    <Link to="/packs">Packs</Link>
  </BackLink>
);
const agentsBack = (
  <BackLink>
    <Link to="/agents">Agents</Link>
  </BackLink>
);

export function PackDetailPage() {
  const { packId } = useParams({ from: '/packs/$packId' });
  const query = usePack(packId);
  const [review, setReview] = useState<'update' | 'install'>();
  const navigate = useNavigate();
  const me = useMe();
  const toast = useToast();
  if (query.isError)
    return (
      <Page>
        <PageHeader title="Pack" back={packsBack} />
        <LoadError error={query.error} retry={() => void query.refetch()} />
      </Page>
    );
  if (!query.data) return <DetailSkeleton back={packsBack} />;
  const pack = query.data;
  const managed = !!pack.links?.update;
  const notInstalled = pack.status === 'available';
  /** The pack's name in the Studio, when it was made there. */
  const madeHere = /^krama-studio:\/\/([a-z0-9-]+)$/.exec(pack.source.url ?? '')?.[1];
  const usable = !notInstalled && pack.status !== 'disabled' && pack.status !== 'draft';
  const author = canAuthor(me.data?.roles);
  const status = statusOf(pack.status);
  const trust = trustWords(pack.trust);
  const officialUpdate = pack.status === 'update_available' && !!pack.official;
  const admin = isAdmin(me.data?.roles);
  return (
    <Page key={pack.id}>
      <PageHeader
        back={packsBack}
        title={pack.name}
        sub={
          <div className="flex max-w-[44rem] flex-col gap-2">
            {pack.description && <Clamp>{pack.description}</Clamp>}
            <div className="flex flex-wrap gap-2">
              <Badge tone={status.tone}>{status.label}</Badge>
              {pack.official && <Badge tone="info">Official</Badge>}
              <Badge tone={trust.tone}>{trust.label}</Badge>
              {!pack.engine.compatible && (
                <Badge tone="bad">Requires Krama {pack.engine.requires}</Badge>
              )}
            </div>
          </div>
        }
      >
        {usable && (
          <LinkButton variant="primary">
            <Link to="/runs/new" search={{ pack: pack.id }}>
              Start a run
            </Link>
          </LinkButton>
        )}
        {!notInstalled && author && (
          <LinkButton>
            {madeHere ? (
              <Link to="/studio/p/$name" params={{ name: madeHere }}>
                Edit
              </Link>
            ) : (
              <Link to="/studio/new" search={{ from: pack.id }}>
                Make my own copy
              </Link>
            )}
          </LinkButton>
        )}
        {notInstalled ? (
          review !== 'install' &&
          (author ? (
            <Button variant="primary" onClick={() => setReview('install')}>
              Install pack
            </Button>
          ) : (
            <span className="text-[13px] text-ink3">An administrator can install this pack</span>
          ))
        ) : (
          <Actions
            kind="pack"
            id={pack.id}
            name={pack.name}
            managed={managed}
            enabled={pack.status !== 'disabled'}
            onUpdate={() => setReview('update')}
            onRemoved={() => void navigate({ to: '/packs' })}
          />
        )}
      </PageHeader>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] lg:items-start">
        <div className="flex min-w-0 flex-col gap-6">
          {officialUpdate && !review && (
            <Notice
              tone="info"
              title="A newer official version is available"
              action={
                managed &&
                admin && (
                  <Button size="sm" onClick={() => setReview('update')}>
                    Review the update
                  </Button>
                )
              }
            >
              Runs keep the installed version until it is applied. The official source is at commit{' '}
              <span className="measured">{short(pack.official!.sha)}</span>.
            </Notice>
          )}
          {review && (
            <GitReview
              key={`${pack.id}-${review}`}
              kind="pack"
              {...(review === 'update'
                ? { updateId: pack.id, ...(officialUpdate ? { autoPreview: true } : {}) }
                : { autoPreview: true, title: `Install ${pack.name}` })}
              {...(pack.official ? { oneConfirm: true } : {})}
              initial={{
                url: pack.source.url,
                ref: review === 'update' && officialUpdate ? pack.official!.sha : pack.source.ref,
                path: pack.source.path ?? '',
              }}
              onCancel={() => setReview(undefined)}
              onDone={() => {
                setReview(undefined);
                if (review === 'install')
                  toast.ok('Pack installed', 'You can start a run with it now');
                else toast.ok('Pack updated');
              }}
            />
          )}
          {/* The review shows the team and the access itself; one copy is enough. */}
          {!review && (
            <>
              <TeamPanel pack={pack} />
              <Section title="Access">
                <Permissions permissions={pack.permissions} names={teamNames(pack)} />
              </Section>
            </>
          )}
        </div>
        <aside className="flex min-w-0 flex-col gap-6">
          <SourceFacts
            source={pack.source}
            version={pack.version}
            engine={pack.engine}
            {...(pack.official ? { official: pack.official } : {})}
          >
            {!notInstalled && me.data && !(managed && admin) && (
              <WhoManages kind="pack" managed={managed} />
            )}
          </SourceFacts>
          {!notInstalled && <PackSandboxCard packId={pack.id} />}
          {managed && !notInstalled && (
            <VersionHistory kind="pack" id={pack.id} canManage={admin} />
          )}
        </aside>
      </div>
    </Page>
  );
}

/** The packs whose team names this definition, so a person can see where an agent is used. */
function UsedInPacks({ agent }: { agent: AgentDefinition }) {
  const packs = useLibraryPacks();
  const using = (packs.data?.items ?? []).filter(
    (p) =>
      p.id === agent.source.packId ||
      Object.values(p.agents ?? {}).some((a) => a.definition === agent.id) ||
      (p.roster ?? []).some((r) => r.select.definitionId === agent.id),
  );
  return (
    <Section title="Used in packs">
      {packs.isError ? (
        <Notice
          tone="bad"
          title="The packs did not load"
          action={
            <Button size="sm" onClick={() => void packs.refetch()}>
              Try again
            </Button>
          }
        >
          {packs.error.message}
        </Notice>
      ) : packs.isLoading ? (
        <Skeleton className="h-12 rounded-card" />
      ) : using.length === 0 ? (
        <p className="m-0 text-[13px] text-ink3">
          No pack in the library names this agent in its team
        </p>
      ) : (
        <Card className="flex flex-col divide-y divide-line overflow-hidden">
          {using.map((p) => (
            <Link
              key={p.id}
              to="/packs/$packId"
              params={{ packId: p.id }}
              className="flex min-h-12 items-center gap-3 px-4 py-2.5 text-inherit no-underline transition-colors duration-150 hover:bg-hover"
            >
              <Package className="size-4 shrink-0 text-ink3" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{p.name}</span>
              <Badge tone={statusOf(p.status).tone}>{statusOf(p.status).label}</Badge>
            </Link>
          ))}
        </Card>
      )}
    </Section>
  );
}

export function AgentDetailPage() {
  const { definitionId } = useParams({ from: '/agents/$definitionId' });
  const query = useLibraryAgent(definitionId);
  const [update, setUpdate] = useState(false);
  const navigate = useNavigate();
  const me = useMe();
  const toast = useToast();
  if (query.isError)
    return (
      <Page>
        <PageHeader title="Agent" back={agentsBack} />
        <LoadError error={query.error} retry={() => void query.refetch()} />
      </Page>
    );
  if (!query.data) return <DetailSkeleton back={agentsBack} />;
  const agent = query.data;
  const managed = agent.source.type === 'git';
  const source = statusOf(agent.source.type);
  const secrets = Object.entries(agent.backend.secrets ?? {});
  return (
    <Page key={agent.id}>
      <PageHeader
        back={agentsBack}
        title={agent.name}
        sub={
          <div className="flex flex-col gap-2">
            {agent.description && <span>{agent.description}</span>}
            <div className="flex flex-wrap items-center gap-2">
              <RoleChip role={agent.role} />
              <Badge tone={source.tone}>{source.label}</Badge>
            </div>
          </div>
        }
      />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] lg:items-start">
        <div className="flex min-w-0 flex-col gap-6">
          <div className="flex flex-col gap-4">
            <dl className="m-0 grid gap-3 sm:grid-cols-3">
              <Fact label="Agent ID">
                <span className="measured">{agent.id}</span>
              </Fact>
              <Fact label="Backend">
                <span className="measured">{agent.backend.wrapper}</span>
              </Fact>
              <Fact label="Model">{agent.backend.model ?? 'Backend default'}</Fact>
            </dl>
            <Actions
              kind="agent"
              id={agent.id}
              name={agent.name}
              managed={managed}
              onUpdate={() => setUpdate(true)}
              onRemoved={() => void navigate({ to: '/agents' })}
            />
          </div>
          {update && (
            <GitReview
              key={agent.id}
              kind="agent"
              updateId={agent.id}
              initial={{
                url: agent.source.url ?? '',
                ref: agent.source.ref ?? 'HEAD',
                path: agent.source.path ?? '',
                id: agent.id,
                secrets: agent.backend.secrets ?? {},
              }}
              onCancel={() => setUpdate(false)}
              onDone={() => {
                setUpdate(false);
                toast.ok('Agent updated');
              }}
            />
          )}
          <Section title="Capabilities and tools">
            <Card className="flex flex-col divide-y divide-line">
              <div className="flex flex-col gap-2 p-4">
                <h3 className="label m-0">Capabilities</h3>
                {agent.capabilities.length ? (
                  <div className="flex flex-wrap gap-1.5">
                    {agent.capabilities.map((c) => (
                      <Badge key={c}>{c}</Badge>
                    ))}
                  </div>
                ) : (
                  <p className="m-0 text-[13px] text-ink3">None declared</p>
                )}
              </div>
              <div className="flex flex-col gap-2 p-4">
                <h3 className="label m-0">MCP servers</h3>
                {agent.mcpServers.length ? (
                  <p className="measured m-0 text-[13px] break-all">
                    {agent.mcpServers.join(', ')}
                  </p>
                ) : (
                  <p className="m-0 text-[13px] text-ink3">None declared</p>
                )}
              </div>
              <div className="flex flex-col gap-2 p-4">
                <h3 className="label m-0">Secret references</h3>
                {secrets.length ? (
                  <dl className="m-0 grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13px]">
                    {secrets.map(([name, ref]) => (
                      <div key={name} className="contents">
                        <dt className="measured break-all text-ink3">{name}</dt>
                        <dd className="measured m-0 break-all">{ref}</dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className="m-0 text-[13px] text-ink3">None declared</p>
                )}
              </div>
            </Card>
          </Section>
          <UsedInPacks agent={agent} />
        </div>
        <aside className="flex min-w-0 flex-col gap-6">
          <SourceFacts source={agent.source} />
          {managed && (
            <VersionHistory kind="agent" id={agent.id} canManage={isAdmin(me.data?.roles)} />
          )}
          <p className="m-0 text-[13px] text-ink3">
            Registration keeps a reusable configuration. It does not start an agent or confirm that
            its backend is installed and signed in.
          </p>
        </aside>
      </div>
    </Page>
  );
}
