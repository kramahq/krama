import { Link, useParams } from '@tanstack/react-router';
import { useStudioChanges, useStudioDocument } from '@/api/studio';
import { BackLink, Page, PageHeader, RoleChip, Skeleton } from '@/components/ui/primitives';
import { SaveState } from '@/components/ui/save-state';
import { roleOf } from '@/lib/studio';

/** One agent of a pack (UI-SPEC 6.1): what it does, its instructions, what it runs on, who it works with. */
export function StudioAgentPage() {
  const { name, agentId } = useParams({ from: '/studio/p/$name/agent/$agentId' });
  const document = useStudioDocument(name);
  const changes = useStudioChanges(name);
  const role = document.data ? roleOf(document.data.outline, agentId) : agentId;
  return (
    <Page width="narrow">
      <PageHeader
        title={role}
        back={
          <BackLink>
            <Link to="/studio/p/$name" params={{ name }}>
              {name}
            </Link>
          </BackLink>
        }
        sub={
          <div className="flex flex-col gap-2">
            <span>
              <RoleChip role={agentId} />
            </span>
            <SaveState
              state={changes.state}
              pending={changes.pending}
              lastSavedAt={changes.lastSavedAt}
              error={changes.error}
            />
          </div>
        }
      />
      <div className="flex flex-col gap-4" aria-busy="true">
        <Skeleton className="h-24 rounded-card" />
        <Skeleton className="h-64 rounded-card" />
      </div>
    </Page>
  );
}
