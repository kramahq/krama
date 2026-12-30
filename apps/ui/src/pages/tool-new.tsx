import { Input } from '@/components/ui/base/input';
import { Textarea } from '@/components/ui/base/textarea';
import type { AddTool, Tool, ToolKeyAs, ToolRisk } from '@kramahq/contract';
import { readServer } from '@/lib/tool-entry';
import { KeyAsFields, keyAsProblem } from '@/components/studio/key-as';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useMe } from '@/api/queries';
import { useAddTool, useTool, useUpdateTool } from '@/api/tools';
import { ChoiceList } from '@/components/ui/choice-list';
import {
  BackLink,
  Button,
  Checkbox,
  Disclosure,
  Field,
  Notice,
  Page,
  PageHeader,
  Segmented,
  Skeleton,
  LinkButton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { isAdmin } from '@/lib/roles';
import { studioFieldErrors } from '@/lib/studio';
import { RISK, linesOf, toolIdFrom } from '@/lib/tool-words';

const back = (
  <BackLink>
    <Link to="/tools">Tools</Link>
  </BackLink>
);

const PACKAGE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HOST = /^(\*\.)?[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;
const ID = /^[a-z][a-z0-9-]{0,62}$/;

const RISK_HELP: Record<ToolRisk, string> = {
  read: 'It looks things up. It cannot change or send anything.',
  write: 'It can change files, records or pages.',
  send: 'It can send what the agent gives it to places you do not choose.',
};

type Where = 'package' | 'server';
type FieldName =
  | 'name'
  | 'purpose'
  | 'package'
  | 'version'
  | 'url'
  | 'serverVersion'
  | 'tokenVariable'
  | 'risk'
  | 'hosts'
  | 'secrets'
  | 'id'
  | 'homepage';

const isUrl = (v: string) => {
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

/** The wiring a control needs so a screen reader reads its error, or its hint when there is no error. */
const described = (id: string, error: string | undefined, hint?: boolean) => ({
  'aria-invalid': error ? true : undefined,
  'aria-describedby': error ? `${id}-error` : hint ? `${id}-hint` : undefined,
});

/**
 * Library, Tools, Add a tool. An administrator describes a tool from outside in plain terms: what it is for, where it
 * is, what it can do and what it reaches. Adding it allows it: they have just said what that means. Where a second person
 * looks first, "More options" adds it without allowing it.
 */
export function ToolNewPage() {
  return <ToolFormPage title="Add a tool" />;
}

/** The same form for a tool the organisation added. What changes is not in use until an administrator allows it again. */
export function ToolEditPage() {
  const { id } = useParams({ from: '/tools/$id/edit' });
  const tool = useTool(id);
  const read = tool.data && readServer(tool.data.server);
  const cannot =
    tool.data &&
    (tool.data.origin !== 'org'
      ? `${tool.data.name} ships with Krama and changes with it. Add a tool of your own to describe one differently.`
      : read
        ? undefined
        : `${tool.data.name} has settings this form cannot show. Remove it and add it again.`);
  return (
    <ToolFormPage
      title={tool.data ? `Edit ${tool.data.name}` : 'Edit the tool'}
      loading={tool.isPending}
      problem={tool.isError ? 'The tool did not load. Reload the page to try again.' : cannot}
      edit={tool.data && read ? { tool: tool.data, read } : undefined}
    />
  );
}

type Edit = { tool: Tool; read: NonNullable<ReturnType<typeof readServer>> };

function ToolFormPage({
  title,
  loading,
  problem,
  edit,
}: {
  title: string;
  loading?: boolean;
  problem?: string | undefined;
  edit?: Edit | undefined;
}) {
  const me = useMe();
  const shell = (body: ReactNode) => (
    <Page width="narrow">
      <PageHeader title={title} back={back} />
      {body}
    </Page>
  );
  if (me.isError)
    return shell(
      <Notice tone="bad">Who you are did not load. Reload the page to try again.</Notice>,
    );
  if (!me.data || loading) return shell(<Skeleton className="h-64 rounded-card" />);
  if (!isAdmin(me.data.roles))
    return shell(<Notice>Only an administrator can {edit ? 'change' : 'add'} a tool.</Notice>);
  if (problem) return shell(<Notice>{problem}</Notice>);
  return <ToolForm key={edit?.tool.id} title={title} edit={edit} />;
}

/** The hosts a person named: without the two the server adds by itself. */
const ownHosts = (tool: Tool | undefined, url: string | undefined): string[] => {
  const own = url ? new URL(url).hostname : 'registry.npmjs.org';
  return tool?.needs.hosts.filter((h) => h !== own) ?? [];
};

function ToolForm({ title, edit }: { title: string; edit?: Edit | undefined }) {
  const was = edit?.tool;
  const read = edit?.read;
  const isPackage = read?.where === 'package' ? read : undefined;
  const isServer = read?.where === 'server' ? read : undefined;
  const toast = useToast();
  const navigate = useNavigate();
  const add = useAddTool();
  const update = useUpdateTool();
  const [name, setName] = useState(was?.name ?? '');
  const [purpose, setPurpose] = useState(was?.purpose ?? '');
  const [where, setWhere] = useState<Where>(read?.where ?? 'package');
  const [pkg, setPkg] = useState(isPackage?.pkg ?? '');
  const [version, setVersion] = useState(isPackage?.version ?? '');
  const [url, setUrl] = useState(isServer?.url ?? '');
  const [serverVersion, setServerVersion] = useState(isServer ? (was?.version ?? '') : '');
  const [tokenVariable, setTokenVariable] = useState(isServer?.keys[0] ?? '');
  const [keyAs, setKeyAs] = useState<ToolKeyAs>(isServer?.keyAs ?? { in: 'bearer' });
  const [risk, setRisk] = useState<ToolRisk | undefined>(was?.risk);
  const [hosts, setHosts] = useState(() => ownHosts(was, isServer?.url).join('\n'));
  const [secrets, setSecrets] = useState(
    () =>
      was?.needs.secrets
        .map((x) => x.variable)
        .filter((v) => !isServer?.keys.includes(v))
        .join('\n') ?? '',
  );
  const [idText, setIdText] = useState<string>();
  const [description, setDescription] = useState(was?.description ?? '');
  const [words, setWords] = useState(was?.purposes.join(', ') ?? '');
  const [args, setArgs] = useState(isPackage?.args.join('\n') ?? '');
  const [homepage, setHomepage] = useState(was?.homepage ?? '');
  const [hold, setHold] = useState(false);
  const [left, setLeft] = useState<ReadonlySet<FieldName>>(new Set());
  const [tried, setTried] = useState(false);
  const [more, setMore] = useState(false);
  const [server, setServer] = useState<{ fields: Record<string, string>; other?: string }>({
    fields: {},
  });

  const id = was?.id ?? idText ?? toolIdFrom(name);
  const sendsKey = where === 'server' && VARIABLE.test(tokenVariable.trim());
  const badHosts = linesOf(hosts).filter((h) => !HOST.test(h));
  const badSecrets = linesOf(secrets).filter((s) => !VARIABLE.test(s));

  const local: Record<FieldName, string | undefined> = {
    name: name.trim() ? undefined : 'Give the tool a name',
    purpose: purpose.trim() ? undefined : 'Say in one sentence what it is for',
    package:
      where !== 'package'
        ? undefined
        : !pkg.trim()
          ? 'Give the package name, like @scope/name'
          : PACKAGE.test(pkg.trim())
            ? undefined
            : 'Use a package name like @scope/name, in lowercase',
    version:
      where !== 'package'
        ? undefined
        : EXACT.test(version.trim())
          ? undefined
          : 'Give an exact version, like 1.4.2',
    url:
      where !== 'server'
        ? undefined
        : isUrl(url.trim())
          ? undefined
          : 'Give the address, starting with https://',
    serverVersion:
      where !== 'server' || serverVersion.trim() ? undefined : 'Say what you call this version',
    tokenVariable:
      where !== 'server' || !tokenVariable.trim() || VARIABLE.test(tokenVariable.trim())
        ? undefined
        : 'Use letters, digits and underscores, like MY_SERVICE_TOKEN',
    risk: risk ? undefined : 'Choose what it can do',
    hosts:
      badHosts.length === 0
        ? undefined
        : `Write host names only, like api.example.com: ${badHosts[0]}`,
    secrets:
      badSecrets.length === 0
        ? undefined
        : `Write variable names only, like MY_SERVICE_TOKEN: ${badSecrets[0]}`,
    id: ID.test(id) ? undefined : 'Start with a letter; use lowercase letters, digits and hyphens',
    homepage: !homepage.trim() || isUrl(homepage.trim()) ? undefined : 'Give a full address',
  };

  /** What the server said about a field, or ours once the field was left or the form was sent. */
  const problem = (f: FieldName): string | undefined => {
    // The server names the version of either source `version`.
    const key =
      f === 'serverVersion'
        ? where === 'server'
          ? 'version'
          : undefined
        : f === 'version' && where === 'server'
          ? undefined
          : f;
    const remote = key ? server.fields[key] : undefined;
    return remote ?? (tried || left.has(f) ? local[f] : undefined);
  };
  const leave = (f: FieldName) => () => setLeft((s) => new Set(s).add(f));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (Object.values(local).some(Boolean) || (sendsKey && keyAsProblem(keyAs))) {
      if (local.id || local.homepage) setMore(true);
      document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    const purposes = words
      .split(',')
      .map((w) => w.trim())
      .filter(Boolean);
    const argList = linesOf(args);
    const hostList = linesOf(hosts);
    const secretList = linesOf(secrets);
    const body: AddTool = {
      id,
      name: name.trim(),
      purpose: purpose.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(purposes.length ? { purposes } : {}),
      source:
        where === 'package'
          ? {
              kind: 'package',
              package: pkg.trim(),
              version: version.trim(),
              ...(argList.length ? { args: argList } : {}),
            }
          : {
              kind: 'server',
              url: url.trim(),
              version: serverVersion.trim(),
              ...(tokenVariable.trim() ? { tokenVariable: tokenVariable.trim(), keyAs } : {}),
            },
      risk: risk!,
      ...(hostList.length || secretList.length
        ? {
            needs: {
              ...(hostList.length ? { hosts: hostList } : {}),
              ...(secretList.length
                ? {
                    // What was said about one that stays is kept.
                    secrets: secretList.map(
                      (variable) =>
                        was?.needs.secrets.find((x) => x.variable === variable) ?? {
                          variable,
                          description: '',
                          required: true,
                        },
                    ),
                  }
                : {}),
            },
          }
        : {}),
      ...(homepage.trim() ? { homepage: homepage.trim() } : {}),
    };
    setServer({ fields: {} });
    const done = (t: Tool) => {
      if (was)
        toast.ok(
          `${t.name} saved`,
          was.status === 'allowed'
            ? 'Agents are given the one that was allowed until you allow this one.'
            : undefined,
        );
      else
        toast.ok(
          `${t.name} added`,
          t.status === 'allowed' ? 'It can be given to an agent now.' : 'It is not allowed yet.',
        );
      void navigate({ to: '/tools/$id', params: { id: t.id } });
    };
    const onError = (err: unknown) => {
      const r = studioFieldErrors(err);
      // A change comes back under `definition.`; the fields are the same.
      const fields = Object.fromEntries(
        Object.entries(r.fields).map(([k, v]) => [k.replace(/^definition\./, ''), v]),
      );
      setServer({ fields, ...(r.other ? { other: r.other } : {}) });
    };
    if (was) {
      const definition: Omit<AddTool, 'id'> & { id?: string } = { ...body };
      delete definition.id;
      // What the form does not show is kept as it was.
      const kept = {
        ...(was.riskNote && risk === was.risk ? { riskNote: was.riskNote } : {}),
        needs: {
          ...definition.needs,
          ...(was.needs.anyHost ? { anyHost: true } : {}),
          ...(was.needs.files ? { files: was.needs.files } : {}),
        },
      };
      update.mutate(
        { id: was.id, body: { definition: { ...definition, ...kept } } },
        { onSuccess: done, onError },
      );
    } else add.mutate({ ...body, allow: !hold }, { onSuccess: done, onError });
  };

  const moreSummary = [
    idText !== undefined ? 'Id changed' : '',
    description.trim() ? 'Described' : '',
    hold ? 'Not allowed yet' : '',
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <Page width="narrow">
      <PageHeader
        title={title}
        sub={
          was
            ? 'What you change is not in use until you allow it.'
            : hold
              ? 'It is listed here, but no agent can be given it until it is allowed.'
              : 'Adding it allows it here, with the access you describe below.'
        }
        back={back}
      />
      <form noValidate onSubmit={submit} className="panel flex flex-col gap-6 p-4 md:p-6">
        {server.other && (
          <Notice tone="bad" title={was ? 'The tool was not saved' : 'The tool was not added'}>
            {server.other}
          </Notice>
        )}
        <Field label="Name" htmlFor="tool-name" error={problem('name')}>
          <Input
            id="tool-name"
            value={name}
            placeholder="Web search"
            onChange={(e) => setName(e.target.value)}
            onBlur={leave('name')}
            className="w-full"
            {...described('tool-name', problem('name'))}
          />
        </Field>
        <Field label="What it is for" htmlFor="tool-purpose" error={problem('purpose')}>
          <Input
            id="tool-purpose"
            value={purpose}
            placeholder="Searches the web and reads the pages it finds"
            onChange={(e) => setPurpose(e.target.value)}
            onBlur={leave('purpose')}
            className="w-full"
            {...described('tool-purpose', problem('purpose'))}
          />
        </Field>

        <div className="flex flex-col gap-3">
          <span id="tool-where" className="text-[13px] font-medium text-ink">
            Where the tool is
          </span>
          <Segmented
            label="Where the tool is"
            value={where}
            onChange={setWhere}
            options={[
              { value: 'package', label: 'A package to run' },
              { value: 'server', label: 'A server at an address' },
            ]}
            className="self-start"
          />
          {where === 'package' ? (
            <div className="flex flex-col gap-4">
              <Field label="Package name" htmlFor="tool-package" error={problem('package')}>
                <Input
                  id="tool-package"
                  value={pkg}
                  placeholder="@scope/name"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setPkg(e.target.value)}
                  onBlur={leave('package')}
                  className="measured w-full"
                  {...described('tool-package', problem('package'))}
                />
              </Field>
              <Field
                label="Version"
                htmlFor="tool-version"
                hint="An exact version. Krama never picks up a newer one by itself."
                error={problem('version')}
              >
                <Input
                  id="tool-version"
                  value={version}
                  placeholder="1.4.2"
                  inputMode="decimal"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setVersion(e.target.value)}
                  onBlur={leave('version')}
                  className="measured w-full sm:max-w-xs"
                  {...described('tool-version', problem('version'), true)}
                />
              </Field>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <Field label="Address" htmlFor="tool-url" error={problem('url')}>
                <Input
                  id="tool-url"
                  type="url"
                  inputMode="url"
                  value={url}
                  placeholder="https://"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setUrl(e.target.value)}
                  onBlur={leave('url')}
                  className="measured w-full"
                  {...described('tool-url', problem('url'))}
                />
              </Field>
              <Field
                label="What you call this version"
                htmlFor="tool-server-version"
                hint="A date or a number, like 2026-12-01"
                error={problem('serverVersion')}
              >
                <Input
                  id="tool-server-version"
                  value={serverVersion}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setServerVersion(e.target.value)}
                  onBlur={leave('serverVersion')}
                  className="measured w-full sm:max-w-xs"
                  {...described('tool-server-version', problem('serverVersion'), true)}
                />
              </Field>
              <Field
                label="Key it needs"
                htmlFor="tool-token"
                optional
                hint="Its name only, like MY_SERVICE_TOKEN. Never the key"
                error={problem('tokenVariable')}
              >
                <Input
                  id="tool-token"
                  value={tokenVariable}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setTokenVariable(e.target.value)}
                  onBlur={leave('tokenVariable')}
                  className="measured w-full sm:max-w-sm"
                  {...described('tool-token', problem('tokenVariable'), true)}
                />
              </Field>
              {sendsKey && (
                <KeyAsFields
                  variable={tokenVariable.trim()}
                  value={keyAs}
                  onChange={setKeyAs}
                  tried={tried}
                />
              )}
            </div>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <span id="tool-risk" className="text-[13px] font-medium text-ink">
            What can it do
          </span>
          <ChoiceList
            label="What can it do"
            value={risk}
            onChange={(r) => {
              setRisk(r);
              setLeft((s) => new Set(s).add('risk'));
            }}
            options={(['read', 'write', 'send'] as const).map((r) => ({
              value: r,
              title: RISK[r].label,
              help: RISK_HELP[r],
            }))}
          />
          {problem('risk') && (
            <p role="alert" className="m-0 text-[13px] text-bad">
              {problem('risk')}
            </p>
          )}
        </div>

        <Field
          label="Hosts it reaches"
          htmlFor="tool-hosts"
          optional
          hint="One per line, like api.example.com. Leave it empty if it reaches nothing"
          error={problem('hosts')}
        >
          <Textarea
            id="tool-hosts"
            rows={3}
            value={hosts}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => setHosts(e.target.value)}
            onBlur={leave('hosts')}
            className="measured w-full"
            {...described('tool-hosts', problem('hosts'), true)}
          />
        </Field>
        <Field
          label="Secrets it needs"
          htmlFor="tool-secrets"
          optional
          hint="One variable name per line, like MY_SERVICE_TOKEN. Names only, never a value"
          error={problem('secrets')}
        >
          <Textarea
            id="tool-secrets"
            rows={2}
            value={secrets}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => setSecrets(e.target.value)}
            onBlur={leave('secrets')}
            className="measured w-full"
            {...described('tool-secrets', problem('secrets'), true)}
          />
        </Field>

        <Disclosure
          title="More options"
          {...(moreSummary ? { summary: moreSummary } : {})}
          open={more}
          onOpenChange={setMore}
        >
          <div className="flex flex-col gap-4">
            <Field
              label="Id"
              htmlFor="tool-id"
              hint="Made from the name. Agents know the tool by it"
              error={problem('id')}
            >
              <Input
                id="tool-id"
                value={id}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => setIdText(e.target.value)}
                onBlur={leave('id')}
                className="measured w-full sm:max-w-sm"
                {...described('tool-id', problem('id'), true)}
              />
            </Field>
            <Field label="Longer description" htmlFor="tool-description" optional>
              <Textarea
                id="tool-description"
                rows={4}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full"
              />
            </Field>
            <Field
              label="Search words"
              htmlFor="tool-words"
              optional
              hint="Separated by commas, like search, web, browser"
            >
              <Input
                id="tool-words"
                value={words}
                onChange={(e) => setWords(e.target.value)}
                className="w-full"
                aria-describedby="tool-words-hint"
              />
            </Field>
            {where === 'package' && (
              <Field
                label="Extra arguments"
                htmlFor="tool-args"
                optional
                hint="One per line, given to it when it starts"
              >
                <Textarea
                  id="tool-args"
                  rows={3}
                  value={args}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setArgs(e.target.value)}
                  className="measured w-full"
                  aria-describedby="tool-args-hint"
                />
              </Field>
            )}
            <Field label="Home page" htmlFor="tool-homepage" optional error={problem('homepage')}>
              <Input
                id="tool-homepage"
                type="url"
                inputMode="url"
                value={homepage}
                placeholder="https://"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => setHomepage(e.target.value)}
                onBlur={leave('homepage')}
                className="measured w-full"
                {...described('tool-homepage', problem('homepage'))}
              />
            </Field>
            {!was && (
              <label className="flex min-h-11 cursor-pointer items-center gap-3 self-start text-sm">
                <Checkbox checked={hold} onChange={(e) => setHold(e.target.checked)} />
                Add it without allowing it yet
              </label>
            )}
          </div>
        </Disclosure>

        <div className="sticky bottom-0 z-10 -mx-4 flex items-center gap-2 dock -mb-4 rounded-b-[23px] px-4 py-3 md:static md:mx-0 md:mb-0 md:border-0 md:bg-transparent md:[backdrop-filter:none] md:p-0">
          <Button
            type="submit"
            variant="primary"
            busy={add.isPending || update.isPending}
            className="flex-1 sm:flex-none"
          >
            {was ? 'Save' : 'Add tool'}
          </Button>
          <LinkButton variant="ghost">
            {was ? (
              <Link to="/tools/$id" params={{ id: was.id }}>
                Cancel
              </Link>
            ) : (
              <Link to="/tools">Cancel</Link>
            )}
          </LinkButton>
        </div>
      </form>
    </Page>
  );
}
