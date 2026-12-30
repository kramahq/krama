import { z } from 'zod';
import { permissionRequest } from './catalog.js';
import { iso } from './common.js';
import { gitHomePush, gitHomeRepositoryName, gitHomeWrite } from './git-home.js';

/**
 * The Studio: where a pack is made, understood, changed, tried and put into use (ADR-0022). Everything here is about an
 * ordinary pack directory in git (ADR-0015); the Studio has no format of its own. The same routes serve a person in the
 * web app and an agent that builds packs: every change is a `studioChange`, every problem a `studioIssue`.
 */

/** A pack's own name: what `name:` in the pack file holds. */
export const studioPackName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'Use lowercase letters, digits and hyphens');

/** An agent's id inside a pack. */
export const studioAgentId = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,62}$/,
    'Start with a letter; use lowercase letters, digits and hyphens',
  );

const jsonValue: z.ZodType<unknown> = z.unknown();
const editPath = z.array(z.union([z.string(), z.number().int().min(0)])).max(32);

// ---- who -----------------------------------------------------------------------------------------------------------

/** Who made a save or a version. `kind` says whether a person did it by hand or an agent did it for them. */
export const studioAuthor = z.object({
  name: z.string(),
  id: z.string().optional(),
  kind: z.enum(['person', 'agent']),
});
export type StudioAuthor = z.infer<typeof studioAuthor>;

// ---- changes -------------------------------------------------------------------------------------------------------

/** What a new or replacement agent is made from. */
export const studioAgentSource = z.discriminatedUnion('kind', [
  /** An agent that belongs to this pack only. */
  z.object({
    kind: z.literal('new'),
    role: z.string().max(80).optional(),
    description: z.string().max(500).optional(),
    /** A backend id (`a2a-claude`). Absent: the instance's first allowed backend. */
    backend: z.string().optional(),
    model: z.string().optional(),
    instructions: z.string().max(200_000).optional(),
  }),
  /** An agent from this instance's agent pool, by its definition id. It is written as its git source. */
  z.object({ kind: z.literal('pool'), definition: z.string() }),
  /**
   * An agent from the agent catalogue, by its id there. A reviewed agent is written into the pack whole, for the backend
   * named (absent: the instance's first allowed one); an installed one as its git source pinned to its commit. Only an
   * agent that is allowed here.
   */
  z.object({
    kind: z.literal('catalogue'),
    agent: z.string().min(1),
    backend: z.string().optional(),
    model: z.string().optional(),
  }),
  /** An agent directory in git: `repo@ref#dir`. */
  z.object({ kind: z.literal('git'), source: z.string().min(1) }),
  /** An agent someone else runs, reached over A2A. */
  z.object({
    kind: z.literal('external'),
    agentCardUrl: z.string().min(1),
    description: z.string().min(1).max(500),
    /** The secret that holds its token, by reference. Absent: no authentication. */
    tokenSecret: z.string().optional(),
    auth: z.enum(['bearer', 'api_key']).optional(),
    headerName: z.string().optional(),
  }),
]);
export type StudioAgentSource = z.infer<typeof studioAgentSource>;

/** A tool server (MCP) an agent is given: one it reaches at an address, or one it starts as a command. */
export const studioTool = z.union([
  z.object({
    url: z.string().min(1),
    type: z.enum(['http', 'sse']).optional(),
    /** Sent with every call, a key as `${VARIABLE}`: `{ Authorization: 'Bearer ${TAVILY_API_KEY}' }`. */
    headers: z.record(z.string().max(100), z.string().max(500)).optional(),
  }),
  z.object({
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    /** The variables it is started with, a key as `${VARIABLE}`: `{ TAVILY_API_KEY: '${TAVILY_API_KEY}' }`. */
    env: z.record(z.string(), z.string()).optional(),
  }),
]);

/** One thing a person is asked for when they start a run. */
export const studioInputField = z.object({
  type: z.enum(['text', 'number', 'yes_no', 'choice']),
  label: z.string().max(200).optional(),
  help: z.string().max(500).optional(),
  options: z.array(z.string()).max(50).optional(),
  required: z.boolean().optional(),
});
export type StudioInputField = z.infer<typeof studioInputField>;

/**
 * One change to a draft. The first group says what is meant (add an agent, let one call another, write instructions) and
 * the server works out where that goes in the pack; the second group names a place in the pack file or a file beside it,
 * for everything the first group has no word for. A hand-written pack keeps everything a change does not name.
 */
export const studioChange = z.discriminatedUnion('op', [
  // The pack itself.
  z.object({
    op: z.literal('describe'),
    description: z.string().min(1).max(2000).optional(),
    version: z.string().optional(),
    tags: z.array(z.string()).max(20).optional(),
  }),
  // The team.
  z.object({
    op: z.literal('addAgent'),
    id: studioAgentId,
    agent: studioAgentSource,
    /** Who may call it, each with when to. */
    calledBy: z
      .array(z.object({ agent: z.string(), hint: z.string().max(500).optional() }))
      .optional(),
  }),
  z.object({ op: z.literal('replaceAgent'), id: z.string(), agent: studioAgentSource }),
  /**
   * Gives an agent written in this pack a place of its own, so other packs can use it by reference: its config and the
   * files it reads are committed to a directory of the organisation's git home (`agents/<name>/<backend>/`), and this
   * pack's entry becomes a reference to that commit. Nothing is copied into another pack, now or later. It writes a
   * commit, so it cannot be previewed. Refused when the organisation has no git home, and when the home already holds a
   * different agent under that name.
   *
   * On an agent this pack takes from git somewhere else (a reviewed agent, pinned so nobody changes it under the pack),
   * it makes an editable copy: the directory at the commit the pack pins is committed to the git home, and the pack then
   * names that copy. Refused for an agent that is already in the git home: it is changed there.
   */
  z.object({
    op: z.literal('makeIndependent'),
    agent: z.string(),
    /** What it is called in the git home. Absent: its id in this pack. */
    name: studioAgentId.optional(),
    /** A repository of the git home, by name. Absent: the default one. */
    repository: gitHomeRepositoryName.optional(),
  }),
  /**
   * The reverse of `makeIndependent`: an agent this pack takes from git becomes part of this pack again. Its config, as
   * the commit the pack pins has it, is written into the pack's entry and the files it reads beside the pack
   * (`agents/<id>/`); the pack no longer names the commit. The directory in git is not touched, so other packs keep it.
   */
  z.object({ op: z.literal('bringIntoPack'), agent: z.string() }),
  /**
   * Moves the commit an agent taken from git is pinned to (`ref`), keeping its repository and directory and everything
   * the pack says about it. What an "update available" does.
   */
  z.object({
    op: z.literal('pinAgent'),
    agent: z.string(),
    ref: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/, 'That is not a commit or a ref'),
  }),
  z.object({ op: z.literal('removeAgent'), id: z.string() }),
  z.object({ op: z.literal('renameAgent'), id: z.string(), to: studioAgentId }),
  z.object({
    op: z.literal('describeAgent'),
    id: z.string(),
    role: z.string().max(80).optional(),
    description: z.string().max(500).optional(),
  }),
  z.object({ op: z.literal('setLead'), id: z.string() }),
  // Who calls whom.
  z.object({
    op: z.literal('connect'),
    caller: z.string(),
    agent: z.string(),
    hint: z.string().max(500).optional(),
  }),
  z.object({ op: z.literal('disconnect'), caller: z.string(), agent: z.string() }),
  z.object({
    op: z.literal('setHint'),
    caller: z.string(),
    agent: z.string(),
    hint: z.string().max(500),
  }),
  // How one agent works.
  z.object({
    op: z.literal('setInstructions'),
    agent: z.string(),
    text: z.string().max(200_000),
    /**
     * Which of its instructions: the text in its config (`inline`) or the file its config points at (`file`). Absent: the
     * one it has; an agent with both keeps what is said about it in its config.
     */
    where: z.enum(['inline', 'file']).optional(),
  }),
  z.object({
    op: z.literal('setBackend'),
    agent: z.string(),
    backend: z.string(),
    model: z.string().optional(),
  }),
  z.object({ op: z.literal('setModel'), agent: z.string(), model: z.string() }),
  z.object({
    op: z.literal('setTool'),
    agent: z.string(),
    name: z.string().regex(/^[A-Za-z0-9_-]+$/),
    server: studioTool,
    /**
     * Whether the agent asks a person before each use (`ask`, the default) or may use it without asking. Written the way
     * the agent's backend reads it. Only Claude can ask about one tool: see `tool_refused` and `tool_unasked`.
     */
    approval: z.enum(['ask', 'unattended']).optional(),
  }),
  /**
   * Gives the agent a tool from the catalogue by its id. The server writes the entry for the backend the agent runs on,
   * from the tool's one description, so nobody writes a block. Only an allowed tool.
   */
  z.object({
    op: z.literal('useTool'),
    agent: z.string(),
    tool: z.string(),
    /** The name of the entry on the agent. Absent: the tool's id. */
    name: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
  }),
  z.object({ op: z.literal('removeTool'), agent: z.string(), name: z.string() }),
  z.object({
    op: z.literal('addSkill'),
    agent: z.string(),
    name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    description: z.string().min(1).max(1000),
    body: z.string().max(200_000),
  }),
  /**
   * Gives the agent a skill that is a folder already: its `SKILL.md` and the files beside it, with paths inside that
   * folder. They are written into the pack.
   */
  z.object({
    op: z.literal('addSkillFolder'),
    agent: z.string(),
    name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    files: z
      .array(
        z.object({
          path: z.string().min(1).max(400),
          content: z.string().max(2_000_000),
          encoding: z.enum(['utf8', 'base64']).optional(),
        }),
      )
      .min(1)
      .max(200),
  }),
  /**
   * Copies a skill of a repository into the pack, as it is at one commit, and gives it to the agent. It is a copy: what
   * changes in the repository later does not reach the pack. `POST /studio/skills/find` says what a repository has.
   */
  z.object({
    op: z.literal('copySkill'),
    agent: z.string(),
    from: z.object({
      git: z.string().min(1).max(500),
      /** A commit, tag or branch. */
      ref: z.string().min(1).max(200),
      /** The skill's folder in the repository. Empty: the repository itself. */
      path: z.string().max(400),
    }),
    /** What it is called here. Absent: the name of its folder. */
    name: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]*$/)
      .optional(),
  }),
  /** Changes what a skill of the pack says. Its name, its other files and whatever else its `SKILL.md` sets stay. */
  z.object({
    op: z.literal('setSkill'),
    agent: z.string(),
    path: z.string(),
    description: z.string().min(1).max(1000),
    body: z.string().max(200_000),
  }),
  z.object({ op: z.literal('removeSkill'), agent: z.string(), path: z.string() }),
  z.object({
    op: z.literal('setSecret'),
    agent: z.string(),
    /** The environment variable the agent reads. */
    variable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
    /** The name of the secret on this instance. Never its value. */
    secret: z.string().min(1),
  }),
  z.object({ op: z.literal('removeSecret'), agent: z.string(), variable: z.string() }),
  // How the work goes.
  z.object({ op: z.literal('setSteps'), steps: z.array(z.string().min(1).max(4000)).max(60) }),
  z.object({
    op: z.literal('addStop'),
    /** When the lead stops: "After the outline". */
    when: z.string().min(1).max(300),
    /** What the person is shown and asked. */
    ask: z.string().min(1).max(1000),
  }),
  z.object({ op: z.literal('setStop'), index: z.number().int().min(0), text: z.string().min(1) }),
  z.object({ op: z.literal('removeStop'), index: z.number().int().min(0) }),
  // What a person is asked for at the start.
  z.object({
    op: z.literal('setInput'),
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
    field: studioInputField,
  }),
  z.object({ op: z.literal('removeInput'), name: z.string() }),
  // A place in the pack file, for anything else.
  z.object({ op: z.literal('set'), path: editPath, value: jsonValue }),
  z.object({ op: z.literal('remove'), path: editPath }),
  z.object({
    op: z.literal('insert'),
    path: editPath,
    index: z.number().int().min(0).optional(),
    value: jsonValue,
  }),
  z.object({
    op: z.literal('move'),
    path: editPath,
    from: z.number().int().min(0),
    to: z.number().int().min(0),
  }),
  z.object({ op: z.literal('renameKey'), path: editPath, from: z.string(), to: z.string() }),
  // The pack file as a whole, for a person who writes it themselves.
  z.object({ op: z.literal('writePack'), text: z.string().max(1_000_000) }),
  // A file beside the pack file.
  z.object({
    op: z.literal('writeFile'),
    path: z.string().min(1).max(400),
    content: z.string().max(2_000_000),
    encoding: z.enum(['utf8', 'base64']).optional(),
  }),
  z.object({ op: z.literal('deleteFile'), path: z.string().min(1).max(400) }),
]);
export type StudioChange = z.infer<typeof studioChange>;

export const studioChangeRequest = z.object({
  changes: z.array(studioChange).min(1).max(100),
  /** What these changes are, in the author's words. Absent: a sentence is made from the changes. */
  note: z.string().max(500).optional(),
  /** Work out and return the result (the document, what changed, what is wrong) without saving anything. */
  preview: z.boolean().optional(),
  /** Refuse when the draft is no longer at this save (someone else changed it). Absent: apply to whatever is there. */
  expectedHead: z.string().optional(),
  /** Says an agent made this change on the person's behalf, and which. Recorded with the save. */
  agent: z.string().max(80).optional(),
});
export type StudioChangeRequest = z.infer<typeof studioChangeRequest>;

// ---- what is wrong -------------------------------------------------------------------------------------------------

/**
 * One thing wrong with a pack, or worth knowing. `message` is for a person; `code`, `path` and `target` are for a program
 * (and an agent) to act on without reading the message.
 */
export const studioIssue = z.object({
  severity: z.enum(['error', 'warning']),
  /** A stable name for the kind of problem (`unbound_variable`, `graph`, `file_missing`). */
  code: z.string(),
  /** Where in the pack file: `agents.writer.config.claude.model`. */
  path: z.string(),
  message: z.string(),
  /** The thing a person would open to fix it. */
  target: z
    .object({
      agent: z.string().optional(),
      part: z.enum([
        'pack',
        'team',
        'calls',
        'instructions',
        'runs_on',
        'tools',
        'skills',
        'secrets',
        'source',
        'inputs',
        'file',
      ]),
      /** The variable that has no secret (`unbound_variable`): what `setSecret` has to name. */
      variable: z.string().optional(),
    })
    .optional(),
  /** What to do about it, when there is one obvious thing. */
  fix: z.string().optional(),
});
export type StudioIssue = z.infer<typeof studioIssue>;

// ---- understanding a pack ------------------------------------------------------------------------------------------

export const studioOutlineAgent = z.object({
  id: z.string(),
  role: z.string(),
  description: z.string(),
  /** `own`: written in this pack. `git`: taken from a repository. `external`: run by someone else. */
  kind: z.enum(['own', 'git', 'external']),
  lead: z.boolean(),
  /** What it runs on. Absent for an external agent and one whose source was not read. */
  backend: z.object({ id: z.string(), label: z.string() }).optional(),
  model: z.string().optional(),
  /** Its instructions, and the key of its config that holds them (`claude.systemPromptAppend`). */
  instructions: z.object({ key: z.string(), text: z.string() }).optional(),
  /**
   * A file of instructions it also reads, by path in the pack, and what the file says when it could be read. Written in
   * the config itself (`workspace.instructions.text`) there is a text and no path.
   */
  playbook: z.string().optional(),
  playbookText: z.string().optional(),
  tools: z.array(
    z.object({ name: z.string(), runs: z.enum(['remote', 'local']), target: z.string() }),
  ),
  skills: z.array(
    z.object({
      path: z.string(),
      name: z.string(),
      /** What its `SKILL.md` says of when to use it, when it could be read. */
      description: z.string().optional(),
      /** It brings scripts, which the agent can run. */
      scripts: z.boolean().optional(),
      /** Its files are in this pack, so it can be changed here. */
      editable: z.boolean().optional(),
    }),
  ),
  /** Environment variable to the secret it is given, by name. */
  secrets: z.array(z.object({ variable: z.string(), secret: z.string() })),
  /** `repo@ref#dir` for an agent from git. */
  source: z.string().optional(),
  /**
   * For an agent from git that is kept in this organisation's git home: its id in the agent catalogue (where it is
   * changed), the repository, the newest commit of it, and whether this pack pins an older one (an update is available).
   */
  home: z
    .object({
      agent: z.string(),
      repository: z.string(),
      newest: z.string(),
      behind: z.boolean(),
    })
    .optional(),
  external: z
    .object({ name: z.string(), agentCardUrl: z.string(), auth: z.string().optional() })
    .optional(),
  /** Who it may call, and when. */
  calls: z.array(z.object({ agent: z.string(), hint: z.string().optional() })),
  calledBy: z.array(z.string()),
  /** Steps from the lead: `0` is the lead. `-1`: nobody calls it, so it never starts. */
  depth: z.number().int(),
});
export type StudioOutlineAgent = z.infer<typeof studioOutlineAgent>;

/** A place where the lead stops and asks a person, read from its instructions. */
export const studioStop = z.object({
  index: z.number().int(),
  text: z.string(),
  /** The heading it sits under in the instructions, when there is one. */
  section: z.string().optional(),
  /** A line of its own, so it can be changed or removed alone; otherwise it is part of a step. */
  standalone: z.boolean(),
  /** How it was recognised: it names the tool that asks (`request_decision`), or only its wording suggests it. */
  certain: z.boolean(),
});
export type StudioStop = z.infer<typeof studioStop>;

export const studioStep = z.object({
  index: z.number().int(),
  text: z.string(),
  /** Agents of the team the step names. */
  agents: z.array(z.string()),
  asks: z.boolean(),
});
export type StudioStep = z.infer<typeof studioStep>;

/** A pack as a person understands it: the team, who calls whom, how the work goes and where a person is asked. */
export const studioOutline = z.object({
  lead: z.string().optional(),
  agents: z.array(studioOutlineAgent),
  /** Agent ids by distance from the lead, for drawing the team; the last group is agents nobody calls. */
  levels: z.array(z.array(z.string())),
  steps: z.array(studioStep),
  stops: z.array(studioStop),
  inputs: z.array(studioInputField.extend({ name: z.string(), known: z.boolean() })),
});
export type StudioOutline = z.infer<typeof studioOutline>;

export const studioFile = z.object({ path: z.string(), size: z.number() });

/** Which state of a pack a document shows. */
export const studioAt = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('draft'), head: z.string(), savedAt: iso.optional() }),
  z.object({ kind: z.literal('version'), version: z.number().int(), sha: z.string() }),
  z.object({ kind: z.literal('installed'), sha: z.string() }),
]);

/** One state of a pack, whole: the exact file that would run, what it means, and what is wrong with it. */
export const studioDocument = z.object({
  name: z.string(),
  at: studioAt,
  /** Whether changes can be sent for it. */
  editable: z.boolean(),
  /** `krama-pack.yaml`, exactly as it is on disk. */
  text: z.string(),
  /** The same as data, when it can be read. */
  manifest: z.record(z.string(), z.unknown()).optional(),
  outline: studioOutline,
  issues: z.array(studioIssue),
  /** The other files of the pack (instructions, skills). */
  files: z.array(studioFile),
});
export type StudioDocument = z.infer<typeof studioDocument>;

// ---- what changed --------------------------------------------------------------------------------------------------

export const studioDiffEntry = z.object({
  kind: z.enum([
    'pack',
    'agent_added',
    'agent_removed',
    'agent_changed',
    'instructions',
    'runs_on',
    'calls',
    'tools',
    'skills',
    'secrets',
    'process',
    'inputs',
    'file',
    'other',
  ]),
  agent: z.string().optional(),
  /** One sentence a person reads: "Writer can now call fact-checker". */
  text: z.string(),
  path: z.string().optional(),
  before: z.string().optional(),
  after: z.string().optional(),
});
export type StudioDiffEntry = z.infer<typeof studioDiffEntry>;

export const studioDiff = z.object({
  from: z.string(),
  to: z.string(),
  /** Nothing differs. */
  same: z.boolean(),
  entries: z.array(studioDiffEntry),
  files: z.array(
    z.object({
      path: z.string(),
      status: z.enum(['added', 'modified', 'deleted', 'renamed', 'other']),
    }),
  ),
  /** What the newer state asks to be allowed that the older one did not. */
  newPermissions: z.array(permissionRequest),
  /** The same change as a unified diff of the files, for a person who reads those. */
  patch: z.string(),
  patchTruncated: z.boolean(),
});
export type StudioDiff = z.infer<typeof studioDiff>;

export const studioChangeResult = z.object({
  document: studioDocument,
  /** Absent for a preview, and when the changes changed nothing. */
  saved: z.object({ id: z.string(), at: iso, message: z.string() }).optional(),
  /** What these changes did to the draft. */
  diff: studioDiff,
  /** `false` when a change could not be made on its lines alone and the pack file was written out again. */
  exact: z.boolean(),
  /**
   * What these changes committed to the git home (an agent made independent), each with whether it reached the remote.
   * A push that failed is said here and loses nothing: it is tried again on the git home.
   */
  home: z.array(gitHomeWrite).optional(),
});
export type StudioChangeResult = z.infer<typeof studioChangeResult>;

// ---- a pack someone is making --------------------------------------------------------------------------------------

export const studioVersion = z.object({
  /** Counts up from 1 in this pack. */
  number: z.number().int(),
  /** The pack's own `version:` at that point. */
  packVersion: z.string().optional(),
  note: z.string(),
  by: studioAuthor,
  at: iso,
  sha: z.string(),
  /** The newest published version. */
  latest: z.boolean(),
  /** The one runs on this instance start with. */
  inUse: z.boolean(),
  /** The version whose content this one put back, for a version made by going back. */
  restores: z.number().int().optional(),
});
export type StudioVersion = z.infer<typeof studioVersion>;

export const studioSave = z.object({
  id: z.string(),
  message: z.string(),
  by: studioAuthor,
  at: iso,
});
export type StudioSave = z.infer<typeof studioSave>;

export const studioPack = z.object({
  name: z.string(),
  /** The id it has, or will have, in the catalogue: `pack_<name>`. */
  packId: z.string(),
  description: z.string(),
  agents: z.number().int(),
  /**
   * `new`: never published. `published`: published, nothing unpublished. `changed`: published, with unpublished work.
   */
  state: z.enum(['new', 'published', 'changed']),
  /** Work in progress, when there is any. */
  draft: z
    .object({
      head: z.string(),
      savedAt: iso,
      savedBy: studioAuthor,
      /** Saves since the last published version. */
      saves: z.number().int(),
      /** What is wrong with it, counted. Absent in a list, which does not load each pack to find out. */
      errors: z.number().int().optional(),
      warnings: z.number().int().optional(),
    })
    .optional(),
  latest: studioVersion.optional(),
  inUse: studioVersion.optional(),
  /**
   * A published version that is not in use yet because it asks for something nobody with the right to allow it has
   * allowed.
   */
  waiting: z
    .object({ version: z.number().int(), permissions: z.array(permissionRequest) })
    .optional(),
  /** Where it is pushed to, when it is. Credentials are never part of the address shown. */
  remote: z.object({ url: z.string() }).optional(),
  /** The installed pack it was copied from. */
  copiedFrom: z.string().optional(),
  /**
   * Where it is kept in the organisation's git home, when it is: the repository, its directory there, and whether what
   * that repository holds has reached its remote.
   */
  home: z
    .object({ repository: gitHomeRepositoryName, dir: z.string(), push: gitHomePush })
    .optional(),
  updatedAt: iso,
});
export type StudioPack = z.infer<typeof studioPack>;

export const createStudioPack = z.object({
  name: studioPackName,
  description: z.string().min(1).max(2000),
  /** What to start from. Absent: a lead and nothing else. */
  from: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('blank') }),
      /** A pack in the catalogue (installed, shipped, or published from the Studio). */
      z.object({ kind: z.literal('pack'), packId: z.string() }),
      /** Another pack of the Studio, at its draft or at a published version. */
      z.object({
        kind: z.literal('studio'),
        name: z.string(),
        version: z.number().int().optional(),
      }),
    ])
    .optional(),
  /**
   * The repository of the git home to keep it in, by name. Absent: the default one, when the organisation has a git
   * home. `null`: it is not kept in the git home.
   */
  repository: gitHomeRepositoryName.nullable().optional(),
});
export type CreateStudioPack = z.infer<typeof createStudioPack>;

export const studioHistory = z.object({
  versions: z.array(studioVersion),
  /** Saves of the work in progress, newest first. */
  saves: z.array(studioSave),
});
export type StudioHistory = z.infer<typeof studioHistory>;

const consent = z.object({ granted: z.array(z.string()) });

export const publishStudioPack = z.object({
  /** What changed, in the publisher's words. */
  note: z.string().min(1).max(2000),
  /** The pack's new `version:`, or how to raise it. Absent: it stays as it is; the Studio counts versions itself. */
  version: z.union([z.enum(['patch', 'minor', 'major']), z.string()]).optional(),
  /** Put it into use on this instance too (the default). `false` publishes the version and leaves what runs as it is. */
  use: z.boolean().optional(),
  /** The new permissions the publisher allows, by id. Only a person who may allow permissions can send any. */
  consent: consent.optional(),
});
export type PublishStudioPack = z.infer<typeof publishStudioPack>;

export const studioPublishResult = z.object({
  pack: studioPack,
  version: studioVersion,
  /** Whether runs on this instance now start with it. */
  inUse: z.boolean(),
  /** Why not, when it is not: what still has to be allowed, and whether the caller may allow it. */
  needs: z.object({ permissions: z.array(permissionRequest), mayAllow: z.boolean() }).optional(),
  /** The commit that keeps this version in the git home, and whether it reached the remote. */
  home: gitHomeWrite.optional(),
  /** Why the version could not be kept in the git home, when it could not. The version is published all the same. */
  homeProblem: z.string().optional(),
});
export type StudioPublishResult = z.infer<typeof studioPublishResult>;

export const useStudioVersion = z.object({
  version: z.number().int(),
  consent: consent.optional(),
});
export const rollbackStudioPack = z.object({
  /** The version to go back to. */
  to: z.number().int(),
  note: z.string().max(2000).optional(),
});

/** What publishing the draft would do, read before doing it. */
export const studioPublishPreview = z.object({
  diff: studioDiff,
  issues: z.array(studioIssue),
  /** There is something to publish and nothing stops it. */
  ready: z.boolean(),
  blockedBy: z.string().optional(),
  currentVersion: z.string().optional(),
  nextVersion: z.string(),
  /** New permissions someone has to allow before it is in use, and whether the caller may. */
  permissions: z.array(permissionRequest),
  mayAllow: z.boolean(),
  mayPublish: z.boolean(),
});
export type StudioPublishPreview = z.infer<typeof studioPublishPreview>;

// ---- will it work here ---------------------------------------------------------------------------------------------

export const studioCheckItem = z.object({
  /** What was looked at: a backend, a model, a credential, a secret, or an agent starting. */
  kind: z.enum(['pack', 'backend', 'model', 'credential', 'secret', 'tool', 'start']),
  agent: z.string().optional(),
  subject: z.string(),
  status: z.enum(['ok', 'missing', 'failed', 'skipped']),
  message: z.string(),
  fix: z.string().optional(),
});
export type StudioCheckItem = z.infer<typeof studioCheckItem>;

export const studioCheckRequest = z.object({
  /** Also start each agent the lead can reach and wait for it to answer. Slower; it starts real processes. */
  start: z.boolean().optional(),
  /** What to check: the draft (default) or a published version. */
  version: z.number().int().optional(),
});

export const studioCheckResult = z.object({
  /** Nothing is missing and nothing failed. */
  ready: z.boolean(),
  started: z.boolean(),
  items: z.array(studioCheckItem),
});
export type StudioCheckResult = z.infer<typeof studioCheckResult>;

export const tryStudioPack = z.object({
  /** The task to try it on. */
  text: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
  attachments: z.array(z.string()).optional(),
  budget: z.object({ max: z.number() }).optional(),
  mode: z.enum(['autopilot', 'review']).optional(),
  /** What to try: the draft (default) or a published version. */
  version: z.number().int().optional(),
  consent: consent.optional(),
});
export type TryStudioPack = z.infer<typeof tryStudioPack>;

export const studioTrial = z.object({
  runId: z.string(),
  title: z.string().optional(),
  status: z.string(),
  startedAt: iso,
  /** The save or version that was tried. */
  of: z.string(),
  current: z.boolean(),
});
export type StudioTrial = z.infer<typeof studioTrial>;

export const studioPushResult = z.object({
  remote: z.string(),
  pushed: z.array(z.string()),
  upToDate: z.array(z.string()),
  rejected: z.array(z.object({ ref: z.string(), reason: z.string() })),
});

/** A repository to look for skills in. */
export const findStudioSkills = z.object({
  /** Its address (`https://`, `ssh://`, `git@host:owner/repo`), or `owner/repo` for one on GitHub. */
  git: z.string().min(1).max(500),
  /** A tag, branch or commit. Absent: the default branch. */
  ref: z.string().max(200).optional(),
  /** Look in this folder only. */
  path: z.string().max(400).optional(),
});
export type FindStudioSkills = z.infer<typeof findStudioSkills>;

/** The skills of a repository at one commit, to choose from. */
export const foundStudioSkills = z.object({
  git: z.string(),
  /** The commit that was read. A copy is made from this one, whatever the branch names by then. */
  commit: z.string(),
  skills: z.array(
    z.object({
      /** Its folder in the repository. */
      path: z.string(),
      name: z.string(),
      description: z.string(),
      files: z.number().int(),
      scripts: z.boolean(),
      /** Why it cannot be copied, when it cannot. */
      problem: z.string().optional(),
    }),
  ),
  /** There are more than were listed: name a folder to see them. */
  more: z.boolean(),
});
export type FoundStudioSkills = z.infer<typeof foundStudioSkills>;

/** What a person, or an agent, can choose from while building here. */
export const studioOptions = z.object({
  backends: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      models: z.array(z.string()),
      canLead: z.boolean(),
      allowed: z.boolean(),
    }),
  ),
  /** Agents in this instance's pool, to add to a team. */
  pool: z.array(
    z.object({ id: z.string(), name: z.string(), description: z.string(), source: z.string() }),
  ),
  /** Secrets on this instance, by name only. */
  secrets: z.array(z.string()),
  /** Packs that can be opened and copied. */
  packs: z.array(
    z.object({
      packId: z.string(),
      name: z.string(),
      description: z.string(),
      /** It is one of the Studio's own, so it is opened there. */
      studio: z.boolean(),
    }),
  ),
  /** What the caller may do here. */
  may: z.object({
    edit: z.boolean(),
    publish: z.boolean(),
    allow: z.boolean(),
  }),
});
export type StudioOptions = z.infer<typeof studioOptions>;
