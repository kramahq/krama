import { ApiError } from '@kramahq/sdk';
import type { GitHomeAgent, GitHomeWrite } from '@kramahq/contract';
import { Link } from '@tanstack/react-router';
import { Pencil } from 'lucide-react';
import { useState } from 'react';
import { useGitHomeAgent, useRemoveGitHomeAgent } from '@/api/git-home';
import { GitHomeEditDialog } from '@/components/git-home-edit-dialog';
import { GitHomePushLine } from '@/components/git-home-push';
import { GitHomeUpdateDialog } from '@/components/git-home-update-dialog';
import { ConfirmDialog } from '@/components/ui/overlay';
import {
  Badge,
  Button,
  Card,
  Disclosure,
  Notice,
  Section,
  Skeleton,
  buttonStyle,
} from '@/components/ui/primitives';

const said = (e: unknown) =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Something went wrong';

/**
 * For an agent kept in the git home (origin `home`): change it, see which packs use which version of it and move them,
 * and take it out of the git home. Asked only for such an agent; a person who may not read it sees nothing here.
 */
export function GitHomeAgentPanel({ id }: { id: string }) {
  const query = useGitHomeAgent(id);
  if (query.isPending)
    return (
      <div aria-busy="true">
        <Skeleton className="h-24 rounded-card" />
      </div>
    );
  if (query.isError) {
    if (
      query.error instanceof ApiError &&
      (query.error.status === 403 || query.error.status === 404)
    )
      return null;
    return (
      <Notice tone="bad" title="Could not read it from the git home">
        {said(query.error)}
      </Notice>
    );
  }
  return <Panel agent={query.data} />;
}

function Panel({ agent }: { agent: GitHomeAgent }) {
  const [editing, setEditing] = useState(false);
  const [updating, setUpdating] = useState(false);
  const behind = agent.uses.filter((u) => u.behind && u.canUpdate);

  return (
    <>
      <Section title="Change this agent">
        <div className="flex flex-col gap-3">
          <p className="m-0 text-sm text-ink2">
            A change is saved as a new version in the git home. Packs that use the agent keep the
            version they have until you update them.
          </p>
          <Button
            variant="primary"
            size="lg"
            className="w-full sm:w-auto sm:self-start"
            onClick={() => setEditing(true)}
          >
            <Pencil className="size-4" aria-hidden /> Edit
          </Button>
        </div>
      </Section>

      <Section title="Packs that use it">
        {agent.uses.length === 0 ? (
          <p className="m-0 text-sm text-ink2">No pack uses it yet.</p>
        ) : (
          <div className="flex flex-col gap-3">
            <Card className="overflow-hidden">
              <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
                {agent.uses.map((u) => (
                  <li
                    key={`${u.where}:${u.pack}:${u.agent}`}
                    className="flex min-w-0 flex-col gap-1 p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 text-sm break-words">{u.pack}</span>
                      {u.behind ? (
                        <Badge tone="warn">Update available</Badge>
                      ) : (
                        <span className="text-[13px] text-ink2">Up to date</span>
                      )}
                    </div>
                    <span className="text-[13px] break-words text-ink3">
                      {u.where === 'studio' ? 'In the Studio' : 'In use'}, as {u.agent}
                    </span>
                    <Disclosure quiet title="Details">
                      <p className="m-0 text-[13px] break-words text-ink2">
                        Uses commit <code className="measured">{u.ref.slice(0, 8)}</code>
                      </p>
                    </Disclosure>
                  </li>
                ))}
              </ul>
            </Card>
            {behind.length > 0 && (
              <Button
                variant="secondary"
                size="lg"
                className="w-full sm:w-auto sm:self-start"
                onClick={() => setUpdating(true)}
              >
                {behind.length === 1 ? 'Update 1 pack' : `Update ${behind.length} packs`}
              </Button>
            )}
            {agent.uses.some((u) => u.behind && !u.canUpdate) && (
              <p className="m-0 text-[13px] text-ink2">
                A pack that is in use moves to a newer version with a new version of its own.
              </p>
            )}
          </div>
        )}
      </Section>

      <RemovePart agent={agent} />

      {editing && <GitHomeEditDialog agent={agent} onClose={() => setEditing(false)} />}
      {updating && <GitHomeUpdateDialog agentId={agent.id} onClose={() => setUpdating(false)} />}
    </>
  );
}

function RemovePart({ agent }: { agent: GitHomeAgent }) {
  const remove = useRemoveGitHomeAgent();
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [removed, setRemoved] = useState<GitHomeWrite>();

  const confirm = async () => {
    setProblem(undefined);
    try {
      setRemoved(await remove.mutateAsync(agent.id));
      setAsking(false);
    } catch (err) {
      setProblem(said(err));
    }
  };

  return (
    <Disclosure title="More options">
      <div className="flex flex-col gap-3">
        <h3 className="m-0 text-sm font-medium">Remove from the git home</h3>
        {removed ? (
          <div className="flex flex-col gap-3">
            <p className="m-0 text-sm text-ink">{`${agent.name} is taken out of the git home.`}</p>
            <GitHomePushLine
              push={removed.push}
              repository={removed.repository}
              retry
              size="compact"
            />
            <Link
              to="/agent-catalogue"
              className={`${buttonStyle({ variant: 'secondary' })} w-full sm:w-auto sm:self-start`}
            >
              Back to the catalogue
            </Link>
          </div>
        ) : (
          <>
            <p className="m-0 text-[13px] text-ink2">
              It is taken out as a new commit. Earlier versions stay in the history.
            </p>
            {agent.removeBlocked && (
              <Notice tone="warn">
                <span className="break-words" id="home-remove-blocked">
                  {agent.removeBlocked}
                </span>
              </Notice>
            )}
            <Button
              variant="danger"
              className="w-full sm:w-auto sm:self-start"
              disabled={!!agent.removeBlocked}
              aria-describedby={agent.removeBlocked ? 'home-remove-blocked' : undefined}
              onClick={() => setAsking(true)}
            >
              Remove from the git home
            </Button>
          </>
        )}
      </div>
      <ConfirmDialog
        open={asking}
        title={`Remove ${agent.name} from the git home?`}
        confirmLabel="Remove it"
        busy={remove.isPending}
        onCancel={() => !remove.isPending && setAsking(false)}
        onConfirm={() => void confirm()}
      >
        <div className="flex flex-col gap-3">
          <p className="m-0">
            It is taken out as a new commit. Earlier versions stay in the repository&apos;s history.
          </p>
          {problem && (
            <Notice tone="bad">
              <span className="break-words">{problem}</span>
            </Notice>
          )}
        </div>
      </ConfirmDialog>
    </Disclosure>
  );
}
