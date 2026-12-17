import { Link, useParams } from '@tanstack/react-router';
import { useStudioChanges } from '@/api/studio';
import { BackLink, Page, PageHeader, Skeleton } from '@/components/ui/primitives';

/** Try the work in progress on a real task (UI-SPEC 6.3). */
export function StudioTryPage() {
  const { name } = useParams({ from: '/studio/p/$name/try' });
  const changes = useStudioChanges(name);
  void changes;
  return (
    <Page width="narrow">
      <PageHeader
        title={`Try ${name}`}
        sub="Runs the work in progress on a real task. Nobody else's runs change, and nothing is published."
        back={
          <BackLink>
            <Link to="/studio/p/$name" params={{ name }}>
              {name}
            </Link>
          </BackLink>
        }
      />
      <div className="flex flex-col gap-4" aria-busy="true">
        <Skeleton className="h-28 rounded-card" />
        <Skeleton className="h-12 rounded-card" />
      </div>
    </Page>
  );
}
