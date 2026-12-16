import type { BackendDescriptor, OrgSecretView } from '@kramahq/contract';

/** A credential an organisation can give hosted agents, taken from what the backends say they accept (never a subscription). */
export interface CredentialOption {
  /** `apiKey:ANTHROPIC_API_KEY`. */
  id: string;
  mode: 'apiKey' | 'cloudCredential';
  /** The variables the agent gets it as; one secret each, named after it. */
  env: string[];
  /** For a person: "Claude API key". */
  label: string;
  /** The backends this serves, by id. */
  backends: string[];
}

const MODE_WORD = { apiKey: 'API key', cloudCredential: 'cloud credentials' } as const;

/** A secret's kind, in words, for the administrator's details. */
export const KIND_WORD: Record<OrgSecretView['kind'], string> = {
  apiKey: 'API key',
  cloudCredential: 'Cloud credentials',
  other: 'Other',
};

/**
 * The credentials hosted agents can use, from the backends' declared modes. Backends that take the same variables share
 * one option (so a person picks "Claude API key" once), and the right variable names are used without anyone typing them.
 */
export function credentialOptions(backends: readonly BackendDescriptor[]): CredentialOption[] {
  const byId = new Map<
    string,
    { mode: CredentialOption['mode']; env: string[]; labels: string[]; backends: string[] }
  >();
  for (const b of backends)
    for (const m of b.auth?.modes ?? []) {
      if (m.mode === 'subscriptionLogin' || m.env.length === 0) continue;
      const id = `${m.mode}:${m.env.join(',')}`;
      const held = byId.get(id) ?? { mode: m.mode, env: [...m.env], labels: [], backends: [] };
      held.labels.push(b.label);
      held.backends.push(b.id);
      byId.set(id, held);
    }
  return [...byId].map(([id, o]) => ({
    id,
    mode: o.mode,
    env: o.env,
    label: `${o.labels.join(' / ')} ${MODE_WORD[o.mode]}`,
    backends: o.backends,
  }));
}

/** One line of the list: a credential as a person thinks of it, which may be several secrets (a cloud credential is a few variables). */
export interface CredentialRow {
  key: string;
  title: string;
  secrets: OrgSecretView[];
  /** The most recent use of any of its secrets. */
  lastUsedAt?: string | undefined;
}

/** Groups the organisation's secrets into rows named as the form named them; a secret made another way is its own row. */
export function credentialRows(
  secrets: readonly OrgSecretView[],
  backends: readonly BackendDescriptor[],
): CredentialRow[] {
  const options = credentialOptions(backends);
  const rows = new Map<string, CredentialRow>();
  for (const s of secrets) {
    const option =
      s.provider && s.kind !== 'other'
        ? options.find((o) => o.mode === s.kind && o.backends.includes(s.provider!))
        : undefined;
    const key = option ? option.id : `name:${s.name}`;
    const row = rows.get(key) ?? { key, title: option ? option.label : s.name, secrets: [] };
    row.secrets.push(s);
    if (s.lastUsedAt && (!row.lastUsedAt || s.lastUsedAt > row.lastUsedAt))
      row.lastUsedAt = s.lastUsedAt;
    rows.set(key, row);
  }
  return [...rows.values()];
}
