import { ApiError } from '@kramahq/sdk';
import type { GitHomeRepository, OrgSecretView, SetGitHomeRepository } from '@kramahq/contract';
import { Link } from '@tanstack/react-router';
import { GitBranch, Plus } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useGitHome, useRemoveGitHomeRepository, useSetGitHomeRepository } from '@/api/git-home';
import { useMe, useOrgSecrets } from '@/api/queries';
import { GitHomePushLine } from '@/components/git-home-push';
import { ConfirmDialog, Dialog } from '@/components/ui/overlay';
import {
  Badge,
  Button,
  Card,
  Disclosure,
  EmptyState,
  Field,
  Notice,
  Page,
  PageHeader,
  Skeleton,
} from '@/components/ui/primitives';
import { relativeTime } from '@/lib/format';
import { isAdmin } from '@/lib/roles';
import { LoadError } from './errors';

const said = (e: unknown) =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Something went wrong';

const NAME_OK = /^[a-z0-9][a-z0-9-]{0,62}$/;
const TOKEN_IN_ADDRESS =
  'Take the user name or token out of the address and name a secret instead.';

/** An address that carries a user name, a password or a query. The server refuses it too; this says so sooner. */
const addressProblem = (url: string): string | undefined =>
  /^https?:\/\/[^/]*@/i.test(url) || url.includes('?') ? TOKEN_IN_ADDRESS : undefined;

/**
 * Settings, Git home. For a person who uses the app: where what is made here is kept and whether it got there, with a
 * way to try again. For an administrator, behind "Details": the address, branch, secret and commit, and the controls to
 * add, change or stop using a repository.
 */
export function GitHomePage() {
  const home = useGitHome();
  const me = useMe();
  const [editing, setEditing] = useState<GitHomeRepository | 'new' | null>(null);
  const [removing, setRemoving] = useState<GitHomeRepository | null>(null);
  const repositories = home.data?.repositories ?? [];
  const admin = isAdmin(me.data?.roles) && !!home.data?.canEdit;

  return (
    <Page>
      <div className="flex w-full max-w-3xl flex-col">
        <PageHeader title="Git home" sub="Where what is made here is kept">
          {admin && repositories.length > 0 && (
            <Button variant="primary" onClick={() => setEditing('new')}>
              <Plus className="size-4" aria-hidden /> Add a repository
            </Button>
          )}
        </PageHeader>

        <div className="flex flex-col gap-4">
          <p className="m-0 text-ink2">
            Agents and packs made in this app are saved to a git repository, so they have a history
            and can be shared.
          </p>
          {home.isPending && (
            <Card className="flex flex-col gap-3 p-4">
              <Skeleton className="h-10" />
              <Skeleton className="h-10" />
            </Card>
          )}
          {home.isError && <LoadError error={home.error} retry={() => void home.refetch()} />}
          {home.data && repositories.length === 0 && (
            <Card>
              <EmptyState
                icon={<GitBranch aria-hidden />}
                title="No git home yet"
                action={
                  admin ? (
                    <Button variant="primary" onClick={() => setEditing('new')}>
                      <Plus className="size-4" aria-hidden /> Add a repository
                    </Button>
                  ) : undefined
                }
              >
                {admin
                  ? 'Add a repository and what is made here will be saved to it.'
                  : 'An administrator sets this up.'}
              </EmptyState>
            </Card>
          )}
          {repositories.map((r) => (
            <RepositoryCard
              key={r.name}
              repo={r}
              admin={admin}
              onChange={() => setEditing(r)}
              onRemove={() => setRemoving(r)}
            />
          ))}
        </div>
      </div>

      {editing && (
        <RepositoryDialog
          repo={editing === 'new' ? null : editing}
          others={repositories.filter((r) => r.name !== (editing === 'new' ? '' : editing.name))}
          onClose={() => setEditing(null)}
        />
      )}
      {removing && <RemoveDialog repo={removing} onClose={() => setRemoving(null)} />}
    </Page>
  );
}

function RepositoryCard({
  repo,
  admin,
  onChange,
  onRemove,
}: {
  repo: GitHomeRepository;
  admin: boolean;
  onChange: () => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const head = repo.push.head?.slice(0, 8);
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="m-0 min-w-0 text-base font-medium break-all">{repo.name}</h2>
        {repo.default && <Badge>Default</Badge>}
      </div>
      <GitHomePushLine push={repo.push} repository={repo.name} retry size="full" />
      <Disclosure title="Details" quiet open={open} onOpenChange={setOpen}>
        {open && (
          <div className="flex flex-col gap-3">
            <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-3 rounded-control bg-panel p-3 sm:grid-cols-2">
              <Item label="Address">
                <span className="measured break-all">{repo.url}</span>
              </Item>
              <Item label="Branch">
                <span className="measured break-all">{repo.branch}</span>
              </Item>
              <Item label="Pushed with">
                {repo.credential
                  ? `Pushed with the secret ${repo.credential}`
                  : "Pushed with this server's own git access"}
              </Item>
              <Item label="Newest commit">
                {head ? <span className="measured">{head}</span> : 'None yet'}
              </Item>
              <Item label="Last pushed">
                {repo.push.pushedAt ? relativeTime(repo.push.pushedAt) : 'Never'}
              </Item>
            </dl>
            {admin && (
              <div className="flex flex-col gap-2 sm:flex-row">
                <Button size="sm" onClick={onChange}>
                  Change
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-ink2 hover:text-bad"
                  onClick={onRemove}
                >
                  Stop using this repository
                </Button>
              </div>
            )}
          </div>
        )}
      </Disclosure>
    </Card>
  );
}

function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="label">{label}</dt>
      <dd className="m-0 text-[13px] break-words">{children}</dd>
    </div>
  );
}

/** Add a repository, or change one. One field is enough; the rest is under "More options". */
function RepositoryDialog({
  repo,
  others,
  onClose,
}: {
  repo: GitHomeRepository | null;
  others: GitHomeRepository[];
  onClose: () => void;
}) {
  const save = useSetGitHomeRepository();
  const secrets = useOrgSecrets();
  const changing = repo !== null;
  const first = !changing && others.length === 0;
  const [url, setUrl] = useState(repo?.url ?? '');
  const [name, setName] = useState(repo?.name ?? (first ? 'main' : ''));
  const [branch, setBranch] = useState(repo?.branch ?? 'main');
  const [credential, setCredential] = useState(repo?.credential ?? '');
  const [makeDefault, setMakeDefault] = useState(repo?.default ?? false);
  const [more, setMore] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [nameProblem, setNameProblem] = useState<string | undefined>();

  const names = [
    ...new Set([
      ...((secrets.data?.items ?? []) as OrgSecretView[]).map((s) => s.name),
      ...(repo?.credential ? [repo.credential] : []),
    ]),
  ];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const address = url.trim();
    const finalName = name.trim();
    setProblem(undefined);
    setNameProblem(undefined);
    if (!address) {
      setProblem('Enter the address of the repository.');
      return;
    }
    const bad = addressProblem(address);
    if (bad) {
      setProblem(bad);
      return;
    }
    if (!NAME_OK.test(finalName)) {
      setNameProblem(
        finalName ? 'Use lowercase letters, digits and hyphens.' : 'Give the repository a name.',
      );
      setMore(true);
      return;
    }
    const body: SetGitHomeRepository = {
      url: address,
      ...((changing || branch.trim() !== 'main') && branch.trim() ? { branch: branch.trim() } : {}),
      ...(credential ? { credential } : changing && repo.credential ? { credential: null } : {}),
      ...(makeDefault && !repo?.default ? { default: true } : {}),
    };
    try {
      await save.mutateAsync({ name: finalName, body });
      onClose();
    } catch (err) {
      setProblem(said(err));
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={changing ? `Change ${repo.name}` : 'Add a repository'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form="git-home-form" variant="primary" busy={save.isPending}>
            Save
          </Button>
        </>
      }
    >
      <form id="git-home-form" onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        <Field
          label="Repository address"
          htmlFor="gh-url"
          hint="An empty repository you can write to. Do not put a password or token in the address."
          error={problem}
        >
          <input
            id="gh-url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://github.com/your-org/krama-home.git"
            autoComplete="off"
            spellCheck={false}
            className="measured w-full"
            data-autofocus
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? 'gh-url-error' : 'gh-url-hint'}
          />
        </Field>
        <Disclosure title="More options" open={more} onOpenChange={setMore}>
          {more && (
            <div className="flex flex-col gap-4">
              <Field
                label="Name"
                htmlFor="gh-name"
                hint={
                  changing
                    ? 'The name cannot be changed.'
                    : 'Lowercase letters, digits and hyphens. Packs refer to the repository by it.'
                }
                error={nameProblem}
              >
                <input
                  id="gh-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  readOnly={changing}
                  autoComplete="off"
                  className="measured w-full"
                />
              </Field>
              <Field label="Branch" htmlFor="gh-branch">
                <input
                  id="gh-branch"
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  className="measured w-full"
                />
              </Field>
              <Field
                label="Secret to push with"
                htmlFor="gh-secret"
                hint={
                  <>
                    The secret holds a token that may write to the repository. Add one under{' '}
                    <Link to="/settings/credentials">Credentials</Link>.
                  </>
                }
              >
                <select
                  id="gh-secret"
                  value={credential}
                  onChange={(e) => setCredential(e.target.value)}
                  className="w-full"
                >
                  <option value="">None: use this server&apos;s own git access</option>
                  {names.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </Field>
              {others.length > 0 && (
                <label className="flex min-h-10 items-center gap-2 text-sm text-ink">
                  <input
                    type="checkbox"
                    checked={makeDefault}
                    onChange={(e) => setMakeDefault(e.target.checked)}
                  />
                  Use as the default
                </label>
              )}
            </div>
          )}
        </Disclosure>
      </form>
    </Dialog>
  );
}

function RemoveDialog({ repo, onClose }: { repo: GitHomeRepository; onClose: () => void }) {
  const remove = useRemoveGitHomeRepository();
  const [problem, setProblem] = useState<string | undefined>();
  const confirm = async () => {
    setProblem(undefined);
    try {
      await remove.mutateAsync(repo.name);
      onClose();
    } catch (err) {
      setProblem(said(err));
    }
  };
  return (
    <ConfirmDialog
      open
      title={`Stop using ${repo.name}?`}
      confirmLabel="Stop using it"
      busy={remove.isPending}
      onConfirm={() => void confirm()}
      onCancel={onClose}
    >
      <div className="flex flex-col gap-3">
        <p className="m-0">
          Packs that refer to it keep working. Nothing is deleted from the repository.
        </p>
        {problem && (
          <Notice tone="bad">
            <span className="break-words">{problem}</span>
          </Notice>
        )}
      </div>
    </ConfirmDialog>
  );
}
