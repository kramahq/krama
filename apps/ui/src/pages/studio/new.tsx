import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/base/input';
import { Checkbox } from '@/components/ui/primitives';
import { Textarea } from '@/components/ui/base/textarea';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import type { CreateStudioPack } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { useId, useState, type FormEvent } from 'react';
import { useGitHome } from '@/api/git-home';
import { useCreateStudioPack, useStudioOptions } from '@/api/studio';
import { ChoiceList } from '@/components/ui/choice-list';
import {
  BackLink,
  Button,
  Disclosure,
  Field,
  Notice,
  Page,
  PageHeader,
  Skeleton,
  LinkButton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { PACK_NAME_MAX, nameFromDescription, packNameProblem } from '@/lib/studio';

const BLANK = 'blank';

/** Start a pack: what the team is for, its name, and what it starts from. */
export function StudioNewPage() {
  const id = useId();
  const navigate = useNavigate();
  const toast = useToast();
  const search = useSearch({ from: '/studio/new' });
  const options = useStudioOptions();
  const create = useCreateStudioPack();
  const gitHome = useGitHome();
  const repositories = gitHome.data?.repositories ?? [];
  const hasHome = repositories.length > 0;
  const defaultRepository = (repositories.find((r) => r.default) ?? repositories[0])?.name;
  const [keepInHome, setKeepInHome] = useState(true);
  const [repositoryChosen, setRepositoryChosen] = useState<string>();
  const repository = repositoryChosen ?? defaultRepository ?? '';

  const [description, setDescription] = useState('');
  // The name follows the description until the person writes one themselves.
  const [ownName, setOwnName] = useState<string>();
  const name = ownName ?? nameFromDescription(description);
  const [nameLeft, setNameLeft] = useState(false);
  const [descriptionLeft, setDescriptionLeft] = useState(false);
  const [serverNameError, setServerNameError] = useState<string>();
  const [chosen, setChosen] = useState<string>();
  const from = chosen ?? search.from ?? BLANK;

  const packs = options.data?.packs ?? [];
  const nameProblem = serverNameError ?? packNameProblem(name);
  const descriptionProblem = description.trim()
    ? undefined
    : 'Say in a sentence what the team is for';

  function submit(e: FormEvent) {
    e.preventDefault();
    setNameLeft(true);
    setDescriptionLeft(true);
    if (nameProblem || descriptionProblem || create.isPending) return;
    const source = packs.find((p) => p.packId === from);
    const body: CreateStudioPack = {
      name,
      description: description.trim(),
      from: !source
        ? { kind: 'blank' }
        : source.studio
          ? { kind: 'studio', name: source.name }
          : { kind: 'pack', packId: source.packId },
      ...(hasHome && !keepInHome
        ? { repository: null }
        : hasHome && repository && repository !== defaultRepository
          ? { repository }
          : {}),
    };
    create.mutate(body, {
      onSuccess: (pack) => {
        toast.ok('Pack created');
        void navigate({ to: '/studio/p/$name', params: { name: pack.name } });
      },
      onError: (err) => {
        if (err instanceof ApiError && err.status === 409) setServerNameError(err.message);
        else if (err instanceof ApiError && err.status === 422) {
          const onName = err.problem?.errors?.find((x) => x.field.endsWith('name'));
          if (onName) setServerNameError(onName.message);
        }
      },
    });
  }

  const otherError =
    create.isError &&
    !(create.error instanceof ApiError && create.error.status === 409) &&
    !serverNameError;

  return (
    <Page width="narrow">
      <PageHeader
        title="New pack"
        back={
          <BackLink>
            <Link to="/studio">Studio</Link>
          </BackLink>
        }
      />
      <form onSubmit={submit} noValidate className="panel flex flex-col gap-6 p-4 md:p-6">
        <Field
          label="What is this team for?"
          htmlFor={`${id}-description`}
          hint="One or two sentences. It is shown wherever the pack is listed."
          error={descriptionLeft ? descriptionProblem : undefined}
        >
          <Textarea
            id={`${id}-description`}
            rows={3}
            required
            autoFocus
            value={description}
            maxLength={2000}
            onChange={(e) => setDescription(e.target.value)}
            onBlur={() => setDescriptionLeft(true)}
            aria-invalid={descriptionLeft && !!descriptionProblem}
            className="w-full"
          />
        </Field>

        <Field
          label="Name"
          htmlFor={`${id}-name`}
          hint="Lowercase letters, digits and hyphens. It cannot be changed later."
          error={nameLeft || serverNameError ? nameProblem : undefined}
        >
          <Input
            id={`${id}-name`}
            value={name}
            maxLength={PACK_NAME_MAX}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => {
              setOwnName(e.target.value);
              setServerNameError(undefined);
            }}
            onBlur={() => setNameLeft(true)}
            aria-invalid={(nameLeft || !!serverNameError) && !!nameProblem}
            className="measured w-full"
          />
        </Field>

        <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
          <legend className="mb-1.5 p-0 text-[13px] font-medium text-ink">Start from</legend>
          {options.isError ? (
            <Notice
              tone="bad"
              title="The packs to copy did not load"
              action={
                <Button size="sm" onClick={() => void options.refetch()}>
                  Try again
                </Button>
              }
            >
              You can still start from nothing. {options.error.message}
            </Notice>
          ) : null}
          {options.isLoading ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-14 rounded-control" />
              <Skeleton className="h-14 rounded-control" />
              <Skeleton className="h-14 rounded-control" />
            </div>
          ) : (
            <ChoiceList
              label="Start from"
              value={from}
              onChange={setChosen}
              options={[
                { value: BLANK, title: 'Nothing: a lead, and you add the team' },
                ...packs.map((p) => ({
                  value: p.packId,
                  title: `Copy ${p.name}`,
                  help: p.description,
                })),
              ]}
            />
          )}
        </fieldset>

        {hasHome && (
          <div className="flex flex-col gap-2">
            <p className="m-0 text-[13px] text-ink2">
              {keepInHome
                ? 'It will be kept in the git home.'
                : 'It will not be kept in the git home.'}
            </p>
            <Disclosure title="More options">
              <div className="flex flex-col gap-4 pt-2">
                <label className="flex min-h-11 cursor-pointer items-center gap-3 self-start text-sm">
                  <Checkbox
                    checked={keepInHome}
                    onChange={(e) => setKeepInHome(e.target.checked)}
                  />
                  Keep it in the git home
                </label>
                {repositories.length > 1 && keepInHome && (
                  <Field label="Repository" htmlFor={`${id}-repository`}>
                    <Select
                      id={`${id}-repository`}
                      value={repository}
                      onChange={(e) => setRepositoryChosen(e.target.value)}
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
          </div>
        )}

        {otherError && (
          <Notice tone="bad" title="The pack was not created">
            {create.error?.message}
          </Notice>
        )}

        <div className="sticky bottom-0 z-10 -mx-4 flex items-center gap-2 dock -mb-4 rounded-b-[23px] px-4 py-3 md:-mx-6 md:-mb-6 md:px-6">
          <Button
            type="submit"
            variant="primary"
            size="lg"
            busy={create.isPending}
            className="max-sm:flex-1"
          >
            Create pack
          </Button>
          <LinkButton variant="ghost" size="lg">
            <Link to="/studio">Cancel</Link>
          </LinkButton>
        </div>
      </form>
    </Page>
  );
}
