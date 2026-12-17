import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useStudioChanges, useStudioDocument, useStudioOptions, useStudioPack } from '@/api/studio';
import { ChangesTab } from '@/components/studio/tab-changes';
import { CheckTab } from '@/components/studio/tab-check';
import { TeamTab } from '@/components/studio/tab-team';
import { WorkTab } from '@/components/studio/tab-work';
import type { StudioTab, StudioTabProps } from '@/components/studio/types';
import { BackLink, Badge, Page, PageHeader, Skeleton, Tabs } from '@/components/ui/primitives';
import { SaveState } from '@/components/ui/save-state';
import { packStateWords } from '@/lib/studio';
import { LoadError } from '../errors';

const back = (
  <BackLink>
    <Link to="/studio">Studio</Link>
  </BackLink>
);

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
  const changes = useStudioChanges(name);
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
  const props: StudioTabProps | undefined =
    pack.data && document.data && options.data
      ? { name, pack: pack.data, document: document.data, options: options.data, changes }
      : undefined;

  return (
    <Page>
      <PageHeader
        back={back}
        title={name}
        sub={
          <div className="flex flex-col gap-2">
            {pack.data ? (
              pack.data.description && <span>{pack.data.description}</span>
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
          </div>
        }
      />
      <Tabs
        label="Parts of the pack"
        idPrefix="studio-pack"
        value={tab}
        onChange={setTab}
        options={[
          { value: 'team', label: 'Team' },
          { value: 'work', label: 'How it works' },
          { value: 'changes', label: 'Changes' },
          { value: 'check', label: 'Check', ...(errors > 0 ? { count: errors } : {}) },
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
    </Page>
  );
}
