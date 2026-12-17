import type { DelegationMode } from '@kramahq/contract';
import { ATTACHMENT_TOOL_NAMES } from './attachments.js';

/**
 * The one guide every agent Krama starts receives: how to work with Krama and which of Krama's tools it has. It is the only
 * place that knows Krama's tools and conventions. It is built from sections so a new capability is one more entry in
 * `GUIDE_SECTIONS`, and the result is plain Markdown so it can later be written out as a skill file instead of prompt text.
 */

/** Bump when the guide changes in a way an agent should notice. It appears in the header. */
export const GUIDE_VERSION = '2';

/** What the guide needs to know about one agent. Nothing run-specific (no ids, no times) so the text stays cacheable. */
export interface GuideContext {
  role: 'orchestrator' | 'worker';
  delegation: DelegationMode;
  /** Names of the Krama tools this agent really has. */
  tools: readonly string[];
  /** Agents this agent may call, with the pack's hints. `role` is how the agent is described to the caller (may be empty). */
  callees: readonly { id: string; role: string; hint?: string }[];
  canSleep: boolean;
  canSchedule: boolean;
  mode?: 'autopilot' | 'review';
  sharedWorkspace: boolean;
  /** This agent's permission prompts go to its caller or a person. */
  asksPeople: boolean;
  /** The run has files a person attached. */
  attachments?: boolean;
}

export interface GuideSection {
  id: string;
  title: string;
  /** Text, or a function of the context when the wording depends on role or delegation mode. */
  body: string | ((ctx: GuideContext) => string);
  when(ctx: GuideContext): boolean;
}

const isOrchestrator = (c: GuideContext) => c.role === 'orchestrator';

const sentence = (s: string) => {
  const t = s.trim().replace(/\s+/g, ' ');
  return /[.!?]$/.test(t) ? t : `${t}.`;
};

/** The start of a tool's own description (first sentence, up to a bracket or colon), so the list cannot drift from the real tools. */
const gist = (text: string): string => {
  const t = text.trim().replace(/\s+/g, ' ');
  const sentence = /^.*?[.!?](?=\s|$)/.exec(t)?.[0] ?? t;
  return sentence.replace(/[.:]$/, '').split(/ \(|: |, for /)[0]!;
};

/**
 * Krama's tools as the guide knows them. The tool module hands them over when it loads (`registerGuideTools`), so this
 * module imports nothing of the tools and the two cannot form an import cycle.
 */
let TOOLS: readonly { name: string; description: string }[] = [];
let KRAMA_MODE_ONLY_TOOLS: ReadonlySet<string> = new Set();

/** Called once by the tool module with every tool it serves and the names that exist only in Krama-routed delegation. */
export function registerGuideTools(
  tools: readonly { name: string; description: string }[],
  kramaModeOnly: ReadonlySet<string>,
): void {
  TOOLS = tools.map((t) => ({ name: t.name, description: t.description }));
  KRAMA_MODE_ONLY_TOOLS = kramaModeOnly;
}

/** The tools of this agent, in the tool module's order. An agent with tools and an empty list is a loading mistake, said aloud. */
function listed(c: { tools: readonly string[] }): readonly { name: string; description: string }[] {
  if (c.tools.length > 0 && TOOLS.length === 0)
    throw new Error('The Krama guide was asked for tools before the tool module was loaded');
  return TOOLS.filter((t) => c.tools.includes(t.name));
}

/** The Krama tools an agent is given when it gets Krama's MCP server, by delegation mode. */
export const kramaToolNames = (
  delegation: DelegationMode,
  o: { attachments?: boolean } = {},
): string[] =>
  TOOLS.map((t) => t.name).filter(
    (n) =>
      !(delegation === 'native' && KRAMA_MODE_ONLY_TOOLS.has(n)) &&
      // The file tools are only worth the words in a run that has files.
      (o.attachments || !ATTACHMENT_TOOL_NAMES.includes(n)),
  );

const RUNNING_STEPS: Record<DelegationMode, string> = {
  krama: `1. Call \`get_run\` first, and again after any interruption. Trust it over your memory.
2. Work one phase at a time: call \`delegate_to_agent\` for the right role with a self-contained task (goal, context, what a good result looks like).
3. Read the result (deliverable, partial, failure or question). Answer an agent's question from artifacts (\`get_artifact\`) or by delegating to a role that would know, then re-delegate with the answer.`,
  native: `1. Call \`get_run\` first, and again after any interruption. Trust it over your memory.
2. Work one phase at a time: call the specialist agent for the right role through its tools with a self-contained task (goal, context, what a good result looks like). A long job may return a task handle: call the task result tool with it, which already waits; if the task is still running, call it again straight away; do not call the task status tool in a loop, add calls in between, or start the same job again.
3. Read the result (deliverable, partial, failure or question). Answer an agent's question from artifacts (\`get_artifact\`) or by asking a role that would know, then call the agent again with the answer.`,
};

const RUNNING_COMMON = `4. Call \`record_phase_outcome\` with the true status (\`success\`, \`partial\`, \`failure\`, \`blocked\`) and \`gating\`: \`continue\`, \`loop_back\` to \`loopTarget\` with specific \`feedback\` (loops are capped, then a person decides), \`skip_downstream\`, or \`halt\` with a \`reason\`. Record findings when you loop back or halt. Nothing advances without it.
5. Repeat until \`get_run\` shows the run completed, failed or stopped, or you wait for a person. Before handing work over or waiting, \`tell_person\` in a sentence. Before finishing, check the result against what was approved.

Without a plan the run has one phase, \`run\`; for staged work call \`set_plan\` once, early, and keep it short. Save outputs with \`store_artifact\` (files by \`path\`). In \`get_budget\`, \`spent\` null means unreported, not zero; near the cap, do essential phases first.`;

const MODE_NOTE: Record<'autopilot' | 'review', string> = {
  review: ' A person validates at gates and gives a final approval.',
  autopilot: ' Review gates are auto-approved; approval gates still need a person.',
};

const INTERRUPTED: Record<DelegationMode, string> = {
  krama:
    'Do not repeat completed work: if you delegate the exact same task again, the platform returns the earlier result and does not contact the agent.',
  native:
    'Do not repeat completed work: the platform does not de-duplicate calls to agents in this mode, so check `get_run` and the stored artifacts before sending an agent work it may already have done.',
};

/** The guide's sections, in the order they are written. To teach agents something new, add one here. */
export const GUIDE_SECTIONS: readonly GuideSection[] = [
  {
    id: 'what-krama-is',
    title: 'What Krama is to you',
    body: 'You are one agent in a team Krama runs for a person; your work is one run, and the person sees what you do. Krama, not you, enforces budgets, approvals and which agents may be called. If it refuses something, adapt; do not repeat the call.',
    when: () => true,
  },
  {
    id: 'workspace',
    title: 'Workspace',
    body: 'Files are shared with your teammates in this run. Write results to files and give their paths instead of pasting them. Do not touch `.a2a` or other agents’ private folders. Leave nothing secret in files.',
    when: (c) => c.sharedWorkspace,
  },
  {
    id: 'attachments',
    title: 'Attached files',
    body: 'The person attached files. Copies on disk are under `inputs/` (listed in `inputs/manifest.json`): read-only, so never edit or delete them, and write your outputs elsewhere. If a file is not on disk, read it with `attachment_read` (`attachments_list` names them); `attachment_url` is only for large or binary files.',
    when: (c) => c.attachments === true,
  },
  {
    id: 'handing-back',
    title: 'Handing work back',
    body: 'Answer with a short result, the paths you wrote, and what you could not do and why. Never claim a check you did not run.',
    when: (c) => !isOrchestrator(c),
  },
  {
    id: 'person-worker',
    title: 'When you need a person or permission',
    body: (c) =>
      `If you need information, a decision or permission, ask plainly and stop. Your caller or a person answers; never assume an approval you were not given.${
        c.asksPeople
          ? ' Your own permission prompts go to your caller or a person, so say what you want to do and why.'
          : ''
      }`,
    when: (c) => !isOrchestrator(c),
  },
  {
    id: 'person-orchestrator',
    title: 'When you need a person or permission',
    body: (c) =>
      `- A teammate’s permission prompt: you may answer it yourself when the action is clearly within the task you gave it. Anything outside that task, destructive or irreversible, or that you are unsure about goes to the person with \`request_decision\`; you may also pass the same request on.
- If only a person can answer, call \`request_decision\`; every option must name its effect. The run waits for the answer.
- Never invent an approval.${c.asksPeople ? ' Your own permission prompts go to a person.' : ''}`,
    when: isOrchestrator,
  },
  {
    id: 'running-krama',
    title: 'Running the work',
    body: (c) => `${RUNNING_STEPS.krama}\n${RUNNING_COMMON}${c.mode ? MODE_NOTE[c.mode] : ''}`,
    when: (c) => isOrchestrator(c) && c.delegation === 'krama',
  },
  {
    id: 'running-native',
    title: 'Running the work',
    body: (c) => `${RUNNING_STEPS.native}\n${RUNNING_COMMON}${c.mode ? MODE_NOTE[c.mode] : ''}`,
    when: (c) => isOrchestrator(c) && c.delegation === 'native',
  },
  {
    id: 'waiting',
    title: 'Waiting and repeating',
    body: (c) =>
      [
        'Never pass time by looping on `get_run`, `get_budget` or any status tool, or by polling in a delegated task: it only costs money.',
        c.canSleep
          ? '- `sleep_until` for work waiting on something outside the team (a deployment, a review by someone else, a publish time): give `until` or `after` and a `note` saying what to do on waking. End your turn straight away.'
          : '',
        c.canSchedule
          ? '- `schedule_create` for work that should happen again and again, independent of this run (a daily report): it starts new runs, and a person usually confirms it first. Manage them with `schedule_list` and `schedule_cancel`.'
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    when: (c) => c.canSleep || c.canSchedule,
  },
  {
    id: 'interruption',
    title: 'After an interruption',
    body: (c) =>
      `If you are told the run was interrupted or resumed, call \`get_run\` and continue from there. ${INTERRUPTED[c.delegation]}${
        c.canSleep ? ' If you were asleep, do what your note says.' : ''
      }`,
    when: isOrchestrator,
  },
  {
    id: 'tools',
    title: 'Tools',
    body: (c) =>
      listed(c)
        .map((t) => `- \`${t.name}\`: ${gist(t.description)}`)
        .join('\n'),
    when: (c) => listed(c).length > 0,
  },
  {
    id: 'callees',
    title: 'Agents you can call',
    body: (c) =>
      c.callees
        .map((a) => {
          const parts = [
            a.role.trim() ? sentence(a.role) : '',
            a.hint?.trim() ? `When to use: ${sentence(a.hint)}` : '',
          ]
            .filter(Boolean)
            .join(' ');
          return parts ? `- ${a.id}: ${parts}` : `- ${a.id}`;
        })
        .join('\n'),
    when: (c) => c.callees.length > 0,
  },
];

const bodyOf = (s: GuideSection, ctx: GuideContext) =>
  (typeof s.body === 'function' ? s.body(ctx) : s.body).trim();

/** The header line of every guide; a prompt carries it once. */
export const GUIDE_HEADER = `# Krama guide v${GUIDE_VERSION}`;

/** The guide for one agent, as compact Markdown. Same context, same text. */
export function kramaGuide(ctx: GuideContext): string {
  const parts = GUIDE_SECTIONS.filter((s) => s.when(ctx)).map(
    (s) => `## ${s.title}\n${bodyOf(s, ctx)}`,
  );
  return [GUIDE_HEADER, ...parts].join('\n\n');
}

/** The same guide in the shape of a skill file (front-matter fields and a body). Nothing writes it to disk yet. */
export function guideAsSkill(ctx: GuideContext): {
  name: 'krama';
  description: string;
  body: string;
} {
  return {
    name: 'krama',
    description:
      'How to work with Krama: the shared workspace, handing work back, asking for a person or permission, and the Krama tools you have.',
    body: kramaGuide(ctx),
  };
}

/** The context of an orchestrator that has all of Krama's tools for its delegation mode. */
export const orchestratorContext = (
  delegation: DelegationMode,
  mode?: 'autopilot' | 'review',
  attachments = false,
): GuideContext => {
  const tools = kramaToolNames(delegation, { attachments });
  return {
    role: 'orchestrator',
    delegation,
    tools,
    callees: [],
    canSleep: tools.includes('sleep_until'),
    canSchedule: tools.includes('schedule_create'),
    ...(mode ? { mode } : {}),
    sharedWorkspace: true,
    asksPeople: true,
    ...(attachments ? { attachments } : {}),
  };
};
