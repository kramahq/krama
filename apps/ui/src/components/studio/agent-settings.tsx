import type { StudioOutlineAgent } from '@kramahq/contract';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { useBackends } from '@/api/queries';
import { useQueuedText, type StudioChanges } from '@/api/studio';
import { Input } from '@/components/ui/base/input';
import { Textarea } from '@/components/ui/base/textarea';
import { Badge, Disclosure, Field } from '@/components/ui/primitives';
import { Select } from '@/components/ui/select';
import { useToast } from '@/components/ui/toast';
import {
  describeOption,
  otherSettings,
  settingChange,
  settingValue,
  settingsOf,
  type OtherSetting,
  type Setting,
} from '@/lib/agent-settings';
import { linesOf } from '@/lib/tool-words';

interface Given {
  agent: StudioOutlineAgent;
  config: Record<string, unknown> | undefined;
  changes: StudioChanges;
}

/** A setting chosen from a list. The choice shows at once, and goes back if it could not be saved. */
function Choose({
  agent,
  config,
  changes,
  path,
  label,
  help,
  unset,
  options,
}: Given & {
  path: string[];
  label: string;
  help?: string | undefined;
  unset: string;
  options: { value: string; label: string; json?: unknown }[];
}) {
  const id = useId();
  const toast = useToast();
  const now = settingValue(config, path);
  const [picked, setPicked] = useState<{ to: string; from: unknown }>();
  const saved = now === undefined ? '' : String(now);
  // Until the document says something else than it did when the choice was made.
  const value = picked && picked.from === now ? picked.to : saved;
  // A value written by hand that is not on offer is shown as it is, never as if nothing were set.
  const known = value === '' || options.some((o) => o.value === value);
  const pick = (to: string) => {
    const option = options.find((o) => o.value === to);
    const c = settingChange(
      agent.id,
      config,
      path,
      to === '' ? undefined : option && 'json' in option ? option.json : to,
    );
    if (!c) return;
    setPicked({ to, from: now });
    changes.send(c, { key: `setting:${agent.id}:${path.join('.')}` }).catch((e: unknown) => {
      setPicked(undefined);
      toast.error(`${label} was not changed`, e instanceof Error ? e.message : undefined);
    });
  };
  return (
    <Field label={label} htmlFor={id} hint={help}>
      <Select id={id} value={value} onChange={(e) => pick(e.target.value)} className="w-full">
        <option value="">{unset}</option>
        {!known && <option value={value}>{value}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** A setting that is typed: a number, a text, or one thing per line. */
function Type({
  agent,
  config,
  changes,
  path,
  label,
  help,
  kind,
  per = 1,
}: Given & {
  path: string[];
  label: string;
  help?: string | undefined;
  kind: 'number' | 'text' | 'lines';
  per?: number;
}) {
  const id = useId();
  /** What was typed and cannot be saved: it stays in the field, with why. */
  const [wrongText, setWrongText] = useState<string>();
  const now = settingValue(config, path);
  const shown =
    now === undefined
      ? ''
      : kind === 'lines'
        ? Array.isArray(now)
          ? now.map(String).join('\n')
          : ''
        : kind === 'number' && typeof now === 'number'
          ? String(now / per)
          : String(now);
  const wrong = (t: string) => kind === 'number' && t.trim() !== '' && !(Number(t) >= 0);
  const field = useQueuedText({
    changes,
    key: `setting:${agent.id}:${path.join('.')}`,
    value: shown,
    change: (t) => {
      if (wrong(t) || t === shown) return undefined;
      const value =
        kind === 'lines'
          ? linesOf(t)
          : kind === 'number'
            ? Math.round(Number(t) * per * 1e6) / 1e6
            : t.trim();
      const empty = kind === 'lines' ? (value as string[]).length === 0 : t.trim() === '';
      return settingChange(agent.id, config, path, empty ? undefined : value);
    },
  });
  const given = {
    id,
    value: wrongText ?? field.value,
    onFocus: field.focus,
    onChange: (e: { target: { value: string } }) => {
      setWrongText(undefined);
      field.set(e.target.value);
    },
    onBlur: () => {
      if (wrong(field.value)) setWrongText(field.value);
      field.commit();
    },
  };
  return (
    <Field
      label={label}
      htmlFor={id}
      hint={help}
      error={
        wrongText !== undefined ? 'Give a number, 0 or more' : (field.refused?.error ?? undefined)
      }
    >
      {kind === 'lines' ? (
        <Textarea {...given} rows={2} spellCheck={false} className="measured w-full" />
      ) : (
        <Input
          {...given}
          {...(kind === 'number'
            ? { inputMode: 'decimal' as const, placeholder: 'Not set' }
            : { spellCheck: false })}
          className="w-full"
        />
      )}
    </Field>
  );
}

const Simple = ({ setting: s, ...given }: Given & { setting: Setting }) =>
  s.options ? (
    <Choose
      {...given}
      path={s.path}
      label={s.label}
      help={s.help}
      unset={s.unset}
      options={s.options}
    />
  ) : (
    <Type
      {...given}
      path={s.path}
      label={s.label}
      help={s.help}
      kind="number"
      {...(s.per ? { per: s.per } : {})}
    />
  );

const YES_NO = [
  { value: 'true', label: 'Yes', json: true },
  { value: 'false', label: 'No', json: false },
];

/** One option as its backend describes it, by the name it has in the pack file. */
function Other({ setting, name, ...given }: Given & { setting: OtherSetting; name: string }) {
  const { option: o, path } = setting;
  const field = { ...given, path, label: o.key, help: describeOption(o) };
  const written = settingValue(given.config, path) !== undefined;
  return (
    <li className="flex flex-col gap-1.5 p-3 md:p-4">
      {o.type === 'enum' ? (
        <Choose
          {...field}
          unset="Not set"
          options={(o.values ?? []).map((v) => ({ value: v, label: v }))}
        />
      ) : o.type === 'boolean' ? (
        <Choose {...field} unset="Not set" options={YES_NO} />
      ) : o.type === 'number' ? (
        <Type {...field} kind="number" />
      ) : o.type === 'string' ? (
        <Type {...field} kind="text" />
      ) : o.type === 'string[]' ? (
        <Type {...field} kind="lines" help={`${describeOption(o)} One per line.`} />
      ) : (
        <div className="flex flex-col gap-0.5">
          <span className="text-[13px] font-medium text-ink">{o.key}</span>
          <span className="text-[13px] text-ink3">{describeOption(o)}</span>
          <Link to="/studio/p/$name/file" params={{ name }} className="self-start text-[13px]">
            {written ? 'Change it in the pack file' : 'Set it in the pack file'}
          </Link>
        </div>
      )}
      {(o.risk === 'high' || o.confined) && (
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink3">
          {o.risk === 'high' && <Badge tone="warn">Asks to be allowed</Badge>}
          {o.confined && 'Left out while the agent is sandboxed'}
        </span>
      )}
    </li>
  );
}

/**
 * How an agent works, beside its model: a few settings in plain words, and under "All settings" every option its backend
 * takes, by the name it has in the pack file.
 */
export function AgentSettings({ name, ...given }: Given & { name: string }) {
  const id = given.agent.backend?.id;
  const backends = useBackends();
  const backend = backends.data?.items.find((b) => b.id === id);
  const others = otherSettings(backend);
  const set = others.filter((s) => settingValue(given.config, s.path) !== undefined).length;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-2">
        {settingsOf(id).map((s) => (
          <Simple key={`${id}:${s.path.join('.')}`} {...given} setting={s} />
        ))}
      </div>
      {others.length > 0 && (
        <Disclosure quiet title="All settings" summary={set ? `${set} set` : ''}>
          <ul className="panel m-0 flex list-none flex-col divide-y divide-line p-0">
            {others.map((s) => (
              <Other key={`${id}:${s.option.key}`} {...given} setting={s} name={name} />
            ))}
          </ul>
        </Disclosure>
      )}
    </div>
  );
}
