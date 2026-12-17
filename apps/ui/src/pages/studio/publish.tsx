import { Link, useParams } from '@tanstack/react-router';
import { useStudioChanges } from '@/api/studio';
import { BackLink, Page, PageHeader, Skeleton } from '@/components/ui/primitives';

/** Review and publish (UI-SPEC 6.2), and allow a version that waits (its "allow" mode). */
export function StudioPublishPage() {
  const { name } = useParams({ from: '/studio/p/$name/publish' });
  const changes = useStudioChanges(name);
  void changes;
  return (
    <Page width="narrow">
      <PageHeader
        title={`Publish ${name}`}
        back={
          <BackLink>
            <Link to="/studio/p/$name" params={{ name }}>
              {name}
            </Link>
          </BackLink>
        }
      />
      <div className="flex flex-col gap-4" aria-busy="true">
        <Skeleton className="h-32 rounded-card" />
        <Skeleton className="h-20 rounded-card" />
      </div>
    </Page>
  );
}
