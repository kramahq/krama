import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/base/input';
import { Link } from '@tanstack/react-router';
import type { OrgSecretView } from '@kramahq/contract';
import { useState } from 'react';
import { useBackends, useMe, useOrgSecrets } from '@/api/queries';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { isAdmin } from '@/lib/roles';

// Not a valid key name, so no stored key can collide with it.
const TYPE = '::type-by-hand::';

/** What a person sees for a stored key: its name and, when it was added for a backend, whose key it is. */
export function secretLabel(s: OrgSecretView, providers: ReadonlyMap<string, string>): string {
  const provider = s.provider ? (providers.get(s.provider) ?? s.provider) : undefined;
  return provider ? `${s.name} (${provider})` : s.name;
}

/** The stored keys an administrator may pick from, by name. Never a value. `undefined` while loading or when the list is not for this person. */
export function useStoredKeys():
  { items: OrgSecretView[]; providers: Map<string, string>; refresh: () => void } | undefined {
  const me = useMe();
  const admin = isAdmin(me.data?.roles);
  const secrets = useOrgSecrets(admin);
  const backends = useBackends();
  if (!admin || !secrets.data) return undefined;
  return {
    items: secrets.data.items as OrgSecretView[],
    providers: new Map(
      (backends.data?.items ?? []).map((b) => [b.id, (b as { label?: string }).label ?? b.id]),
    ),
    refresh: () => void secrets.refetch(),
  };
}

/** Where a key is added. Opens in a new tab, so what has been typed here is still here when the person comes back. */
export function AddKeyLink({ refresh }: { refresh?: () => void }) {
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink3">
      <Link
        to="/settings/credentials"
        target="_blank"
        rel="noreferrer"
        className="text-ink underline"
      >
        Add a key (opens in a new tab)
      </Link>
      {refresh && (
        <Button size="sm" variant="ghost" onClick={refresh}>
          Refresh the list
        </Button>
      )}
    </span>
  );
}

/**
 * The reference an agent's secret is bound to. For an administrator it is a list of the organisation's stored keys,
 * "None" first, each with the provider it was added for; typing a reference by hand (a key kept in an external store)
 * is one choice away. Anyone who may not read the key list, and an organisation with no keys yet, gets a text field,
 * as before. A typed reference that matches no stored key is said so in words and never blocks.
 */
export function SecretRefPicker({
  label,
  value,
  onChange,
  onBlur,
  disabled,
  className,
}: {
  /** The accessible name of the control. */
  label: string;
  value: string;
  /** The chosen reference, and the stored key it came from when it was picked from the list. */
  onChange: (ref: string, picked?: OrgSecretView) => void;
  onBlur?: () => void;
  disabled?: boolean;
  className?: string;
}) {
  const stored = useStoredKeys();
  const items = stored?.items ?? [];
  const known = items.some((s) => s.name === value);
  // A value that is not on the list (a draft, an external reference) starts as typed.
  const [typing, setTyping] = useState(() => value !== '' && !known);
  const pick = !!stored && items.length > 0 && !typing;
  const unknown = !!stored && value.trim() !== '' && !known;

  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      {pick ? (
        <Select
          aria-label={label}
          value={value}
          disabled={disabled}
          onBlur={onBlur}
          onChange={(e) => {
            if (e.target.value === TYPE) {
              setTyping(true);
              onChange('');
              return;
            }
            onChange(
              e.target.value,
              items.find((s) => s.name === e.target.value),
            );
          }}
          className="measured w-full"
        >
          <option value="">None</option>
          {items.map((s) => (
            <option key={s.name} value={s.name}>
              {secretLabel(s, stored.providers)}
            </option>
          ))}
          <option value={TYPE}>Type a reference by hand…</option>
        </Select>
      ) : (
        <Input
          aria-label={label}
          value={value}
          disabled={disabled}
          placeholder="service-token"
          spellCheck={false}
          autoComplete="off"
          onBlur={onBlur}
          onChange={(e) => onChange(e.target.value)}
          className="measured w-full"
        />
      )}
      {stored && typing && items.length > 0 && (
        <div>
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => {
              setTyping(false);
              if (!known) onChange('');
            }}
          >
            Pick from stored keys
          </Button>
        </div>
      )}
      {unknown && (
        <p role="status" className="m-0 text-[13px] text-warn">
          No stored key is named {value.trim()}. That is fine for a key kept in an external store.
          Otherwise pick one from the list or add it.
        </p>
      )}
      {stored && (items.length === 0 || unknown) && <AddKeyLink refresh={stored.refresh} />}
    </div>
  );
}
