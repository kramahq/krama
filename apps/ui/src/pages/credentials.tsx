import { ApiError } from '@kramahq/sdk';
import type { BackendDescriptor, OrgSecretView } from '@kramahq/contract';
import { KeyRound, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import {
  useBackends,
  useCreateSecret,
  useDeleteSecret,
  useOrgSecretSettings,
  useOrgSecrets,
  useTestSecret,
  useUpdateSecret,
  useUpdateSecretSettings,
} from '@/api/queries';
import { Badge, Button, Card, EmptyState, PageHeader, Skeleton } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import {
  credentialOptions,
  credentialRows,
  type CredentialOption,
  type CredentialRow,
} from '@/lib/credentials';
import { relativeTime } from '@/lib/format';
import { LoadError } from './errors';

const said = (e: unknown) =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Something went wrong';
const INPUT = 'rounded-md border border-line bg-panel px-2 py-1.5 text-sm';
const OTHER = 'other';

/**
 * Settings → Credentials. What an organisation gives its hosted agents to sign in with: for an end user a short list
 * ("Claude API key: set, last used 2 hr. ago") and one button to add a key; for an administrator, the details behind it
 * (variable names, who set what, where the values are kept). A value is write-only: it is typed once and never shown.
 */
export function CredentialsPage() {
  const secrets = useOrgSecrets();
  const backends = useBackends();
  const [adding, setAdding] = useState(false);
  const [details, setDetails] = useState(false);
  const list: BackendDescriptor[] = (backends.data?.items ?? []) as BackendDescriptor[];
  const items = (secrets.data?.items ?? []) as OrgSecretView[];
  const rows = credentialRows(items, list);

  return (
    <>
      <PageHeader
        title="Credentials"
        sub="The keys your hosted agents sign in with. They are stored encrypted and can never be read back."
      >
        {secrets.data && (
          <>
            <Button onClick={() => setDetails((d) => !d)} aria-expanded={details}>
              {details ? 'Hide details' : 'Details'}
            </Button>
            <Button variant="primary" onClick={() => setAdding(true)} disabled={adding}>
              <Plus className="size-4" aria-hidden /> Add a key
            </Button>
          </>
        )}
      </PageHeader>
      <div className="mx-auto flex max-w-4xl flex-col gap-4 px-4 pb-10 md:px-7">
        {secrets.isPending && <Skeleton className="h-40 w-full" />}
        {secrets.isError && (
          <LoadError error={secrets.error} retry={() => void secrets.refetch()} />
        )}
        {adding && <AddKey options={credentialOptions(list)} onClose={() => setAdding(false)} />}
        {secrets.data && rows.length === 0 && !adding && (
          <Card>
            <EmptyState
              icon={<KeyRound className="size-8" aria-hidden />}
              title="No keys yet"
              action={
                <Button variant="primary" onClick={() => setAdding(true)}>
                  <Plus className="size-4" aria-hidden /> Add a key
                </Button>
              }
            >
              Hosted agents need an API key from your organisation. A personal subscription login
              only works on your own machine.
            </EmptyState>
          </Card>
        )}
        {rows.length > 0 && (
          <Card>
            <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
              {rows.map((r) => (
                <KeyRow key={r.key} row={r} details={details} />
              ))}
            </ul>
          </Card>
        )}
        {details && secrets.data && <WhereKept />}
      </div>
    </>
  );
}

function KeyRow({ row, details }: { row: CredentialRow; details: boolean }) {
  const toast = useToast();
  const update = useUpdateSecret();
  const remove = useDeleteSecret();
  const test = useTestSecret();
  const [replacing, setReplacing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const names = row.secrets.map((s) => s.name);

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
    } catch (err) {
      toast.error('Could not remove it', said(err));
    }
  };

  return (
    <li className="flex flex-col gap-2 px-4 py-3.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium">{row.title}</span>
        <Badge tone="ok" dot>
          Set
        </Badge>
        <span className="text-sm text-ink2">
          {row.lastUsedAt ? `last used ${relativeTime(row.lastUsedAt)}` : 'not used yet'}
        </span>
        <span className="ml-auto flex items-center gap-2">
          <Button size="sm" onClick={() => setReplacing((r) => !r)} aria-expanded={replacing}>
            Replace
          </Button>
          {confirming ? (
            <>
              <Button
                size="sm"
                variant="danger"
                busy={remove.isPending}
                onClick={() => void drop()}
              >
                Remove it
              </Button>
              <Button size="sm" onClick={() => setConfirming(false)}>
                Keep it
              </Button>
            </>
          ) : (
            <Button size="sm" onClick={() => setConfirming(true)}>
              Remove
            </Button>
          )}
        </span>
      </div>
      {replacing && (
        <form onSubmit={(e) => void replace(e)} className="flex flex-col gap-2">
          {row.secrets.map((s) => (
            <label key={s.name} className="flex flex-col gap-1 text-sm">
              {row.secrets.length > 1 ? (s.env ?? s.name) : 'New key'}
              <input
                type="password"
                autoComplete="off"
                value={values[s.name] ?? ''}
                onChange={(e) => setValues({ ...values, [s.name]: e.target.value })}
                className={`${INPUT} font-mono`}
              />
            </label>
          ))}
          <div className="flex gap-2">
            <Button type="submit" variant="primary" size="sm" busy={update.isPending}>
              Save
            </Button>
            <Button size="sm" onClick={() => setReplacing(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {details && (
        <table className="w-full text-left text-xs">
          <thead className="text-ink3">
            <tr>
              <th className="py-1 font-normal">Name</th>
              <th className="py-1 font-normal">Gets it as</th>
              <th className="py-1 font-normal">Kind</th>
              <th className="py-1 font-normal">Set by</th>
              <th className="py-1 font-normal">Kept in</th>
              <th className="py-1" />
            </tr>
          </thead>
          <tbody>
            {row.secrets.map((s) => (
              <tr key={s.name} className="border-t border-line align-top">
                <td className="py-1.5 font-mono">{s.name}</td>
                <td className="py-1.5 font-mono">{s.env ?? '—'}</td>
                <td className="py-1.5">{s.kind}</td>
                <td className="py-1.5">
                  {s.updatedBy}
                  <span className="text-ink3"> · {relativeTime(s.updatedAt)}</span>
                  {s.updatedBy !== s.createdBy && (
                    <span className="block text-ink3">added by {s.createdBy}</span>
                  )}
                </td>
                <td className="py-1.5">{s.location === 'vault' ? 'Vault' : 'Krama (encrypted)'}</td>
                <td className="py-1.5 text-right">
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
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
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
  const ready = option
    ? option.env.every((v) => values[v]?.trim())
    : /^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(name.trim()) && !!values['value']?.trim();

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
    <Card className="p-4">
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
        <h2 className="m-0 text-sm font-medium">Add a key</h2>
        <label className="flex flex-col gap-1 text-sm">
          What is it for?
          <select
            value={choice}
            onChange={(e) => {
              setChoice(e.target.value);
              setValues({});
            }}
            className={INPUT}
          >
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
            <option value={OTHER}>Something else</option>
          </select>
        </label>
        {!option && (
          <label className="flex flex-col gap-1 text-sm">
            Name
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className={`${INPUT} font-mono`}
            />
            <span className="text-xs text-ink3">
              What a pack refers to it by. Letters, digits, dots, dashes and underscores.
            </span>
          </label>
        )}
        {fields.map((f) => {
          const key = option ? f : 'value';
          return (
            <label key={f} className="flex flex-col gap-1 text-sm">
              {option ? (option.env.length > 1 ? f : 'Key') : 'Value'}
              <input
                type="password"
                autoComplete="off"
                value={values[key] ?? ''}
                onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                className={`${INPUT} font-mono`}
              />
            </label>
          );
        })}
        <label className="flex flex-col gap-1 text-sm">
          Note (optional)
          <input value={note} onChange={(e) => setNote(e.target.value)} className={INPUT} />
        </label>
        <p className="m-0 text-xs text-ink3">
          It is stored encrypted and cannot be read back, only replaced.
        </p>
        <div className="flex gap-2">
          <Button type="submit" variant="primary" busy={create.isPending} disabled={!ready}>
            Save key
          </Button>
          <Button onClick={onClose}>Cancel</Button>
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
      <LoadError error={settings.error} />
    ) : (
      <Skeleton className="h-20 w-full" />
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
    <Card className="p-4">
      <h2 className="m-0 mb-1 text-sm font-medium">Where keys are kept</h2>
      <p className="m-0 text-sm text-ink2">
        {s.backend === 'vault' && s.vault
          ? `New keys go to HashiCorp Vault at ${s.vault.address} (mount ${s.vault.mount}, path ${s.vault.pathPrefix}).`
          : 'New keys are encrypted in Krama’s own database, with a key made for your organisation.'}
        {s.updatedBy ? ` Last changed by ${s.updatedBy}.` : ''}
      </p>
      {!editing ? (
        <div className="mt-3">
          <Button size="sm" onClick={() => setEditing(true)}>
            Change
          </Button>
        </div>
      ) : (
        <form onSubmit={(e) => void submit(e, 'vault')} className="mt-3 flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-sm">
            Vault address
            <input
              value={f.address}
              placeholder={s.vault?.address ?? 'https://vault.example.com'}
              onChange={(e) => setF({ ...f, address: e.target.value })}
              className={`${INPUT} font-mono`}
            />
          </label>
          <div className="flex flex-wrap gap-3">
            <label className="flex flex-col gap-1 text-sm">
              Mount
              <input
                value={f.mount}
                placeholder={s.vault?.mount ?? 'secret'}
                onChange={(e) => setF({ ...f, mount: e.target.value })}
                className={`${INPUT} font-mono`}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              Path
              <input
                value={f.pathPrefix}
                placeholder={s.vault?.pathPrefix ?? 'krama/<organisation>'}
                onChange={(e) => setF({ ...f, pathPrefix: e.target.value })}
                className={`${INPUT} font-mono`}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              Namespace
              <input
                value={f.namespace}
                onChange={(e) => setF({ ...f, namespace: e.target.value })}
                className={`${INPUT} font-mono`}
              />
            </label>
          </div>
          <label className="flex flex-col gap-1 text-sm">
            Token {s.vault?.tokenSet ? '(leave empty to keep the one held)' : ''}
            <input
              type="password"
              autoComplete="off"
              value={f.token}
              onChange={(e) => setF({ ...f, token: e.target.value })}
              className={`${INPUT} font-mono`}
            />
          </label>
          <p className="m-0 text-xs text-ink3">
            Keys already stored stay where they are until they are replaced. Vault must be reachable
            from Krama over https.
          </p>
          <div className="flex gap-2">
            <Button type="submit" variant="primary" size="sm" busy={save.isPending}>
              Use Vault
            </Button>
            <Button size="sm" onClick={(e) => void submit(e as unknown as FormEvent, 'internal')}>
              Use Krama
            </Button>
            <Button size="sm" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
