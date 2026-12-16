import { z } from 'zod';
import { iso } from './common.js';

// ---- The organisation's secrets (ADR-0036, ADR-0035) -------------------------------------
//
// Hosted agents use only credentials the organisation provides. Values are write-only: no schema here has a field that
// carries one on the way out, and nothing in a response is derived from one.

/** `apiKey` and `cloudCredential` are the modes a backend's `auth` offers; `other` is anything else an agent needs. */
export const orgSecretKind = z.enum(['apiKey', 'cloudCredential', 'other']);
export type OrgSecretKindName = z.infer<typeof orgSecretKind>;

/** What a secret is called: the reference a pack's `secrets` binding names. */
export const orgSecretName = z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/, {
  message: 'Start with a letter; letters, digits, dots, dashes and underscores, up to 64',
});

export const orgSecretLocation = z.enum(['internal', 'vault']);

export const orgSecret = z.object({
  name: z.string(),
  kind: orgSecretKind,
  description: z.string(),
  /** The backend this credential is for (`a2a-claude`), when it was chosen from the list. */
  provider: z.string().optional(),
  /** The variable the agent gets it as (`ANTHROPIC_API_KEY`), when it was chosen from a backend's modes. */
  env: z.string().optional(),
  /** `internal`: sealed in Krama's database. `vault`: in the organisation's external secret manager. */
  location: orgSecretLocation,
  createdBy: z.string(),
  createdAt: iso,
  updatedBy: z.string(),
  updatedAt: iso,
  /** The last time a hosted runner was handed the value. */
  lastUsedAt: iso.optional(),
  lastUsedRunId: z.string().optional(),
});
export type OrgSecretView = z.infer<typeof orgSecret>;

export const createOrgSecret = z.object({
  name: orgSecretName,
  kind: orgSecretKind,
  description: z.string().max(500).optional(),
  provider: z.string().max(100).optional(),
  env: z.string().max(128).optional(),
  /** Shown to no one afterwards. Up to 16 KiB. */
  value: z
    .string()
    .min(1)
    .max(16 * 1024),
});

export const updateOrgSecret = z
  .object({
    /** Replaces the value. The old one is gone. */
    value: z
      .string()
      .min(1)
      .max(16 * 1024)
      .optional(),
    description: z.string().max(500).optional(),
    kind: orgSecretKind.optional(),
  })
  .refine((v) => v.value !== undefined || v.description !== undefined || v.kind !== undefined, {
    message: 'Change at least one thing',
  });

export const orgSecretTestResult = z.object({
  /** Whether a value is stored where the secret is kept. It says nothing of whether the provider accepts it. */
  present: z.boolean(),
  location: orgSecretLocation,
});

/** Where an organisation keeps its secrets. The token of an external manager is never shown. */
export const orgSecretSettings = z.object({
  backend: z.enum(['internal', 'vault']),
  vault: z
    .object({
      address: z.string(),
      mount: z.string(),
      pathPrefix: z.string(),
      namespace: z.string().optional(),
      /** Whether a token is held (its value is never shown). */
      tokenSet: z.boolean(),
    })
    .optional(),
  updatedAt: iso.optional(),
  updatedBy: z.string().optional(),
});

export const updateOrgSecretSettings = z.object({
  /** Where new and replaced values are kept. Existing secrets stay where they are until their value is replaced. */
  backend: z.enum(['internal', 'vault']),
  vault: z
    .object({
      address: z.string().max(500),
      /** The KV v2 mount (default `secret`). */
      mount: z.string().max(100).optional(),
      /** Under the mount (default `krama/<organisation>`). */
      pathPrefix: z.string().max(200).optional(),
      namespace: z.string().max(200).optional(),
    })
    .optional(),
  /** The Vault token, write-only. Omit it to keep the one held. */
  token: z.string().min(1).max(4096).optional(),
});
