import type { StudioOptions, StudioOutlineAgent } from '@kramahq/contract';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { useCreateSecret, useMe } from '@/api/queries';
import { studioKeys, type StudioChanges } from '@/api/studio';
import { Input } from '@/components/ui/base/input';
import { Field } from '@/components/ui/primitives';
import { Select } from '@/components/ui/select';
import { useToast } from '@/components/ui/toast';
import { isAdmin } from '@/lib/roles';
import { variableFrom } from '@/lib/studio';
import { errorsOf, FormDialog, useDialogSend } from './form-dialog';

const NEW = '\0new';
/** What a credential may be called (the server's rule). */
const NAME = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;

/**
 * Gives an agent a secret. With `variable` the agent is waiting for that one: it is not asked for again, and the key that
 * fits by name is chosen. An administrator can paste a new key here; it goes to Credentials, and the pack keeps its name.
 */
export function SecretDialog({
  agent,
  options,
  changes,
  variable: wanted,
  onClose,
}: {
  agent: StudioOutlineAgent;
  options: StudioOptions;
  changes: StudioChanges;
  variable?: string | undefined;
  onClose: () => void;
}) {
  const id = useId();
  const toast = useToast();
  const qc = useQueryClient();
  const me = useMe();
  const admin = isAdmin(me.data?.roles);
  const create = useCreateSecret();
  /** What it is given for this variable now, when it is given something. */
  const current = agent.secrets.find((s) => s.variable === wanted)?.secret;
  // One that is no longer in Credentials is still what the pack says, so it is in the list.
  const known =
    current && !options.secrets.includes(current) ? [current, ...options.secrets] : options.secrets;
  // Never another key in its place: one that does not fit by name is the person's to choose.
  const [picked, setPicked] = useState(
    current ?? (wanted ? known.find((k) => variableFrom(k) === wanted) : known[0]) ?? NEW,
  );
  const [typed, setTyped] = useState(wanted ?? '');
  const [value, setValue] = useState('');
  const [ownVariable, setOwnVariable] = useState<string>();
  const [tried, setTried] = useState(false);
  const [failed, setFailed] = useState<string>();
  /** The key this dialog already saved, so trying again after a failed change does not save it twice. */
  const [saved, setSaved] = useState<string>();
  const send = useDialogSend(changes);

  const fresh = picked === NEW;
  const secret = fresh ? typed.trim() : picked;
  const variable = wanted ?? ownVariable ?? variableFrom(secret);
  const taken = fresh && !!value.trim() && known.includes(secret) && saved !== secret;
  const local = {
    secret: !secret
      ? 'Give the name of the secret'
      : fresh && !NAME.test(secret)
        ? 'Start with a letter; use letters, digits, dots, dashes and underscores'
        : taken
          ? `There is already a key called ${secret}. Choose it from the list, or use another name`
          : undefined,
    variable: !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)
      ? 'Use capital letters, digits and underscores, for example GITHUB_TOKEN'
      : undefined,
  };
  const problem = (f: keyof typeof local) =>
    send.errors.fields[f] ?? (tried ? local[f] : undefined);

  const submit = async () => {
    setTried(true);
    setFailed(undefined);
    if (Object.values(local).some(Boolean) || create.isPending || send.busy) return;
    if (fresh && value.trim() && saved !== secret) {
      try {
        await create.mutateAsync({ name: secret, kind: 'other', value: value.trim() });
        setSaved(secret);
        void qc.invalidateQueries({ queryKey: studioKeys.options });
      } catch (e) {
        const r = errorsOf(e);
        setFailed(r.other ?? Object.values(r.fields)[0] ?? 'The key was not saved. Try again.');
        return;
      }
    }
    await send.run({ op: 'setSecret', agent: agent.id, variable, secret }, () => {
      toast.ok(`${agent.role || agent.id} has ${variable}`);
      onClose();
    });
  };

  return (
    <FormDialog
      title={current ? `Change ${wanted}` : wanted ? `Give it ${wanted}` : 'Give it a secret'}
      action={fresh && value.trim() ? 'Save and give it' : 'Give it'}
      busy={send.busy || create.isPending}
      onClose={onClose}
      onSubmit={() => void submit()}
      error={failed ?? send.errors.other}
    >
      {known.length > 0 && (
        <Field label="Key" htmlFor={`${id}-secret`} error={fresh ? undefined : problem('secret')}>
          <Select
            id={`${id}-secret`}
            value={picked}
            onChange={(e) => setPicked(e.target.value)}
            className="w-full"
          >
            {known.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
            <option value={NEW}>{admin ? 'Add a key…' : 'Another name…'}</option>
          </Select>
        </Field>
      )}
      {fresh && admin && (
        <Field
          label="New key"
          htmlFor={`${id}-value`}
          hint="Stored encrypted in Credentials. The pack keeps only its name. Leave it empty if the key is kept somewhere else"
        >
          <Input
            id={`${id}-value`}
            type="password"
            autoComplete="off"
            value={value}
            data-autofocus
            onChange={(e) => setValue(e.target.value)}
            className="measured w-full"
          />
        </Field>
      )}
      {fresh && (
        <Field
          label="Name"
          htmlFor={`${id}-typed`}
          {...(admin ? {} : { hint: 'An administrator adds the key itself, in Credentials' })}
          error={problem('secret')}
        >
          <Input
            id={`${id}-typed`}
            value={typed}
            {...(admin ? {} : { 'data-autofocus': true })}
            placeholder="GITHUB_TOKEN"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => setTyped(e.target.value)}
            aria-invalid={!!problem('secret')}
            className="measured w-full"
          />
        </Field>
      )}
      {!wanted && (
        <Field
          label="As the variable"
          htmlFor={`${id}-var`}
          hint="The name the agent reads it by."
          error={problem('variable')}
        >
          <Input
            id={`${id}-var`}
            value={variable}
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) =>
              setOwnVariable(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))
            }
            aria-invalid={!!problem('variable')}
            className="measured w-full"
          />
        </Field>
      )}
      <p className="m-0 text-[13px]">
        <Link to="/settings/credentials">See all keys</Link>
      </p>
    </FormDialog>
  );
}
