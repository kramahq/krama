import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/base/input';
import { ApiError } from '@kramahq/sdk';
import type { BackendDescriptor, OrgSecretView } from '@kramahq/contract';
import { KeyRound, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import {
  useBackends,
  useCreateSecret,
  useDeleteSecret,
  useMe,
  useOrgSecretSettings,
  useOrgSecrets,
  useTestSecret,
  useUpdateSecret,
  useUpdateSecretSettings,
} from '@/api/queries';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Notice,
  Page,
  PageHeader,
  Skeleton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import {
  credentialOptions,
  credentialRows,
  KIND_WORD,
  type CredentialOption,
  type CredentialRow,
} from '@/lib/credentials';
import { relativeTime } from '@/lib/format';
import { isAdmin } from '@/lib/roles';
import { LoadError } from './errors';

const said = (e: unknown) =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Something went wrong';
const OTHER = 'other';

/**
 * Settings, Credentials. What an organisation gives its hosted agents to sign in with: for an end user a short list
 * ("Claude API key: set, last used 2 hr ago"); for an administrator one button to add a key and, behind "Details", the
 * variable names, who set what and where the values are kept. A value is write-only: it is typed once and never shown.
 */
export function CredentialsPage() {
  const secrets = useOrgSecrets();
  const backends = useBackends();
  const me = useMe();
  const admin = isAdmin(me.data?.roles);
  const [adding, setAdding] = useState(false);
  const [details, setDetails] = useState(false);
  const list: BackendDescriptor[] = (backends.data?.items ?? []) as BackendDescriptor[];
  const items = (secrets.data?.items ?? []) as OrgSecretView[];
  const rows = credentialRows(items, list);

  return (
    <Page>
      <div className="flex w-full flex-col">
        <PageHeader
          title="Credentials"
          sub="The keys your hosted agents sign in with. They are stored encrypted and can never be read back"
        >
          {admin && secrets.data && (
            <>
              <Button variant="ghost" onClick={() => setDetails((d) => !d)} aria-expanded={details}>
                {details ? 'Hide details' : 'Details'}
              </Button>
              <Button variant="primary" onClick={() => setAdding(true)} disabled={adding}>
                <Plus className="size-4" aria-hidden /> Add a key
              </Button>
            </>
          )}
        </PageHeader>

        <div className="flex flex-col gap-4">
          {!admin && me.data && <Notice>An administrator can add, replace or remove keys</Notice>}
          {secrets.isPending && (
            <Card className="flex flex-col gap-3 p-4">
              <Skeleton className="h-10" />
              <Skeleton className="h-10" />
            </Card>
          )}
          {secrets.isError && (
            <LoadError error={secrets.error} retry={() => void secrets.refetch()} />
          )}
          {adding && <AddKey options={credentialOptions(list)} onClose={() => setAdding(false)} />}
          {secrets.data && rows.length === 0 && !adding && (
            <Card>
              <EmptyState
                icon={<KeyRound aria-hidden />}
                title="No keys yet"
                action={
                  admin ? (
                    <Button variant="primary" onClick={() => setAdding(true)}>
                      <Plus className="size-4" aria-hidden /> Add a key
                    </Button>
                  ) : undefined
                }
              >
                Hosted agents, and agents on a server several people use, need an API key from your
                organisation. A personal subscription login only works on your own machine.
              </EmptyState>
            </Card>
          )}
          {rows.length > 0 && (
            <Card className="overflow-hidden">
              <ul className="m-0 list-none divide-y divide-line p-0">
                {rows.map((r) => (
                  <KeyRow key={r.key} row={r} details={admin && details} admin={admin} />
                ))}
              </ul>
            </Card>
          )}
          {admin && details && secrets.data && <WhereKept />}
        </div>
      </div>
    </Page>
  );
}

function KeyRow({ row, details, admin }: { row: CredentialRow; details: boolean; admin: boolean }) {
  const toast = useToast();
  const update = useUpdateSecret();
  const remove = useDeleteSecret();
  const test = useTestSecret();
  const [replacing, setReplacing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const names = row.secrets.map((s) => s.name);
  const typed = row.secrets.some((s) => values[s.name]?.trim());

  const replace = async (e: FormEvent) => {
    e.preventDefault();
    try {
      for (const s of row.secrets)
        if (values[s.name]?.trim())
          await update.mutateAsync({ name: s.name, body: { value: values[s.name]! } });
      toast.ok(`${row.title} replaced`);
      setValues({});
      setReplacing(false);
    } catch (err) {
      toast.error('Could not replace it', said(err));
    }
  };
  const drop = async () => {
    try {
      for (const n of names) await remove.mutateAsync(n);
      toast.ok(`${row.title} removed`);
      setConfirming(false);
    } catch (err) {
      toast.error('Could not remove it', said(err));
    }
  };

  return (
    <li className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium">{row.title}</span>
        <Badge tone="ok">Set</Badge>
        <span className="text-[13px] text-ink3">
          {row.lastUsedAt ? `last used ${relativeTime(row.lastUsedAt)}` : 'not used yet'}
        </span>
        {admin && !confirming && (
          <span className="-mr-3 ml-auto flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setReplacing((r) => !r)}
              aria-expanded={replacing}
            >
              Replace
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-ink2 hover:text-bad"
              onClick={() => {
                setReplacing(false);
                setConfirming(true);
              }}
            >
              Remove
            </Button>
          </span>
        )}
      </div>

      {/* The question stays in the row (not a dialog) so it reads as being about this key. */}
      {confirming && (
        <div className="flex flex-col gap-3 rounded-control border border-bad/35 bg-bad/8 p-3">
          <p className="m-0 text-[13px] text-ink">
            Hosted agents that sign in with it stop working until a new key is added. It cannot be
            brought back.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => setConfirming(false)} disabled={remove.isPending}>
              Keep it
            </Button>
            <Button size="sm" variant="danger" busy={remove.isPending} onClick={() => void drop()}>
              Remove it
            </Button>
          </div>
        </div>
      )}

      {replacing && (
        <form onSubmit={(e) => void replace(e)} className="flex flex-col gap-3">
          {row.secrets.map((s, i) => {
            const id = `replace-${row.key}-${i}`;
            return (
              <Field
                key={s.name}
                label={row.secrets.length > 1 ? (s.env ?? s.name) : 'New key'}
                htmlFor={id}
                {...(i === row.secrets.length - 1
                  ? { hint: 'The old value is gone once you save' }
                  : {})}
              >
                <Input
                  id={id}
                  type="password"
                  autoComplete="off"
                  value={values[s.name] ?? ''}
                  onChange={(e) => setValues({ ...values, [s.name]: e.target.value })}
                  className="measured w-full sm:max-w-md"
                />
              </Field>
            );
          })}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              busy={update.isPending}
              disabled={!typed}
            >
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setReplacing(false)}>
              Cancel
            </Button>
            {!typed && <span className="text-[13px] text-ink3">Paste the new key to save it</span>}
          </div>
        </form>
      )}

      {details &&
        row.secrets.map((s) => (
          <div key={s.name} className="flex flex-col items-start gap-2">
            <dl className="m-0 grid w-full grid-cols-2 gap-x-6 gap-y-3 well p-3 lg:grid-cols-5">
              <div className="flex min-w-0 flex-col gap-0.5">
                <dt className="label">Name</dt>
                <dd className="measured m-0 text-[13px] break-all">{s.name}</dd>
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <dt className="label">Gets it as</dt>
                <dd className="measured m-0 text-[13px] break-all">{s.env ?? 'Not set'}</dd>
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <dt className="label">Kind</dt>
                <dd className="m-0 text-[13px]">{KIND_WORD[s.kind]}</dd>
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <dt className="label">Set by</dt>
                <dd className="m-0 text-[13px] break-all">
                  <span className="measured">{s.updatedBy}</span>
                  <span className="text-ink3">, {relativeTime(s.updatedAt)}</span>
                  {s.updatedBy !== s.createdBy && (
                    <span className="block text-ink3">
                      added by <span className="measured">{s.createdBy}</span>
                    </span>
                  )}
                </dd>
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <dt className="label">Kept in</dt>
                <dd className="m-0 text-[13px]">
                  {s.location === 'vault' ? 'Vault' : 'Krama (encrypted)'}
                </dd>
              </div>
            </dl>
            <Button
              size="sm"
              busy={test.isPending && test.variables === s.name}
              onClick={() =>
                test.mutate(s.name, {
                  onSuccess: (r) =>
                    r.present
                      ? toast.ok(
                          `${s.name} has a value`,
                          'This does not check that the provider accepts it.',
                        )
                      : toast.error(`${s.name} has no value`, 'Replace it to set one.'),
                  onError: (err) => toast.error('Could not check it', said(err)),
                })
              }
            >
              Check
            </Button>
          </div>
        ))}
    </li>
  );
}

/** One plain form: pick what the key is for, paste it. The variable names come from the backends, so nobody types them. */
function AddKey({ options, onClose }: { options: CredentialOption[]; onClose: () => void }) {
  const toast = useToast();
  const create = useCreateSecret();
  const [choice, setChoice] = useState(options[0]?.id ?? OTHER);
  const [values, setValues] = useState<Record<string, string>>({});
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const option = options.find((o) => o.id === choice);
  const fields = option ? option.env : [name.trim() || 'value'];
  const nameOk = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(name.trim());
  const ready = option
    ? option.env.every((v) => values[v]?.trim())
    : nameOk && !!values['value']?.trim();
  const why = option
    ? option.env.length > 1
      ? 'Fill in every value to save'
      : 'Paste the key to save it'
    : 'Give it a name and a value to save it';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      if (option)
        for (const env of option.env)
          await create.mutateAsync({
            name: env,
            kind: option.mode,
            env,
            provider: option.backends[0]!,
            value: values[env]!,
            ...(note.trim() ? { description: note.trim() } : {}),
          });
      else
        await create.mutateAsync({
          name: name.trim(),
          kind: 'other',
          value: values['value']!,
          ...(note.trim() ? { description: note.trim() } : {}),
        });
      toast.ok('Key added', 'Hosted agents can use it from now on.');
      onClose();
    } catch (err) {
      toast.error('Could not add the key', said(err));
    }
  };

  return (
    <Card className="flex flex-col gap-4 p-4">
      <h2 className="m-0 text-base font-medium">Add a key</h2>
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        <Field label="What is it for?" htmlFor="key-for">
          <Select
            id="key-for"
            value={choice}
            onChange={(e) => {
              setChoice(e.target.value);
              setValues({});
            }}
            className="w-full sm:max-w-sm"
          >
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
            <option value={OTHER}>Something else</option>
          </Select>
        </Field>
        {!option && (
          <Field
            label="Name"
            htmlFor="key-name"
            hint="What a pack refers to it by. Letters, digits, dots, dashes and underscores"
          >
            <Input
              id="key-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="measured w-full sm:max-w-sm"
              aria-describedby="key-name-hint"
            />
          </Field>
        )}
        {fields.map((f, i) => {
          const key = option ? f : 'value';
          const id = `key-value-${i}`;
          const last = i === fields.length - 1;
          return (
            <Field
              key={f}
              label={option ? (option.env.length > 1 ? f : 'Key') : 'Value'}
              htmlFor={id}
              {...(last
                ? { hint: 'It is stored encrypted and cannot be read back, only replaced' }
                : {})}
            >
              <Input
                id={id}
                type="password"
                autoComplete="off"
                value={values[key] ?? ''}
                onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                className="measured w-full sm:max-w-md"
                {...(last ? { 'aria-describedby': `${id}-hint` } : {})}
              />
            </Field>
          );
        })}
        <Field label="Note" htmlFor="key-note" optional>
          <Input
            id="key-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="w-full sm:max-w-md"
          />
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" busy={create.isPending} disabled={!ready}>
            Save key
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {!ready && <span className="text-[13px] text-ink3">{why}</span>}
        </div>
      </form>
    </Card>
  );
}

/** For administrators: where values are kept, and the external manager an organisation may use instead. */
function WhereKept() {
  const toast = useToast();
  const settings = useOrgSecretSettings();
  const save = useUpdateSecretSettings();
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({ address: '', mount: '', pathPrefix: '', namespace: '', token: '' });
  const s = settings.data;
  if (!s)
    return settings.isError ? (
      <Notice
        tone="bad"
        title="Where keys are kept did not load"
        action={
          <Button size="sm" onClick={() => void settings.refetch()}>
            Try again
          </Button>
        }
      >
        {said(settings.error)}
      </Notice>
    ) : (
      <Skeleton className="h-28 w-full" />
    );

  const submit = async (e: FormEvent, backend: 'internal' | 'vault') => {
    e.preventDefault();
    try {
      await save.mutateAsync({
        backend,
        ...(backend === 'vault' || f.address
          ? {
              vault: {
                address: f.address || s.vault?.address || '',
                ...(f.mount ? { mount: f.mount } : {}),
                ...(f.pathPrefix ? { pathPrefix: f.pathPrefix } : {}),
                ...(f.namespace ? { namespace: f.namespace } : {}),
              },
            }
          : {}),
        ...(f.token ? { token: f.token } : {}),
      });
      toast.ok(
        backend === 'vault' ? 'New keys will be kept in Vault' : 'New keys will be kept in Krama',
      );
      setF({ ...f, token: '' });
      setEditing(false);
    } catch (err) {
      toast.error('Could not save', said(err));
    }
  };

  return (
    <Card className="flex flex-col gap-4 p-4">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-base font-medium">Where keys are kept</h2>
        <p className="m-0 text-[13px] text-ink2">
          {s.backend === 'vault' && s.vault ? (
            <>
              New keys go to HashiCorp Vault at{' '}
              <span className="measured break-all">{s.vault.address}</span>, mount{' '}
              <span className="measured">{s.vault.mount}</span>, path{' '}
              <span className="measured break-all">{s.vault.pathPrefix}</span>.
            </>
          ) : (
            'New keys are encrypted in Krama’s own database, with a key made for your organisation.'
          )}
          {s.updatedBy ? ` Last changed by ${s.updatedBy}.` : ''}
        </p>
      </div>
      {!editing ? (
        <div>
          <Button size="sm" onClick={() => setEditing(true)}>
            Change
          </Button>
        </div>
      ) : (
        <form
          onSubmit={(e) => void submit(e, 'vault')}
          className="flex flex-col gap-4 border-t border-line pt-4"
        >
          <Field label="Vault address" htmlFor="vault-address">
            <Input
              id="vault-address"
              value={f.address}
              placeholder={s.vault?.address ?? 'https://vault.example.com'}
              onChange={(e) => setF({ ...f, address: e.target.value })}
              className="measured w-full"
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Mount" htmlFor="vault-mount">
              <Input
                id="vault-mount"
                value={f.mount}
                placeholder={s.vault?.mount ?? 'secret'}
                onChange={(e) => setF({ ...f, mount: e.target.value })}
                className="measured w-full"
              />
            </Field>
            <Field label="Path" htmlFor="vault-path">
              <Input
                id="vault-path"
                value={f.pathPrefix}
                placeholder={s.vault?.pathPrefix ?? 'krama/<organisation>'}
                onChange={(e) => setF({ ...f, pathPrefix: e.target.value })}
                className="measured w-full"
              />
            </Field>
            <Field label="Namespace" htmlFor="vault-namespace" optional>
              <Input
                id="vault-namespace"
                value={f.namespace}
                onChange={(e) => setF({ ...f, namespace: e.target.value })}
                className="measured w-full"
              />
            </Field>
          </div>
          <Field
            label="Token"
            htmlFor="vault-token"
            hint={
              s.vault?.tokenSet
                ? 'Leave it empty to keep the one held'
                : 'Keys already stored stay where they are until they are replaced. Vault must be reachable from Krama over https'
            }
          >
            <Input
              id="vault-token"
              type="password"
              autoComplete="off"
              value={f.token}
              onChange={(e) => setF({ ...f, token: e.target.value })}
              className="measured w-full sm:max-w-md"
            />
          </Field>
          {s.vault?.tokenSet && (
            <p className="m-0 text-[13px] text-ink3">
              Keys already stored stay where they are until they are replaced. Vault must be
              reachable from Krama over https.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" size="sm" busy={save.isPending}>
              Use Vault
            </Button>
            <Button size="sm" onClick={(e) => void submit(e as unknown as FormEvent, 'internal')}>
              Use Krama
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
