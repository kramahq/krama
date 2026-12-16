import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import type { LocalPolicy } from './policy.js';

/**
 * The runner's local policy file (ADR-0035, "Trust on the user's machine").
 *
 * `runner.yaml` lives in the runner's config directory, on the machine. It is written by the person (or the
 * administrator) who owns the machine, with `krama runner policy` or by hand. Nothing on the runner link can read it
 * into a different value or write it: the link has no request that touches it, and this module is the only reader.
 *
 * A file that cannot be understood stops the runner from starting (`PolicyFileError`, with a message that says what is
 * wrong and where). While running, a file that becomes unreadable makes the runner refuse every spawn until it is
 * fixed: a typo must never widen what an agent may do.
 */

export const POLICY_FILE_NAME = 'runner.yaml';
export const POLICY_VERSION = 1;

/** A pack or agent source whose bundles run without asking. Matched on what the control plane says the source is. */
const trustedSource = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('git'),
      /** The repository, e.g. `https://github.com/acme/agents`. A trailing `.git` or `/` does not matter. */
      url: z.string().min(1).max(2048),
      /** Only this branch or tag. Absent: any. */
      ref: z.string().min(1).max(256).optional(),
      /** Only these bundle digests (`sha256:…`). Absent: any digest from the source. Pin them where you can. */
      digests: z.array(z.string().regex(/^sha256:[0-9a-f]{64}$/)).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('pack'),
      /** The pack's name in the catalog, e.g. `acme/reviewer`. */
      name: z.string().min(1).max(256),
      digests: z.array(z.string().regex(/^sha256:[0-9a-f]{64}$/)).optional(),
    })
    .strict(),
]);
export type TrustedSource = z.infer<typeof trustedSource>;

/** An MCP server that agents on this machine may use: by name, or by name and the command it starts. */
const mcpServerRule = z.union([
  z.string().min(1).max(256),
  z.object({ name: z.string().min(1).max(256), command: z.string().min(1).max(1024) }).strict(),
]);

export const KEEP_AWAKE_MODES = ['while-running', 'always', 'never'] as const;

export const policyFileSchema = z
  .object({
    version: z.literal(POLICY_VERSION).default(POLICY_VERSION),
    /** Backends this machine may start (`a2a-codex`, …). Absent: every backend the runner knows. */
    backends: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).optional(),
    /** Folders agents may work in or be started from. Absent: anywhere. */
    workspaceRoots: z.array(z.string().min(1)).optional(),
    /** MCP servers agents may use. Absent: any the person approved with the digest. `[]`: none. */
    mcpServers: z.array(mcpServerRule).optional(),
    /**
     * The settings a control plane may change in an agent's configuration, as dotted paths (`*`: everything not on
     * the built-in deny-list). It can only narrow what the protocol allows. Absent: `*`.
     */
    overlayAllow: z.array(z.string().min(1).max(256)).optional(),
    /** Whether this machine takes runs nobody started at it (scheduled, webhook). Default: no. */
    acceptUnattended: z.boolean().default(false),
    /**
     * Whether a server may start agents on this machine without the sandbox (a pack whose sandbox is set to off).
     * Default: no, so agents stay confined to their run workspace whatever the server says.
     */
    allowUnsandboxed: z.boolean().default(false),
    /** Sources whose bundles are approved beforehand. Default: none, so every digest is asked about. */
    trustedSources: z.array(trustedSource).default([]),
    uploads: z
      .object({
        /** The largest workspace file the runner sends to the control plane whole; larger ones go by hash only. */
        maxFileBytes: z
          .int()
          .nonnegative()
          .max(1024 * 1024 * 1024)
          .default(1024 * 1024),
      })
      .strict()
      .default({ maxFileBytes: 1024 * 1024 }),
    /** Keep the machine awake: `while-running` (while an agent runs), `always`, or `never`. */
    keepAwake: z.enum(KEEP_AWAKE_MODES).default('while-running'),
    /** Hold the machine awake only while it is on mains power, so a run never drains a battery overnight. Default: no. */
    keepAwakeOnlyOnMains: z.boolean().default(false),
  })
  .strict();

/** The policy as the runner uses it, with every default filled in. */
export type PolicyFile = z.infer<typeof policyFileSchema>;

/** What a policy that was never written says: attended runs only, every digest asked about. */
export const defaultPolicy = (): PolicyFile => policyFileSchema.parse({});

/** The file could not be read or understood. The message says what to fix. */
export class PolicyFileError extends Error {
  override name = 'PolicyFileError';
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(message);
  }
}

/** Reads policy text. Throws `PolicyFileError` naming the first problems found. */
export function parsePolicy(text: string, path = POLICY_FILE_NAME): PolicyFile {
  let raw: unknown;
  try {
    raw = text.trim() === '' ? {} : parse(text);
  } catch (e) {
    throw new PolicyFileError(
      `${path} is not valid YAML: ${(e as Error).message.split('\n')[0]}. Fix it, or remove the file to use the safe defaults.`,
      path,
    );
  }
  if (raw === null || raw === undefined) raw = {};
  const r = policyFileSchema.safeParse(raw);
  if (r.success) return r.data;
  const problems = r.error.issues
    .slice(0, 5)
    .map((i) => `${i.path.length ? i.path.join('.') : 'the file'}: ${i.message}`)
    .join('; ');
  throw new PolicyFileError(
    `${path} has a problem (${problems}). Fix it, or remove the file to use the safe defaults.`,
    path,
  );
}

/** The path of the policy file in a runner's config directory. */
export const policyPath = (configDir: string): string => join(configDir, POLICY_FILE_NAME);

/**
 * Reads the file. A file that does not exist is the defaults (the safe ones); one that cannot be read or understood
 * throws `PolicyFileError`.
 */
export function loadPolicyFile(path: string): PolicyFile {
  if (!existsSync(path)) return defaultPolicy();
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new PolicyFileError(`${path} cannot be read: ${(e as Error).message}`, path);
  }
  return parsePolicy(text, path);
}

/** Writes the policy (validated first), atomically, as a documented file that a person can edit. */
export function savePolicyFile(path: string, policy: unknown): PolicyFile {
  const checked = policyFileSchema.parse(policy);
  const tmp = `${path}.${process.pid}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(tmp, `${POLICY_HEADER}${stringify(checked, { lineWidth: 100 })}`, {
    mode: 0o600,
  });
  renameSync(tmp, path);
  return checked;
}

/** Writes the commented template with the safe defaults, unless a file is already there. Returns whether it wrote. */
export function ensurePolicyFile(path: string): boolean {
  if (existsSync(path)) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, POLICY_TEMPLATE, { mode: 0o600 });
  return true;
}

const POLICY_HEADER = `# Krama runner policy. This file is yours: nothing a server sends can change it.
# Reference: every setting is optional; what is missing takes the safe default.

`;

/** The documented template, every setting commented with what it does and its default. */
export const POLICY_TEMPLATE = `# Krama runner policy (runner.yaml)
#
# This file lives on your machine and only you change it. The Krama server cannot read it into a different
# value and cannot write it. Every setting is optional; what you leave out takes the safe default below.
# After you save, the runner picks the change up without a restart. A mistake here stops the runner from
# starting (or, while running, from starting any agent) until it is fixed: it never silently allows more.

version: 1

# Which agent backends this machine may start. Leave out to allow any backend the runner knows.
# backends: [a2a-claude-code, a2a-codex]

# Folders agents may work in. Leave out to allow anywhere.
# workspaceRoots:
#   - ~/projects

# MCP servers agents may use. Leave out to allow the ones you approve together with an agent.
# Use a name, or a name with the command it must start: [{ name: github, command: npx }]. [] allows none.
# mcpServers: [github]

# Which settings of an agent a server may change for one run, as dotted paths. Leave out for all that are
# safe. Settings that start a program are never allowed, whatever you write.
# overlayAllow: [model, systemPrompt]

# Whether this machine takes runs nobody started at it (scheduled and webhook runs). Default: false.
# Even when true, only agents you approved beforehand (or from a trusted source) run unattended.
acceptUnattended: false

# Whether an agent may run without the sandbox when the server asks for that (a pack whose sandbox is set to off).
# Without the sandbox an agent can use this computer and your logins like you can. Default: false.
allowUnsandboxed: false

# Sources whose agents run without asking. Default: none, so you are asked about each new agent.
# The server tells the runner where an agent came from, so pin the digests of what you trust where you can.
# trustedSources:
#   - { type: git, url: https://github.com/acme/agents, ref: main }
#   - { type: pack, name: acme/reviewer, digests: ["sha256:0123…"] }

# What the runner sends to the server from an agent's workspace.
uploads:
  # Files larger than this many bytes are never sent whole, only their name and hash. Default: 1 MiB.
  maxFileBytes: 1048576

# Keep this machine awake: while-running (default), always, or never.
# A closed lid, a low battery or a machine that is switched off still stops the work; the run then waits for you.
keepAwake: while-running

# Keep it awake only while it is on mains power. Default: false.
keepAwakeOnlyOnMains: false
`;

/**
 * Today's checks (`PolicyGate`) read this: the backends and folders of the file. The other settings are read by the
 * consent gate and by the parts of the runner they concern.
 */
export function toLocalPolicy(p: PolicyFile): LocalPolicy {
  return {
    ...(p.backends ? { allowedBackends: p.backends } : {}),
    ...(p.workspaceRoots ? { workspaceRoots: p.workspaceRoots } : {}),
  };
}

const normalizeGit = (url: string): string => {
  let u = url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const ssh = /^git@([^:]+):(.+)$/.exec(u);
  if (ssh) u = `https://${ssh[1]}/${ssh[2]}`;
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host.toLowerCase()}${x.pathname}`;
  } catch {
    return u;
  }
};

/** What a bundle says about where it came from (`bundle.source` of a spawn). Only the control plane's word. */
export interface BundleSource {
  type: 'git' | 'pack' | 'local';
  url?: string | undefined;
  ref?: string | undefined;
  name?: string | undefined;
}

/** Whether the policy approved this source (and, if it pins digests, this digest) beforehand. */
export function sourceTrusted(
  policy: PolicyFile,
  source: BundleSource | undefined,
  digest: string,
): boolean {
  if (!source) return false;
  return policy.trustedSources.some((t) => {
    if (t.digests && !t.digests.includes(digest)) return false;
    if (t.type === 'git')
      return (
        source.type === 'git' &&
        !!source.url &&
        normalizeGit(source.url) === normalizeGit(t.url) &&
        (!t.ref || source.ref === t.ref)
      );
    return source.type === 'pack' && !!source.name && source.name === t.name;
  });
}

/** An MCP server an agent asks for: its name, and the command it would start (absent for one reached by URL). */
export interface McpAsk {
  name: string;
  command?: string | undefined;
}

/** The servers the policy does not allow, as a plain list. Empty when the policy has no `mcpServers` or all are allowed. */
export function mcpServersRefused(policy: PolicyFile, asked: readonly McpAsk[]): string[] {
  const rules = policy.mcpServers;
  if (!rules) return [];
  return asked
    .filter(
      (a) =>
        !rules.some((r) =>
          typeof r === 'string' ? r === a.name : r.name === a.name && r.command === a.command,
        ),
    )
    .map((a) => a.name);
}

export interface PolicyState {
  policy: PolicyFile;
  /** Set when the file has become unreadable while running: every spawn is refused with this. */
  error?: string;
}

/**
 * The policy as one runner holds it: read when the runner starts, read again whenever the file changes. `open` throws
 * for a file that is wrong (the runner does not start). Afterwards a wrong file is not an exception: `state().error` is
 * set and the runner refuses to start agents until the file is fixed, so the old, wider policy is not kept either.
 */
export class PolicyStore {
  private cur: PolicyState;
  private stamp: string;
  private readonly listeners = new Set<(s: PolicyState, prev: PolicyState) => void>();

  private constructor(
    readonly path: string,
    first: PolicyFile,
  ) {
    this.cur = { policy: first };
    this.stamp = stampOf(path);
  }

  static open(path: string): PolicyStore {
    return new PolicyStore(path, loadPolicyFile(path));
  }

  /** A policy held in memory (tests, and callers with no file). It never changes. */
  static of(policy: unknown = {}): PolicyStore {
    const s = new PolicyStore('', policyFileSchema.parse(policy));
    s.stamp = '';
    return s;
  }

  /** The policy now. Looks at the file's size and time first, so a change is seen without a watcher. */
  state(): PolicyState {
    this.refresh();
    return this.cur;
  }

  get policy(): PolicyFile {
    return this.state().policy;
  }

  /** Reads the file again if it changed. Returns whether the state changed. */
  refresh(force = false): boolean {
    if (!this.path) return false;
    const stamp = stampOf(this.path);
    if (!force && stamp === this.stamp) return false;
    this.stamp = stamp;
    const prev = this.cur;
    try {
      this.cur = { policy: loadPolicyFile(this.path) };
    } catch (e) {
      this.cur = { policy: prev.policy, error: (e as Error).message };
    }
    for (const l of [...this.listeners]) l(this.cur, prev);
    return true;
  }

  /** Called when the policy (or its error) changed. */
  onChange(listener: (s: PolicyState, prev: PolicyState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Checks for changes every `ms` (default 2 s). Returns a function that stops it. The timer never keeps the process alive. */
  watch(ms = 2000): () => void {
    const t = setInterval(() => this.refresh(), ms);
    t.unref();
    return () => clearInterval(t);
  }
}

function stampOf(path: string): string {
  try {
    const s = statSync(path);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return 'missing';
  }
}
