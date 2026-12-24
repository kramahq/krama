import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/base/input';
import type { StudioChange, StudioChangeResult, StudioOutlineAgent } from '@kramahq/contract';
import { Check } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { useGitHome } from '@/api/git-home';
import type { StudioChanges } from '@/api/studio';
import { GitHomePushLine } from '@/components/git-home-push';
import { Dialog } from '@/components/ui/overlay';
import { Button, Disclosure, Field, Notice } from '@/components/ui/primitives';
import { agentIdProblem } from '@/lib/studio';

export interface MakeIndependentDialogProps {
  agent: StudioOutlineAgent;
  changes: StudioChanges;
  onClose: () => void;
  /**
   * `copy`: the agent is taken from git somewhere else (a reviewed agent, pinned so a team cannot change it), so what is
   * made is an editable copy in the git home, and this pack then uses the copy.
   */
  mode?: 'independent' | 'copy';
}

/**
 * "Make independent": a plain confirmation, then the two steps with how each went (saved to the git home, pushed), in
 * the same dialog. A refusal stays on the confirmation, so the name can be changed.
 */
export function MakeIndependentDialog({
  agent,
  changes,
  onClose,
  mode = 'independent',
}: MakeIndependentDialogProps) {
  const copy = mode === 'copy';
  const id = useId();
  const home = useGitHome();
  const repositories = home.data?.repositories ?? [];
  const defaultRepository = (repositories.find((r) => r.default) ?? repositories[0])?.name;
  const role = agent.role || agent.id;

  const [name, setName] = useState(agent.id);
  const [chosen, setChosen] = useState<string>();
  const repository = chosen ?? defaultRepository ?? '';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<StudioChangeResult>();
  const problem = name === agent.id ? undefined : agentIdProblem(name);

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (busy || problem) return;
    setBusy(true);
    setError(undefined);
    const change: StudioChange = {
      op: 'makeIndependent',
      agent: agent.id,
      ...(name !== agent.id ? { name } : {}),
      ...(repository && repository !== defaultRepository ? { repository } : {}),
    };
    try {
      await changes.flush();
      setResult(await changes.send(change));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'It was not done.');
    } finally {
      setBusy(false);
    }
  }

  if (result) {
    const write = result.home?.[0];
    return (
      <Dialog
        open
        onClose={onClose}
        title={copy ? `A copy of ${role} is kept` : `${role} is independent`}
        footer={
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className="flex flex-col gap-4 pb-2">
          <ol className="m-0 flex list-none flex-col gap-3 p-0">
            <li className="flex flex-col gap-1">
              <span className="flex items-center gap-2 text-sm text-ink">
                <Check className="size-4 shrink-0 text-ok" aria-hidden />
                Saved to the git home
              </span>
              {write && (
                <div className="pl-6">
                  <Disclosure quiet title="Details">
                    <p className="m-0 text-[13px] break-words text-ink2">
                      Directory <code className="measured break-all">{write.dir}</code>
                    </p>
                    <p className="m-0 text-[13px] break-words text-ink2">
                      Commit <code className="measured">{write.sha.slice(0, 8)}</code>
                    </p>
                  </Disclosure>
                </div>
              )}
            </li>
            {write && (
              <li className="pl-6" aria-label="The push">
                <GitHomePushLine
                  push={write.push}
                  repository={write.repository}
                  retry
                  size="compact"
                />
              </li>
            )}
          </ol>
          {write?.push.state === 'push_failed' && (
            <p className="m-0 text-sm text-ink2">
              Nothing is lost. The agent works here; it reaches the repository when the push works.
            </p>
          )}
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title={copy ? `Make an editable copy of ${role}?` : `Make ${role} independent?`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void submit()}>
            {busy ? 'Saving…' : copy ? 'Make a copy' : 'Make independent'}
          </Button>
        </>
      }
    >
      <form noValidate className="flex flex-col gap-4 pb-2" onSubmit={(e) => void submit(e)}>
        {error && <Notice tone="bad">{error}</Notice>}
        {copy ? (
          <div className="flex flex-col gap-1 text-sm">
            <p className="m-0">
              A copy of this agent is kept in your git home, where you can change it.
            </p>
            <p className="m-0">This pack then uses the copy; the original is not changed.</p>
          </div>
        ) : (
          <div className="flex flex-col gap-1 text-sm">
            <p className="m-0">It is saved to the git home as an agent of its own.</p>
            <p className="m-0">This pack keeps using it, by reference.</p>
            <p className="m-0">Other packs can then add it from Find an agent.</p>
          </div>
        )}
        <Disclosure title="More options">
          <div className="flex flex-col gap-4 pt-2">
            <Field
              label="Name in the git home"
              htmlFor={`${id}-name`}
              hint="Lowercase letters, digits and hyphens."
              error={problem}
            >
              <Input
                id={`${id}-name`}
                value={name}
                maxLength={63}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => {
                  setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'));
                  setError(undefined);
                }}
                aria-invalid={!!problem}
                className="measured w-full"
              />
            </Field>
            {repositories.length > 1 && (
              <Field label="Repository" htmlFor={`${id}-repository`}>
                <Select
                  id={`${id}-repository`}
                  value={repository}
                  onChange={(e) => setChosen(e.target.value)}
                  className="w-full"
                >
                  {repositories.map((r) => (
                    <option key={r.name} value={r.name}>
                      {r.name}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
          </div>
        </Disclosure>
      </form>
    </Dialog>
  );
}
