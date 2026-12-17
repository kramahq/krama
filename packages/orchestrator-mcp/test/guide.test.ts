import { describe, expect, it } from 'vitest';
import {
  GUIDE_HEADER,
  GUIDE_SECTIONS,
  GUIDE_VERSION,
  TOOLS,
  corePrompt,
  guideAsSkill,
  kramaGuide,
  kramaToolNames,
  orchestratorContext,
  type GuideContext,
} from '../src/index.js';

const worker = (over: Partial<GuideContext> = {}): GuideContext => ({
  role: 'worker',
  delegation: 'krama',
  tools: [],
  callees: [],
  canSleep: false,
  canSchedule: false,
  sharedWorkspace: true,
  asksPeople: true,
  ...over,
});
const orch = (delegation: 'krama' | 'native', over: Partial<GuideContext> = {}) => ({
  ...orchestratorContext(delegation),
  ...over,
});
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const toolLines = (g: string) => [...g.matchAll(/^- `([a-z_]+)`: /gm)].map((m) => m[1]);
const toolsSection = (g: string) => g.split('## Tools\n')[1]?.split('\n\n')[0] ?? '';

describe('the Krama guide', () => {
  it('starts with a header naming Krama and the version, once', () => {
    for (const ctx of [worker(), orch('krama'), orch('native')]) {
      const g = kramaGuide(ctx);
      expect(g.startsWith(`# Krama guide v${GUIDE_VERSION}\n`)).toBe(true);
      expect(g.split(GUIDE_HEADER)).toHaveLength(2);
    }
    expect(GUIDE_VERSION).toBe('2');
  });

  it('tells every agent what Krama is and who enforces the limits', () => {
    for (const ctx of [worker(), orch('krama'), orch('native')]) {
      const g = kramaGuide(ctx);
      expect(g).toContain('## What Krama is to you');
      expect(g).toContain('Krama, not you, enforces budgets, approvals');
    }
  });

  it('gives a worker the hand-back and ask-and-stop wording, and none of the orchestrator protocol', () => {
    const g = kramaGuide(worker());
    expect(g).toContain('## Handing work back');
    expect(g).toContain('Never claim a check you did not run.');
    expect(g).toContain('ask plainly and stop');
    expect(g).toContain('Your own permission prompts go to your caller or a person');
    for (const x of [
      'request_decision',
      'record_phase_outcome',
      'Running the work',
      'After an interruption',
      'Waiting and repeating',
      '## Tools',
    ])
      expect(g, x).not.toContain(x);
  });

  it('lets an orchestrator answer a teammate’s permission prompt inside the task, and send the rest to a person', () => {
    for (const d of ['krama', 'native'] as const) {
      const g = kramaGuide(orch(d));
      expect(g).toContain(
        'you may answer it yourself when the action is clearly within the task you gave it',
      );
      expect(g).toContain('destructive or irreversible');
      expect(g).toContain('unsure about goes to the person with `request_decision`');
      expect(g).toContain('you may also pass the same request on');
      expect(g).toContain('Never invent an approval.');
      expect(g).not.toContain('## Handing work back');
      expect(g).not.toContain('ask plainly and stop');
    }
  });

  it('follows the delegation mode in the protocol and after an interruption', () => {
    const k = kramaGuide(orch('krama'));
    expect(k).toContain('`delegate_to_agent`');
    expect(k).toContain('delegating to a role that would know');
    expect(k).toContain('returns the earlier result');
    expect(k).not.toContain('task handle');
    const n = kramaGuide(orch('native'));
    expect(n).toContain('task handle');
    expect(n).toContain('already waits');
    expect(n).toContain('do not call the task status tool in a loop');
    expect(n).toContain('does not de-duplicate');
    expect(n).not.toContain('delegate_to_agent');
    expect(n).not.toContain('query_agents');
    for (const g of [k, n]) {
      expect(g).toContain('## Running the work');
      expect(g).toContain('`record_phase_outcome`');
      expect(g).toContain('## After an interruption');
      expect(g).toContain('call `get_run` and continue from there');
    }
  });

  it('says what the run mode means for approvals, when it is known', () => {
    expect(kramaGuide(orch('krama', { mode: 'review' }))).toContain('gives a final approval');
    expect(kramaGuide(orch('krama', { mode: 'autopilot' }))).toContain('auto-approved');
    expect(kramaGuide(orch('krama'))).not.toContain('auto-approved');
  });

  it('keeps the word budgets', () => {
    const w = words(
      kramaGuide(worker({ callees: [{ id: 'r', role: 'Looks things up', hint: 'verify facts' }] })),
    );
    expect(w).toBeLessThan(300);
    for (const d of ['krama', 'native'] as const)
      expect(words(kramaGuide(orch(d, { mode: 'review' }))), d).toBeLessThan(730);
  });

  it('toggles the workspace section with sharedWorkspace', () => {
    expect(kramaGuide(worker())).toContain('## Workspace');
    expect(kramaGuide(worker())).toContain('Do not touch `.a2a`');
    expect(kramaGuide(worker({ sharedWorkspace: false }))).not.toContain('Workspace');
  });

  it('toggles the waiting section and each of its parts with canSleep and canSchedule', () => {
    const none = kramaGuide(
      orch('krama', { tools: ['get_run'], canSleep: false, canSchedule: false }),
    );
    expect(none).not.toContain('Waiting and repeating');
    expect(none).not.toContain('sleep_until');
    expect(none).not.toContain('If you were asleep');
    const sleep = kramaGuide(
      orch('krama', { tools: ['get_run'], canSleep: true, canSchedule: false }),
    );
    expect(sleep).toContain('## Waiting and repeating');
    expect(sleep).toContain('Never pass time by looping on `get_run`');
    expect(sleep).toContain('a deployment, a review by someone else');
    expect(sleep).toContain('End your turn straight away');
    expect(sleep).not.toContain('schedule_create');
    const sched = kramaGuide(
      orch('krama', { tools: ['get_run'], canSleep: false, canSchedule: true }),
    );
    expect(sched).toContain('independent of this run');
    expect(sched).toContain('`schedule_list`');
    expect(sched).toContain('`schedule_cancel`');
    expect(sched).not.toContain('sleep_until');
    for (const d of ['krama', 'native'] as const) {
      const both = kramaGuide(orch(d));
      expect(both).toContain('`sleep_until`');
      expect(both).toContain('`schedule_create`');
      expect(both).toContain('If you were asleep');
    }
  });

  it('lists exactly the Krama tools the agent has, from the real tool definitions', () => {
    const cases: GuideContext[] = [
      orch('krama'),
      orch('native'),
      orch('krama', { tools: ['get_run', 'store_artifact'] }),
      orch('native', { tools: ['sleep_until', 'nope'] }),
      worker({ tools: ['get_artifact', 'get_budget'] }),
    ];
    for (const ctx of cases) {
      const real = TOOLS.map((t) => t.name as string).filter((n) => ctx.tools.includes(n));
      expect(toolLines(toolsSection(kramaGuide(ctx)))).toEqual(real);
    }
    const g = kramaGuide(orch('krama', { tools: ['get_run'] }));
    expect(g).toContain('- `get_run`: Current state of your run');
    expect(TOOLS.find((t) => t.name === 'get_run')!.description).toContain(
      'Current state of your run',
    );
  });

  it('has the relay tools only in krama mode', () => {
    expect(kramaToolNames('krama')).toEqual(
      expect.arrayContaining(['delegate_to_agent', 'query_agents']),
    );
    expect(kramaToolNames('native')).not.toContain('delegate_to_agent');
    expect(kramaToolNames('native')).not.toContain('query_agents');
    expect(kramaToolNames('native')).toContain('sleep_until');
    expect(toolLines(toolsSection(kramaGuide(orch('native'))))).not.toContain('delegate_to_agent');
  });

  it('has no Tools section for an agent without Krama tools', () => {
    expect(kramaGuide(worker())).not.toContain('## Tools');
    expect(kramaGuide(worker({ tools: ['unknown_tool'] }))).not.toContain('## Tools');
  });

  it('keeps every hint, with its description, when it lists the agents a caller can use', () => {
    const g = kramaGuide(
      worker({
        callees: [
          { id: 'researcher', role: 'Looks things up', hint: 'verify facts' },
          { id: 'bare', role: '' },
        ],
      }),
    );
    expect(g).toContain(
      '## Agents you can call\n- researcher: Looks things up. When to use: verify facts.\n- bare',
    );
    expect(kramaGuide(worker())).not.toContain('Agents you can call');
  });

  it('is the same text for the same context and carries no run-specific data', () => {
    const a = kramaGuide(orch('native', { mode: 'review' }));
    expect(kramaGuide(orch('native', { mode: 'review' }))).toBe(a);
    expect(a).not.toMatch(/run_\d|\d{4}-\d{2}-\d{2}|T\d{2}:\d{2}/);
  });

  it('has unique section ids, and every section shows up in some context', () => {
    const ids = GUIDE_SECTIONS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    const ctxs = [
      worker({ callees: [{ id: 'a', role: 'x' }], tools: ['get_run'] }),
      orch('krama'),
      orch('native'),
      worker({ attachments: true }),
    ];
    for (const s of GUIDE_SECTIONS)
      expect(
        ctxs.some((c) => s.when(c)),
        s.id,
      ).toBe(true);
  });

  it('is offered as a skill with the same body', () => {
    for (const ctx of [worker(), orch('native')]) {
      const s = guideAsSkill(ctx);
      expect(s.name).toBe('krama');
      expect(s.description.length).toBeGreaterThan(20);
      expect(s.body).toBe(kramaGuide(ctx));
    }
  });

  it('is what corePrompt returns for an orchestrator', () => {
    expect(corePrompt('native')).toBe(kramaGuide(orchestratorContext('native')));
  });
});
