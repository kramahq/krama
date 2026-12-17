import { Link, useParams } from '@tanstack/react-router';
import { useStudioChanges } from '@/api/studio';
import { BackLink, Page, PageHeader, Skeleton } from '@/components/ui/primitives';

/** The pack file and the files beside it (UI-SPEC 6.4). The file shown is `?path=`; the pack file by default. */
export function StudioFilePage() {
  const { name } = useParams({ from: '/studio/p/$name/file' });
  const changes = useStudioChanges(name);
  void changes;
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
      <div className="grid gap-6 lg:grid-cols-[280px_minmax(0,1fr)]" aria-busy="true">
        <Skeleton className="h-48 rounded-card" />
        <Skeleton className="h-96 rounded-card max-lg:hidden" />
      </div>
    </Page>
  );
}
