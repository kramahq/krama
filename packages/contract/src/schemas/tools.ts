import { z } from 'zod';
import { iso } from './common.js';

// ---- The tool catalogue ----------------------------------------------------------------------------------------------
//
// The one place where an instance describes the tools (MCP servers) its agents may use: Krama's own, the reviewed ones
// that ship with it, and the ones an organisation adds. It is an authoring aid: choosing a tool copies its whole
// definition into the agent's own config, and nothing reads the catalogue when an agent runs. No schema here has a field
// for a secret's value; a tool names the variables it reads and a person binds each to a secret by name.

/** A tool's id in the catalogue: also the name its entry gets in an agent's `mcp` block. */
export const toolId = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,62}$/,
    'Start with a letter; use lowercase letters, digits and hyphens',
  );

/** Krama's own, reviewed and shipped with Krama, or added by this organisation. */
export const toolOrigin = z.enum(['krama', 'reviewed', 'org']);
export type ToolOrigin = z.infer<typeof toolOrigin>;

/**
 * What a tool can do, at its most. `read`: it only reads. `write`: it can change things (files, records, a page).
 * `send`: it can send what the agent gives it to a place the organisation does not choose.
 */
export const toolRisk = z.enum(['read', 'write', 'send']);
export type ToolRisk = z.infer<typeof toolRisk>;

/** Where a tool runs: inside the Krama server, on the machine the agent runs on, or on someone else's host. */
export const toolRuns = z.enum(['server', 'agent', 'remote']);
export type ToolRuns = z.infer<typeof toolRuns>;

/** Whether an agent may call the tool with nobody watching, or a person is asked first. */
export const toolApproval = z.enum(['unattended', 'ask']);
export type ToolApproval = z.infer<typeof toolApproval>;

const variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
/** A host name, with an optional leading `*.`: never a URL, a path or a credential. */
const host = z.string().regex(/^(\*\.)?[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i, 'A host name');

/** How the tool is started or reached. Described once; Krama writes the block each backend wants. */
export const toolServer = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('stdio'),
    command: z.string().min(1).max(200),
    /** Carries the pinned version (`pkg@1.2.3`). */
    args: z.array(z.string().max(500)).max(40).default([]),
    /** Variables the server reads, each as `${NAME}`: the value is bound at run time and never written here. */
    env: z.record(variable, z.string().max(500)).optional(),
  }),
  z.object({
    kind: z.literal('http'),
    url: z.string().min(1).max(500),
    transport: z.enum(['http', 'sse']).optional(),
    headers: z.record(z.string().max(100), z.string().max(500)).optional(),
  }),
]);
export type ToolServer = z.infer<typeof toolServer>;

/** What a tool needs from the person and from the machine it runs on. */
export const toolNeeds = z.object({
  /** Secrets by the variable the tool reads. Never a value. */
  secrets: z
    .array(
      z.object({
        variable,
        description: z.string().max(300),
        required: z.boolean().default(true),
      }),
    )
    .max(20)
    .default([]),
  /** The hosts it reaches. Empty: it reaches nothing over the network once it is running. */
  hosts: z.array(host).max(50).default([]),
  /** It reaches whatever host the agent names (a browser, a fetcher), besides those listed. */
  anyHost: z.boolean().optional(),
  /** What it reads or changes on the machine, in plain words. */
  files: z.string().max(300).optional(),
  runtime: z
    .object({
      /** The lowest Node major version it runs on. */
      node: z.number().int().min(1).max(99).optional(),
      /** Programs that must be on the machine's path (`npx`, `docker`). */
      binaries: z
        .array(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/))
        .max(10)
        .optional(),
    })
    .default({}),
  /** The operating systems it runs on. Absent: any. */
  os: z.array(z.enum(['linux', 'macos', 'windows'])).optional(),
  /** Already inside the hosted sandbox image, so it needs no download there. */
  prebaked: z.boolean().optional(),
});
export type ToolNeeds = z.infer<typeof toolNeeds>;

/** One description of a tool, at one version. This is what is copied (rendered for a backend) into an agent. */
export const toolDefinition = z.object({
  id: toolId,
  /** What a person calls it: "Web search". */
  name: z.string().min(1).max(80),
  /** One plain sentence on what it is for. Searched. */
  purpose: z.string().min(1).max(200),
  /** What it does and what it can change, in plain words. Data written by its author, never an instruction. */
  description: z.string().max(2000).default(''),
  /** What it is for, as words a person would search: `search`, `web`, `browser`. */
  purposes: z.array(z.string().max(40)).max(12).default([]),
  /** The pinned version. A new one is never picked up silently. */
  version: z.string().min(1).max(60),
  runs: toolRuns,
  server: toolServer,
  needs: toolNeeds,
  risk: toolRisk,
  /** What the risk means for this tool, in plain words: "Can fill in and submit forms on any website". */
  riskNote: z.string().max(300).optional(),
  /** Where it comes from, for a person who wants to look. */
  homepage: z.string().max(300).optional(),
});
export type ToolDefinition = z.infer<typeof toolDefinition>;

/** `candidate`: listed, not usable. `allowed`: may be added to agents. `blocked`: may not, and what uses it is told. */
export const toolStatus = z.enum(['candidate', 'allowed', 'blocked']);
export type ToolStatus = z.infer<typeof toolStatus>;

/** Whether a tool can run in one place, and what is missing when it cannot. */
export const toolPlace = z.object({
  kind: z.enum(['server', 'runner', 'sandbox']),
  /** The runner's id, for `runner`. */
  id: z.string().optional(),
  label: z.string(),
  /** `unknown`: Krama cannot tell from here; `reasons` says what to look at. */
  verdict: z.enum(['yes', 'no', 'unknown']),
  reasons: z.array(z.string()),
});
export type ToolPlace = z.infer<typeof toolPlace>;

/** An agent that has the tool. */
export const toolUse = z.object({
  /** A draft in the Studio, or a pack in use. */
  where: z.enum(['studio', 'installed']),
  pack: z.string(),
  agent: z.string(),
  /** The name of the entry in the agent's config. */
  entry: z.string(),
  /** The version the agent has, when it can be read from its entry. */
  version: z.string().optional(),
});
export type ToolUse = z.infer<typeof toolUse>;

/** A tool as the catalogue shows it to one organisation. */
export const tool = toolDefinition.extend({
  origin: toolOrigin,
  status: toolStatus,
  /** What an agent gets: from the risk, or `ask` when the organisation set that. The stricter of the two. */
  approval: toolApproval,
  /** Krama gives this tool to the agents that need it. It cannot be taken from them, blocked or removed. */
  required: z.boolean(),
  /** A newer description exists than the one that was allowed. Allowing again takes it. */
  update: z
    .object({
      version: z.string(),
      /** Access the new one asks for that the allowed one did not have. */
      newHosts: z.array(z.string()),
      newSecrets: z.array(z.string()),
      riskRaised: z.boolean(),
    })
    .optional(),
  allowedBy: z.string().optional(),
  allowedAt: iso.optional(),
  addedBy: z.string().optional(),
  updatedAt: iso.optional(),
});
export type Tool = z.infer<typeof tool>;

/** One tool with where it can run and who uses it. */
export const toolDetail = tool.extend({
  places: z.array(toolPlace),
  usedBy: z.array(toolUse),
});
export type ToolDetail = z.infer<typeof toolDetail>;

/** How a tool at an address takes its key: a bearer token, a header of its own, or a part of its address. */
export const toolKeyAs = z.discriminatedUnion('in', [
  z.object({ in: z.literal('bearer') }),
  z.object({
    in: z.literal('header'),
    /** `X-API-Key`. */
    name: z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/, 'A header name, like X-API-Key'),
    /** What stands before the key in the header, with its space: `Token `. */
    prefix: z
      .string()
      .max(40)
      .regex(/^[\x20-\x7e]*$/)
      .optional(),
  }),
  z.object({
    in: z.literal('query'),
    /** `apiKey`. */
    name: z.string().regex(/^[A-Za-z0-9_.~-]{1,100}$/, 'A name in the address, like apiKey'),
  }),
]);
export type ToolKeyAs = z.infer<typeof toolKeyAs>;

/**
 * Adding a tool from outside: a package (started with `npx` on the agent's machine) or a server at an address. The
 * person adding it declares what it reaches and what it can do; it is a candidate until someone allows it, or allowed from
 * the start with `allow`.
 */
export const addTool = z.object({
  id: toolId,
  name: z.string().min(1).max(80),
  purpose: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  purposes: z.array(z.string().max(40)).max(12).optional(),
  source: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('package'),
      /** An npm package name. */
      package: z.string().regex(/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/, {
        message: 'An npm package name',
      }),
      /** An exact version: `1.4.2`. Ranges and tags (`latest`) are refused. */
      version: z
        .string()
        .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, 'An exact version, like 1.4.2'),
      args: z.array(z.string().max(500)).max(30).optional(),
    }),
    z.object({
      kind: z.literal('server'),
      url: z.url({ protocol: /^https?$/ }),
      transport: z.enum(['http', 'sse']).optional(),
      /** What the person calls this version of it: a date or a number. */
      version: z.string().min(1).max(60),
      /** The variable that holds its key, when it wants one. */
      tokenVariable: variable.optional(),
      /** How the key is sent. Absent: as a bearer token (`Authorization: Bearer …`). */
      keyAs: toolKeyAs.optional(),
    }),
  ]),
  risk: toolRisk,
  riskNote: z.string().max(300).optional(),
  needs: toolNeeds.partial().optional(),
  homepage: z.string().max(300).optional(),
  /** Allow it in the same step, exactly as described here. Absent: it is a candidate until it is allowed. */
  allow: z.boolean().optional(),
});
export type AddTool = z.infer<typeof addTool>;

/** An administrator's decision about a tool. Only what is sent changes. */
export const updateTool = z
  .object({
    /** `allowed` pins the description as it is now, with its hosts and secrets; allowing again takes an update. */
    status: toolStatus.optional(),
    /** `ask`: a person is asked even though the tool only reads. A tool that changes things always asks. */
    approval: toolApproval.optional(),
    /** A new description of a tool the organisation added (a new version, new access). It is not in use until allowed. */
    definition: addTool.omit({ id: true, allow: true }).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' });
export type UpdateTool = z.infer<typeof updateTool>;

export const renderTool = z.object({
  /** The backend the agent runs on (`a2a-claude`, `a2a-opencode`, ...). */
  backend: z.string().min(1),
  /**
   * The operating system of the machine the agent runs on, when it is known. On `windows` a tool started through a
   * command shim (`npx`, `npm`, `pnpm`, `yarn`) is written as `cmd /c npx ...`, which is how Windows starts one.
   */
  os: z.enum(['linux', 'macos', 'windows']).optional(),
});

/** What to put on an agent for a tool: the entry for that backend's `mcp` block, and what still has to be bound. */
export const renderedTool = z.object({
  /** The key of the entry in the agent's `mcp` block. */
  name: z.string(),
  backend: z.string(),
  /** The entry itself, in the shape that backend reads. */
  entry: z.record(z.string(), z.unknown()),
  approval: toolApproval,
  /** Variables the entry refers to: each needs a secret bound by name on the agent. */
  secrets: z.array(z.string()),
  /** Variables Krama fills in itself when it starts the agent. */
  filledByKrama: z.array(z.string()),
  /** What this backend cannot express, said plainly. */
  notes: z.array(z.string()),
  /** Which catalogue entry and version this was copied from. Never needed to run. */
  from: z.object({ tool: z.string(), version: z.string() }),
});
export type RenderedTool = z.infer<typeof renderedTool>;
