import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { StudioDocument } from '@kramahq/contract';
import { FileText } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useCatalogPackDocument, useStudioOptions } from '@/api/studio';
import { AgentDetailsDialog } from '@/components/studio/agent-details-dialog';
import { TeamFacts } from '@/components/studio/team-facts';
import { TeamMap, TeamMapSkeleton } from '@/components/team-map';
import type { StudioViewTab } from '@/components/studio/types';
import { WorkRead } from '@/components/studio/work-read';
import {
  BackLink,
  Badge,
  Button,
  Page,
  PageHeader,
  Tabs,
  LinkButton,
} from '@/components/ui/primitives';
import { ClampedText } from '@/components/clamped-text';
import { agentOf } from '@/lib/studio';
import { teamOfOutline } from '@/lib/team-map';
import { LoadError } from '../errors';

const back = (
  <BackLink>
    <Link to="/studio">Studio</Link>
  </BackLink>
);

/** The pack file, and the files beside it listed (they are not loaded here). */
function PackFileRead({ document }: { document: StudioDocument }) {
  const folders = new Map<string, string[]>();
  for (const f of document.files) {
    const at = f.path.lastIndexOf('/');
    const folder = at < 0 ? '' : f.path.slice(0, at);
    folders.set(folder, [...(folders.get(folder) ?? []), f.path.slice(at + 1)]);
  }
  return (
    <div className="grid gap-6 lg:grid-cols-[280px_minmax(0,1fr)] lg:items-start">
      <nav aria-label="Files" className="order-2 flex min-w-0 flex-col gap-3 lg:order-1">
        <div className="flex items-center gap-2 rounded-control border border-ink bg-hover px-3 py-2">
          <FileText className="size-4 shrink-0 text-ink2" aria-hidden />
          <span className="measured min-w-0 text-[13px] break-all">krama-pack.yaml</span>
        </div>
        {document.files.length > 0 && (
          <div className="flex flex-col gap-2">
            <p className="m-0 text-[13px] text-ink3">
              The files beside it. They are not opened here; a copy of the pack lets you read and
              change them.
            </p>
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {[...folders.entries()].map(([folder, names]) => (
                <li key={folder} className="flex flex-col gap-0.5">
                  {folder && (
                    <span className="measured text-xs break-all text-ink3">{folder}/</span>
                  )}
                  <ul className="m-0 flex list-none flex-col p-0 pl-3">
                    {names.map((n) => (
                      <li key={n} className="measured text-[13px] break-all text-ink2">
                        {n}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          </div>
        )}
      </nav>
      <pre className="measured scroll-thin order-1 m-0 max-h-[70dvh] min-w-0 overflow-auto panel p-4 text-xs leading-5 whitespace-pre lg:order-2">
        {document.text}
      </pre>
    </div>
  );
}

/** Read a pack that is installed here, without changing it: the team, how it works, and its file. */
export function StudioViewPage() {
  const { packId } = useParams({ from: '/studio/view/$packId' });
  const search = useSearch({ from: '/studio/view/$packId' });
  const navigate = useNavigate();
  const options = useStudioOptions();
  const doc = useCatalogPackDocument(packId);
  const [open, setOpen] = useState<string>();
  const tab: StudioViewTab = search.tab ?? 'team';
  const listed = options.data?.packs.find((p) => p.packId === packId);

  // One of the Studio's own is opened where it can be changed.
  useEffect(() => {
    if (listed?.studio)
      void navigate({ to: '/studio/p/$name', params: { name: listed.name }, replace: true });
  }, [listed, navigate]);

  if (doc.isError)
    return (
      <Page>
        <PageHeader title="Pack" back={back} />
        <LoadError error={doc.error} retry={() => void doc.refetch()} />
      </Page>
    );

  const document = doc.data;
  const description =
    listed?.description ??
    (typeof document?.manifest?.description === 'string' ? document.manifest.description : '');
  const setTab = (t: StudioViewTab) =>
    void navigate({
      to: '/studio/view/$packId',
      params: { packId },
      search: t === 'team' ? {} : { tab: t },
      replace: true,
    });

  return (
    <Page>
      <PageHeader
        back={back}
        title={document?.name ?? listed?.name ?? packId}
        sub={
          <div className="flex flex-col gap-2">
            {description && <ClampedText className="max-w-[40rem]">{description}</ClampedText>}
            <span>
              <Badge>Installed, read only</Badge>
            </span>
          </div>
        }
      >
        <LinkButton>
          <Link to="/runs/new" search={{ pack: packId }}>
            Start a run
          </Link>
        </LinkButton>
        <LinkButton variant="primary">
          <Link to="/studio/new" search={{ from: packId }}>
            Make my own copy
          </Link>
        </LinkButton>
      </PageHeader>
      <Tabs
        label="Parts of the pack"
        idPrefix="studio-view"
        value={tab}
        onChange={setTab}
        options={[
          { value: 'team', label: 'Team' },
          { value: 'work', label: 'How it works' },
          { value: 'file', label: 'Pack file' },
        ]}
        className="-mx-4 mb-6 px-4 md:mx-0 md:px-0"
      />
      <div role="tabpanel" aria-labelledby={`studio-view-${tab}`} className="min-w-0">
        {!document ? (
          <div className="panel p-4 md:p-6">
            <TeamMapSkeleton />
          </div>
        ) : tab === 'team' ? (
          <div className="panel flex flex-col gap-4 p-4 md:p-6">
            <TeamMap
              agents={teamOfOutline(document.outline, document.issues)}
              actions={(a) =>
                agentOf(document.outline, a.id) && (
                  <Button size="sm" onClick={() => setOpen(a.id)}>
                    Read its instructions
                  </Button>
                )
              }
            />
            <TeamFacts outline={document.outline} onShowWork={() => setTab('work')} />
          </div>
        ) : tab === 'work' ? (
          <WorkRead outline={document.outline} />
        ) : (
          <PackFileRead document={document} />
        )}
      </div>
      {document && (
        <AgentDetailsDialog
          outline={document.outline}
          agentId={open}
          onClose={() => setOpen(undefined)}
        />
      )}
    </Page>
  );
}
