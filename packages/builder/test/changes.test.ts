import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import type { StudioChange } from '@kramahq/contract';
import {
  ChangeError,
  applyChanges,
  blankPack,
  diffPacks,
  outlineOf,
  readProcess,
  readSkill,
  toStudioIssue,
  type BackendInfo,
} from '../src/index.js';

const backend = (
  id: string,
  providerKey: string,
  systemPrompt: string,
  canOrchestrate = true,
): BackendInfo => ({
  id,
  label: id.replace('a2a-', ''),
  providerKey,
  mapping: { workspace: 'workingDirectory', model: 'model', systemPrompt },
  models: [`${providerKey}-model`],
  capabilities: {
    canOrchestrate,
    cost: 'reported',
    sideband: true,
    resumableSessions: true,
  },
});
const backends = [
  backend('a2a-claude', 'claude', 'systemPromptAppend'),
  backend('a2a-codex', 'codex', 'developerInstructions'),
  backend('a2a-copilot', 'copilot', 'systemPrompt', false),
];
const ctx = {
  backends,
  poolSource: (d: string) =>
    d === 'review/strict' ? 'github.com/acme/agents@v1#reviewer' : undefined,
};
const apply = (text: string, ...changes: StudioChange[]) => applyChanges(text, changes, ctx);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a pack read back in a test is poked at freely
const pack = (text: string) => parse(text) as Record<string, any>;

const start = blankPack('notes', 'Writes notes.', backends[0]!);

describe('a pack from nothing', () => {
  it('starts as a lead that can be read back', () => {
    const o = outlineOf(pack(start), backends);
    expect(o.lead).toBe('lead');
    expect(o.agents[0]).toMatchObject({
      id: 'lead',
      lead: true,
      kind: 'own',
      model: 'claude-model',
    });
    expect(o.steps.length).toBe(3);
    expect(o.stops).toEqual([]);
  });

  it('builds a team the way a person says it', () => {
    const r = apply(
      start,
      {
        op: 'addAgent',
        id: 'writer',
        agent: { kind: 'new', description: 'Writes the notes.' },
        calledBy: [{ agent: 'lead', hint: 'Use for every draft.' }],
      },
      {
        op: 'addAgent',
        id: 'checker',
        agent: { kind: 'new', role: 'Fact checker', backend: 'a2a-codex' },
      },
      { op: 'connect', caller: 'writer', agent: 'checker', hint: 'Check every figure.' },
      {
        op: 'addAgent',
        id: 'strict',
        agent: { kind: 'pool', definition: 'review/strict' },
        calledBy: [{ agent: 'lead' }],
      },
      {
        op: 'addAgent',
        id: 'vendor',
        agent: {
          kind: 'external',
          agentCardUrl: 'https://v.example/card.json',
          description: 'Market data',
          tokenSecret: 'vendor-token',
        },
        calledBy: [{ agent: 'writer' }],
      },
    );
    expect(r.exact).toBe(true);
    const p = pack(r.text);
    expect(p.agents.lead.subAgents).toEqual([
      { agent: 'writer', hint: 'Use for every draft.' },
      { agent: 'strict' },
    ]);
    // An agent that is called is given a skill, because a caller gets one tool per skill.
    expect(p.agents.writer.config.agentCard.skills).toHaveLength(1);
    expect(p.agents.checker.config.agentCard.skills).toHaveLength(1);
    expect(p.agents.checker.config.codex.developerInstructions).toContain('fact checker');
    expect(p.agents.strict).toEqual({ git: 'github.com/acme/agents@v1#reviewer' });
    expect(p.agents.vendor.external.auth).toEqual({ mode: 'bearer', token: '${VENDOR_TOKEN}' });
    expect(p.agents.vendor.secrets).toEqual({ VENDOR_TOKEN: 'vendor-token' });
    const o = outlineOf(p, backends);
    expect(o.levels).toEqual([['lead'], ['writer', 'strict'], ['checker', 'vendor']]);
    expect(o.agents.find((a) => a.id === 'checker')!.calledBy).toEqual(['writer']);
  });

  it('refuses what would not work, in words', () => {
    const team = apply(start, {
      op: 'addAgent',
      id: 'writer',
      agent: { kind: 'new' },
      calledBy: [{ agent: 'lead' }],
    }).text;
    expect(() => apply(team, { op: 'connect', caller: 'writer', agent: 'lead' })).toThrow(
      /already calls/,
    );
    expect(() => apply(team, { op: 'removeAgent', id: 'lead' })).toThrow(/leads the team/);
    expect(() => apply(team, { op: 'addAgent', id: 'writer', agent: { kind: 'new' } })).toThrow(
      ChangeError,
    );
    expect(() => apply(team, { op: 'setBackend', agent: 'lead', backend: 'a2a-copilot' })).toThrow(
      /cannot lead/,
    );
    expect(() => apply(team, { op: 'setModel', agent: 'nobody', model: 'x' })).toThrow(/no agent/);
  });

  it('renames and removes an agent everywhere it is named', () => {
    const team = apply(
      start,
      { op: 'addAgent', id: 'writer', agent: { kind: 'new' }, calledBy: [{ agent: 'lead' }] },
      {
        op: 'addAgent',
        id: 'checker',
        agent: { kind: 'new' },
        calledBy: [{ agent: 'lead' }, { agent: 'writer' }],
      },
    ).text;
    const renamed = pack(
      apply(team, { op: 'renameAgent', id: 'checker', to: 'fact-checker' }).text,
    );
    expect(Object.keys(renamed.agents)).toEqual(['lead', 'writer', 'fact-checker']);
    expect(renamed.agents.writer.subAgents).toEqual([{ agent: 'fact-checker' }]);
    expect(renamed.agents['fact-checker'].config.agentCard.name).toBe('fact-checker');
    const removed = pack(apply(team, { op: 'removeAgent', id: 'checker' }).text);
    expect(removed.agents.writer.subAgents).toBeUndefined();
    expect(removed.agents.lead.subAgents).toEqual([{ agent: 'writer' }]);
  });

  it('moves instructions with an agent when what it runs on changes', () => {
    const a = apply(start, { op: 'setInstructions', agent: 'lead', text: 'Lead well.\n' });
    const b = pack(apply(a.text, { op: 'setBackend', agent: 'lead', backend: 'a2a-codex' }).text);
    expect(b.agents.lead.config.codex).toEqual({
      model: 'codex-model',
      developerInstructions: 'Lead well.\n',
    });
    expect(b.agents.lead.config.claude).toBeUndefined();
  });

  it('gives tools, skills and secrets by reference', () => {
    const r = apply(
      start,
      { op: 'setTool', agent: 'lead', name: 'jira', server: { url: 'https://jira.example/mcp' } },
      {
        op: 'setTool',
        agent: 'lead',
        name: 'browser',
        server: { command: 'npx', args: ['-y', 'pw'] },
      },
      {
        op: 'addSkill',
        agent: 'lead',
        name: 'house-style',
        description: 'How we write',
        body: 'Short sentences.',
      },
      { op: 'setSecret', agent: 'lead', variable: 'JIRA_TOKEN', secret: 'team-jira' },
    );
    const p = pack(r.text);
    expect(p.agents.lead.config.mcp).toEqual({
      jira: { type: 'http', url: 'https://jira.example/mcp' },
      browser: { type: 'stdio', command: 'npx', args: ['-y', 'pw'] },
    });
    expect(p.agents.lead.config.workspace.skills).toEqual(['./agents/lead/skills/house-style']);
    expect(r.files).toEqual([
      {
        path: 'agents/lead/skills/house-style/SKILL.md',
        content: '---\nname: house-style\ndescription: "How we write"\n---\n\nShort sentences.\n',
      },
    ]);
    expect(p.agents.lead.secrets).toEqual({ JIRA_TOKEN: 'team-jira' });
    const back = pack(
      apply(
        r.text,
        { op: 'removeTool', agent: 'lead', name: 'jira' },
        { op: 'removeTool', agent: 'lead', name: 'browser' },
        { op: 'removeSecret', agent: 'lead', variable: 'JIRA_TOKEN' },
      ).text,
    );
    expect(back.agents.lead.config.mcp).toBeUndefined();
    expect(back.agents.lead.secrets).toBeUndefined();
  });

  it('adds a skill to the block an agent has, and takes the block away with the last one', () => {
    const old = apply(start, {
      op: 'set',
      path: ['agents', 'lead', 'config', 'memory'],
      value: { instructions: './lead.md', skills: ['./skills/a'] },
    }).text;
    const skill = { name: 'b', description: 'When b', body: 'Do b.' };
    const r = apply(old, { op: 'addSkill', agent: 'lead', ...skill });
    const { memory, workspace } = pack(r.text).agents.lead.config;
    // An agent with both names of the block does not start.
    expect(workspace).toBeUndefined();
    expect(memory.skills).toEqual(['./skills/a', './agents/lead/skills/b']);
    const one = apply(start, { op: 'addSkill', agent: 'lead', ...skill }).text;
    const none = apply(one, { op: 'removeSkill', agent: 'lead', path: './agents/lead/skills/b' });
    expect(pack(none.text).agents.lead.config.workspace).toBeUndefined();
  });

  it('writes a skill that is a folder, and refuses one that is not', () => {
    const main = { path: 'SKILL.md', content: '---\nname: pdf\ndescription: Read PDFs\n---\nHi\n' };
    const add = (files: { path: string; content: string; encoding?: 'base64' }[], text = start) =>
      apply(text, { op: 'addSkillFolder', agent: 'lead', name: 'pdf', files });
    const r = add([main, { path: 'scripts/run.py', content: 'cHJpbnQoMSk=', encoding: 'base64' }]);
    expect(pack(r.text).agents.lead.config.workspace.skills).toEqual(['./agents/lead/skills/pdf']);
    expect(r.files).toEqual([
      { path: 'agents/lead/skills/pdf/SKILL.md', content: main.content },
      {
        path: 'agents/lead/skills/pdf/scripts/run.py',
        content: 'cHJpbnQoMSk=',
        encoding: 'base64',
      },
    ]);
    expect(() => add([main], r.text)).toThrow(/already has a skill called pdf/);
    expect(() => add([{ path: 'README.md', content: 'x' }])).toThrow(/SKILL\.md/);
    expect(() => add([{ path: 'SKILL.md', content: 'no front' }])).toThrow(/two lines of ---/);
    for (const path of ['../x', '/etc/x', 'C:\\x', 'a/../../x', '.git/config'])
      expect(() => add([main, { path, content: 'x' }]), path).toThrow(/not a path inside/);
  });

  it('changes what a skill says and keeps the rest of its file', () => {
    const text = apply(start, {
      op: 'set',
      path: ['agents', 'lead', 'config', 'workspace'],
      value: { skills: ['./skills/pdf', '../outside'] },
    }).text;
    const file =
      '---\n# ours\nname: pdf\ndescription: Old\nlicense: MIT\nmetadata:\n  version: "1"\n---\n\nOld text\n';
    const set = (path: string, more = {}) =>
      applyChanges(
        text,
        [
          {
            op: 'setSkill',
            agent: 'lead',
            path,
            description: 'New: "x"',
            body: 'New text',
            ...more,
          },
        ],
        { backends, packFile: (p) => (p === 'skills/pdf/SKILL.md' ? file : undefined) },
      );
    const r = set('./skills/pdf');
    expect(r.text).toBe(text);
    expect(r.files[0]).toMatchObject({ path: 'skills/pdf/SKILL.md' });
    const written = (r.files[0] as { content: string }).content;
    expect(written).toContain('# ours\nname: pdf\n');
    expect(written).toContain('license: MIT\nmetadata:\n  version: "1"\n---\n\nNew text\n');
    expect(readSkill(written)).toEqual({
      name: 'pdf',
      description: 'New: "x"',
      body: 'New text\n',
    });
    expect(() => set('../outside')).toThrow(/outside the pack/);
    expect(() => set('./skills/other')).toThrow(/no skill at/);
  });

  it('writes the instructions of a workspace block where they are: in its file, or in the block', () => {
    const withBlock = (instructions: unknown) =>
      apply(start, {
        op: 'set',
        path: ['agents', 'lead', 'config', 'workspace'],
        value: { instructions } as never,
      }).text;
    const say = (text: string) =>
      apply(text, { op: 'setInstructions', agent: 'lead', text: 'New', where: 'file' });
    expect(say(withBlock('./lead.md')).files).toEqual([{ path: 'lead.md', content: 'New' }]);
    const inline = say(withBlock({ text: 'Old' }));
    expect(inline.files).toEqual([]);
    expect(pack(inline.text).agents.lead.config.workspace).toEqual({
      instructions: { text: 'New' },
    });
    const lead = outlineOf(pack(inline.text), backends).agents.find((a) => a.id === 'lead')!;
    expect(lead.playbookText).toBe('New');
    expect(lead.playbook).toBeUndefined();
  });

  it('describes what is asked at the start without losing what it has no control for', () => {
    const withLimit = apply(start, {
      op: 'set',
      path: ['inputsSchema'],
      value: {
        type: 'object',
        properties: { slides: { type: 'integer', minimum: 1, description: 'How many' } },
      },
    }).text;
    const r = pack(
      apply(
        withLimit,
        {
          op: 'setInput',
          name: 'slides',
          field: { type: 'number', label: 'Slides', required: true },
        },
        { op: 'setInput', name: 'tone', field: { type: 'choice', options: ['plain', 'formal'] } },
      ).text,
    );
    expect(r.inputsSchema.properties.slides).toEqual({
      type: 'integer',
      minimum: 1,
      description: 'How many',
      title: 'Slides',
    });
    expect(r.inputsSchema.properties.tone).toEqual({ type: 'string', enum: ['plain', 'formal'] });
    expect(r.inputsSchema.required).toEqual(['slides']);
    expect(outlineOf(r, backends).inputs.map((i) => [i.name, i.type, i.required])).toEqual([
      ['slides', 'number', true],
      ['tone', 'choice', false],
    ]);
  });
});

describe('how the work goes', () => {
  const text = [
    'You lead.',
    '',
    '## How to work',
    '',
    '1. Call the researcher.',
    '2. Call the writer for the outline.',
    '   Use the briefing.',
    '3. Call the designer.',
    '',
    '## Finishing',
    '',
    'Say where it is.',
    '',
  ].join('\n');
  const withLead = apply(start, { op: 'setInstructions', agent: 'lead', text }).text;
  const instructions = (t: string) =>
    pack(t).agents.lead.config.claude.systemPromptAppend as string;

  it('reads the steps and finds no stop', () => {
    const p = readProcess(text);
    expect(p.steps.map((s) => s.text)).toEqual([
      'Call the researcher.',
      'Call the writer for the outline.\nUse the briefing.',
      'Call the designer.',
    ]);
    expect(p.stops).toEqual([]);
  });

  it('adds a stop in a section of its own, then changes and removes it', () => {
    const a = apply(withLead, {
      op: 'addStop',
      when: 'After the outline',
      ask: 'to approve the storyline',
    }).text;
    expect(instructions(a)).toContain(
      '3. Call the designer.\n\n## Where a person decides\n\n- After the outline: call `request_decision` and ask the person to approve the storyline. Do not go on until they answer.\n\n## Finishing',
    );
    const stops = outlineOf(pack(a), backends).stops;
    expect(stops).toMatchObject([
      { standalone: true, certain: true, section: 'Where a person decides' },
    ]);
    const b = apply(a, { op: 'addStop', when: 'Before finishing', ask: 'whether to send it' }).text;
    expect(outlineOf(pack(b), backends).stops).toHaveLength(2);
    const c = apply(b, {
      op: 'setStop',
      index: 0,
      text: 'After the outline: call `request_decision`.',
    }).text;
    expect(outlineOf(pack(c), backends).stops[0]!.text).toBe(
      'After the outline: call `request_decision`.',
    );
    const d = apply(c, { op: 'removeStop', index: 1 }, { op: 'removeStop', index: 0 }).text;
    expect(instructions(d)).toBe(text);
  });

  it('reorders and rewrites steps, keeping the lines of the ones that did not change', () => {
    const r = apply(withLead, {
      op: 'setSteps',
      steps: [
        'Call the writer for the outline.\nUse the briefing.',
        'Call the researcher.',
        'Call the fact-checker.',
      ],
    }).text;
    expect(instructions(r)).toContain(
      '1. Call the writer for the outline.\n   Use the briefing.\n2. Call the researcher.\n3. Call the fact-checker.\n\n## Finishing',
    );
  });

  it('says a stop inside a step is changed in the step', () => {
    const inside = apply(withLead, {
      op: 'setSteps',
      steps: ['Call the writer, then call `request_decision`.'],
    }).text;
    expect(outlineOf(pack(inside), backends).stops).toMatchObject([{ standalone: false }]);
    expect(() => apply(inside, { op: 'removeStop', index: 0 })).toThrow(/part of a step/);
  });
});

describe('what changed, in sentences', () => {
  it('names each change a person made', () => {
    const before = apply(start, {
      op: 'addAgent',
      id: 'writer',
      agent: { kind: 'new' },
      calledBy: [{ agent: 'lead' }],
    }).text;
    const after = apply(
      before,
      {
        op: 'addAgent',
        id: 'checker',
        agent: { kind: 'new' },
        calledBy: [{ agent: 'writer', hint: 'Check facts.' }],
      },
      { op: 'setModel', agent: 'writer', model: 'claude-big' },
      { op: 'setInstructions', agent: 'writer', text: 'Write plainly.\n' },
      { op: 'addStop', when: 'After the draft', ask: 'to approve it' },
      { op: 'set', path: ['tags'], value: ['x'] },
    ).text;
    const texts = diffPacks(pack(before), pack(after), backends).map((e) => e.text);
    expect(texts).toEqual([
      'checker joins the team, called by writer',
      'The instructions of lead changed',
      'The instructions of writer changed',
      'writer uses the model claude-big instead of claude-model',
      'A person is asked in one more place',
      'Other settings of the pack changed: tags',
    ]);
    expect(diffPacks(pack(after), pack(after), backends)).toEqual([]);
  });
});

describe('issues', () => {
  it('point at the thing to open', () => {
    expect(
      toStudioIssue({
        severity: 'error',
        code: 'unbound_variable',
        path: 'agents.qa.config.mcp.jira.env.TOKEN',
        message: 'm',
      }),
    ).toMatchObject({
      target: { agent: 'qa', part: 'secrets' },
      fix: expect.stringContaining('secret'),
    });
    // What the loader says to whoever edits the file is said in plain words, with the variable for a program to use.
    expect(
      toStudioIssue({
        severity: 'error',
        code: 'unbound_variable',
        path: 'agents.qa.config.mcp.jira.env.TOKEN',
        message: '${JIRA_TOKEN} is not bound: add JIRA_TOKEN under `secrets` for this agent',
      }),
    ).toMatchObject({
      message: 'It needs the key JIRA_TOKEN and does not have it yet',
      target: { agent: 'qa', part: 'secrets', variable: 'JIRA_TOKEN' },
    });
    expect(
      toStudioIssue({
        severity: 'error',
        code: 'graph',
        path: 'agents.a.subAgents[0].agent',
        message: 'm',
      }).target,
    ).toEqual({ agent: 'a', part: 'calls' });
    expect(
      toStudioIssue({ severity: 'error', code: 'invalid_field', path: 'version', message: 'm' })
        .target,
    ).toEqual({ part: 'pack' });
  });
});

describe('a tool chosen from the catalogue', () => {
  const demo = `name: demo
version: 0.1.0
agents:
  lead:
    config:
      claude:
        model: claude-model
  helper:
    config:
      codex:
        model: codex-model
`;
  // What the catalogue would write: one description, an entry per backend.
  const tool = (id: string, backend: string, name?: string) => {
    if (id !== 'web-search') throw new Error(`There is no tool ${id} in the catalogue`);
    return {
      name: name ?? id,
      entry: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'pkg@1.0.0'],
        ...(backend === 'a2a-codex' ? { defaultToolsApprovalMode: 'approve' } : {}),
      },
    };
  };

  it('is written for the backend each agent runs on, by the same change', () => {
    const changes: StudioChange[] = [
      { op: 'useTool', agent: 'lead', tool: 'web-search' },
      { op: 'useTool', agent: 'helper', tool: 'web-search', name: 'search' },
    ];
    const out = parse(applyChanges(demo, changes, { ...ctx, tool }).text) as {
      agents: Record<string, { config: { mcp: Record<string, Record<string, unknown>> } }>;
    };
    expect(out.agents['lead']!.config.mcp['web-search']).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'pkg@1.0.0'],
    });
    expect(out.agents['helper']!.config.mcp['search']).toMatchObject({
      defaultToolsApprovalMode: 'approve',
    });
  });

  it('is refused in words when the catalogue has no such tool, or there is no catalogue', () => {
    const missing: StudioChange[] = [{ op: 'useTool', agent: 'lead', tool: 'made-up' }];
    expect(() => applyChanges(demo, missing, { ...ctx, tool })).toThrow(/no tool made-up/);
    const any: StudioChange[] = [{ op: 'useTool', agent: 'lead', tool: 'web-search' }];
    expect(() => applyChanges(demo, any, ctx)).toThrow(ChangeError);
    const reserved: StudioChange[] = [
      { op: 'useTool', agent: 'lead', tool: 'web-search', name: 'krama' },
    ];
    expect(() => applyChanges(demo, reserved, { ...ctx, tool })).toThrow(/keeps for itself/);
  });
});

describe('an agent from the agent catalogue', () => {
  const reviewed = {
    kind: 'embedded' as const,
    role: 'Reviewer',
    description: 'Reviews work.',
    instructions: 'You review work.\n',
    skills: [{ id: 'review', name: 'Review', description: 'Reviews work.', tags: ['review'] }],
    tools: ['docs'],
  };
  const withCatalogue = {
    ...ctx,
    catalogueAgent: (id: string) => {
      if (id === 'reviewer') return reviewed;
      if (id === 'review/strict')
        return { kind: 'git' as const, source: 'github.com/acme/agents@0123abc#reviewer' };
      throw new Error(`There is no agent ${id} in the catalogue.`);
    },
    tool: (id: string, backend: string) => ({ name: id, entry: { type: 'http', url: backend } }),
  };
  const add = (agent: StudioChange & { op: 'addAgent' }) =>
    pack(applyChanges(start, [agent], withCatalogue).text).agents[agent.id];

  it('writes a reviewed agent whole, for the backend chosen, with its tools', () => {
    const a = add({
      op: 'addAgent',
      id: 'checker',
      agent: { kind: 'catalogue', agent: 'reviewer', backend: 'a2a-codex' },
    });
    expect(a.role).toBe('Reviewer');
    expect(a.config.codex.developerInstructions).toBe('You review work.\n');
    expect(a.config.agentCard.skills).toEqual(reviewed.skills);
    expect(a.config.mcp).toEqual({ docs: { type: 'http', url: 'a2a-codex' } });
    expect(a.git).toBeUndefined();
  });

  it('writes an installed agent as its git source, pinned to its commit', () => {
    const a = add({
      op: 'addAgent',
      id: 'strict',
      agent: { kind: 'catalogue', agent: 'review/strict' },
    });
    expect(a).toEqual({ git: 'github.com/acme/agents@0123abc#reviewer' });
  });

  it('refuses an agent that is not in the catalogue, in words, and writes nothing', () => {
    const change: StudioChange = {
      op: 'addAgent',
      id: 'ghost',
      agent: { kind: 'catalogue', agent: 'made-up' },
    };
    expect(() => applyChanges(start, [change], withCatalogue)).toThrow(/no agent made-up/);
    expect(() => applyChanges(start, [change], ctx)).toThrow(/no agent catalogue/);
  });

  it('refuses when a tool the agent carries cannot be written', () => {
    const noTool = {
      ...withCatalogue,
      tool: () => {
        throw new Error('Docs is not allowed here yet.');
      },
    };
    expect(() =>
      applyChanges(
        start,
        [{ op: 'addAgent', id: 'checker', agent: { kind: 'catalogue', agent: 'reviewer' } }],
        noTool,
      ),
    ).toThrow(/carries the tool docs.*not allowed here yet/);
  });
});

describe('making an agent independent', () => {
  const SOURCE =
    'https://git.acme.example/acme/home.git@0123456789abcdef0123456789abcdef01234567#agents/helper/a2a-claude';
  const withHelper = applyChanges(
    blankPack('team', 'A team.', backends[0]!),
    [
      {
        op: 'addAgent',
        id: 'helper',
        agent: { kind: 'new', role: 'Helper', description: 'Helps.' },
        calledBy: [{ agent: 'lead', hint: 'when stuck' }],
      },
      { op: 'setSecret', agent: 'helper', variable: 'API_TOKEN', secret: 'helper-token' },
    ],
    ctx,
  ).text;
  const independent = (agent: string) => (agent === 'helper' ? SOURCE : undefined);

  it('turns the entry into a reference to the commit, and keeps what is the pack`s own', () => {
    const made = applyChanges(withHelper, [{ op: 'makeIndependent', agent: 'helper' }], {
      ...ctx,
      independent,
    });
    const pack = parse(made.text) as {
      agents: Record<string, Record<string, unknown>>;
    };
    const helper = pack.agents['helper']!;
    expect(helper['git']).toBe(SOURCE);
    // The config is not in the pack any more, and it is nowhere else in it either.
    expect(helper['config']).toBeUndefined();
    expect(helper['role']).toBe('Helper');
    expect(helper['secrets']).toEqual({ API_TOKEN: 'helper-token' });
    expect(pack.agents['lead']!['subAgents']).toEqual([{ agent: 'helper', hint: 'when stuck' }]);
    // Nothing is written beside the pack file: the agent's files are the host's to commit.
    expect(made.files).toEqual([]);
    expect(outlineOf(pack, backends).agents.find((a) => a.id === 'helper')).toMatchObject({
      kind: 'git',
      source: SOURCE,
    });
  });

  it('is refused in words without a git home, for an agent that already has a place, and for one not there', () => {
    const attempt =
      (text: string, agent: string, c: object = { independent }) =>
      () =>
        applyChanges(text, [{ op: 'makeIndependent', agent }], { ...ctx, ...c });
    expect(attempt(withHelper, 'helper', {})).toThrow(/no git home.*Settings/);
    // The host kept nothing for it (it refused, or was never asked).
    expect(attempt(withHelper, 'lead')).toThrow(/no git home/);
    expect(attempt(withHelper, 'nobody')).toThrow(/no agent "nobody"/);
    const already = applyChanges(withHelper, [{ op: 'makeIndependent', agent: 'helper' }], {
      ...ctx,
      independent,
    }).text;
    // The host copies an agent from git only when it is not in the git home already, and says so by giving nothing.
    expect(attempt(already, 'helper', {})).toThrow(/already independent/);
    const external = applyChanges(
      withHelper,
      [
        {
          op: 'addAgent',
          id: 'counsel',
          agent: {
            kind: 'external',
            agentCardUrl: 'https://counsel.example/card.json',
            description: 'Outside counsel.',
          },
        },
      ],
      ctx,
    ).text;
    expect(attempt(external, 'counsel')).toThrow(/run by someone else.*already independent/);
  });
});

describe('an agent taken from git: a copy, an update and back into the pack', () => {
  const REVIEWED =
    'https://github.com/kramahq/krama-packs@1111111111111111111111111111111111111111#agents/web-researcher/a2a-claude';
  const COPY =
    'https://git.acme.example/acme/home.git@2222222222222222222222222222222222222222#agents/researcher/a2a-claude';
  const withResearcher = applyChanges(
    blankPack('team', 'A team.', backends[0]!),
    [
      {
        op: 'addAgent',
        id: 'researcher',
        agent: { kind: 'git', source: REVIEWED },
        calledBy: [{ agent: 'lead', hint: 'to look things up' }],
      },
      { op: 'describeAgent', id: 'researcher', role: 'Researcher' },
      { op: 'setSecret', agent: 'researcher', variable: 'SEARCH_KEY', secret: 'search' },
    ],
    ctx,
  ).text;
  const entry = (text: string, id = 'researcher') =>
    (parse(text) as { agents: Record<string, Record<string, unknown>> }).agents[id]!;

  it('makes an editable copy of a reviewed agent: the pack then names the copy and keeps what is its own', () => {
    const made = applyChanges(withResearcher, [{ op: 'makeIndependent', agent: 'researcher' }], {
      ...ctx,
      independent: (a) => (a === 'researcher' ? COPY : undefined),
    });
    expect(entry(made.text)).toMatchObject({
      git: COPY,
      role: 'Researcher',
      secrets: { SEARCH_KEY: 'search' },
    });
    expect(made.files).toEqual([]);
  });

  it('moves the commit a pack pins, and nothing else about the agent', () => {
    const to = '3333333333333333333333333333333333333333';
    const moved = applyChanges(
      withResearcher,
      [{ op: 'pinAgent', agent: 'researcher', ref: to }],
      ctx,
    );
    expect(entry(moved.text)).toMatchObject({
      git: `https://github.com/kramahq/krama-packs@${to}#agents/web-researcher/a2a-claude`,
      role: 'Researcher',
      secrets: { SEARCH_KEY: 'search' },
    });
    expect(
      (parse(moved.text) as { agents: Record<string, Record<string, unknown>> }).agents['lead']![
        'subAgents'
      ],
    ).toEqual([{ agent: 'researcher', hint: 'to look things up' }]);
    // An ssh address keeps its "user@host:" and gains the ref; an object source moves its `ref`.
    const ssh = applyChanges(
      blankPack('t', 'T.', backends[0]!),
      [
        {
          op: 'addAgent',
          id: 'a',
          agent: { kind: 'git', source: 'git@git.example:acme/home.git#agents/a/a2a-claude' },
        },
        { op: 'pinAgent', agent: 'a', ref: to },
      ],
      ctx,
    );
    expect(entry(ssh.text, 'a')['git']).toBe(
      `git@git.example:acme/home.git@${to}#agents/a/a2a-claude`,
    );
    const obj = applyChanges(
      blankPack('t', 'T.', backends[0]!),
      [
        {
          op: 'set',
          path: ['agents', 'b'],
          value: { git: { url: 'https://g.example/r.git', ref: 'v1', path: 'b' } },
        },
        { op: 'pinAgent', agent: 'b', ref: to },
      ],
      ctx,
    );
    expect(entry(obj.text, 'b')['git']).toEqual({
      url: 'https://g.example/r.git',
      ref: to,
      path: 'b',
    });
    expect(() =>
      applyChanges(withResearcher, [{ op: 'pinAgent', agent: 'lead', ref: to }], ctx),
    ).toThrow(/not taken from git/);
  });

  it('brings an agent back into the pack from what the host read at its commit', () => {
    const config = {
      agentCard: { name: 'researcher', description: 'Finds things.' },
      claude: { model: 'claude-model' },
      memory: { instructions: './agents/researcher/instructions/AGENT.md' },
    };
    const files = [{ path: 'agents/researcher/instructions/AGENT.md', content: 'Look things up.' }];
    const back = applyChanges(withResearcher, [{ op: 'bringIntoPack', agent: 'researcher' }], {
      ...ctx,
      inPack: (a) => (a === 'researcher' ? { config, files } : undefined),
    });
    const e = entry(back.text);
    expect(e['git']).toBeUndefined();
    expect(e['config']).toEqual(config);
    expect(e).toMatchObject({ role: 'Researcher', secrets: { SEARCH_KEY: 'search' } });
    expect(back.files).toEqual(files);
    expect(
      outlineOf(parse(back.text), backends).agents.find((a) => a.id === 'researcher')?.kind,
    ).toBe('own');
    // Refused in words: one that was not read, one already in the pack, and one run by someone else.
    expect(() =>
      applyChanges(withResearcher, [{ op: 'bringIntoPack', agent: 'researcher' }], ctx),
    ).toThrow(/could not be read/);
    expect(() =>
      applyChanges(withResearcher, [{ op: 'bringIntoPack', agent: 'lead' }], ctx),
    ).toThrow(/already part of this pack/);
  });
});

describe('whether an agent may use a tool it is given', () => {
  const two = `name: demo
version: 0.1.0
agents:
  lead:
    config:
      claude:
        model: claude-model
        allowedTools: [Read, mcp__other]
  helper:
    config:
      codex:
        model: codex-model
`;
  const server = { url: 'https://a.example/mcp', headers: { 'X-Key': '${K}' } };
  const set = (agent: string, approval?: 'ask' | 'unattended'): StudioChange => ({
    op: 'setTool',
    agent,
    name: 'search',
    server,
    ...(approval ? { approval } : {}),
  });
  type Config = {
    claude: { allowedTools?: string[] };
    interactions?: { mode?: string };
    mcp?: Record<string, object>;
  };
  const lead = (text: string) =>
    (parse(text) as { agents: { lead: { config: Config } } }).agents.lead.config;
  const run = (text: string, changes: StudioChange[], more: object = {}) =>
    applyChanges(text, changes, { ...ctx, ...more }).text;

  it('allows it beforehand on Claude, which refuses anything else, and keeps what was allowed', () => {
    const c = lead(run(two, [set('lead', 'unattended')]));
    expect(c.claude.allowedTools).toEqual(['Read', 'mcp__other', 'mcp__search']);
    expect(c.interactions).toBeUndefined();
    expect(c.mcp!['search']).toEqual({ type: 'http', ...server });
  });

  it('has Claude ask a person when it has to, which is what it does when nothing is said', () => {
    for (const c of [set('lead', 'ask'), set('lead')]) {
      const out = lead(run(two, [c]));
      expect(out.claude.allowedTools).toEqual(['Read', 'mcp__other']);
      expect(out.interactions).toEqual({ mode: 'ask' });
    }
    // From one to the other, and back.
    const back = lead(run(run(two, [set('lead', 'unattended')]), [set('lead', 'ask')]));
    expect(back.claude.allowedTools).toEqual(['Read', 'mcp__other']);
  });

  it('forgets the permission with the tool, so another of that name starts with none', () => {
    const with_ = run(two, [set('lead', 'unattended')]);
    const out = lead(run(with_, [{ op: 'removeTool', agent: 'lead', name: 'search' }]));
    expect(out.claude.allowedTools).toEqual(['Read', 'mcp__other']);
    expect(out.mcp).toBeUndefined();
  });

  it('is written by the host for the backend, with what was chosen', () => {
    const seen: unknown[] = [];
    const toolEntry = (s: unknown, backend: string, approval: string) => {
      seen.push([backend, approval, s]);
      return { written: backend };
    };
    const text = run(two, [set('helper', 'unattended')], { toolEntry });
    expect(seen).toEqual([
      ['a2a-codex', 'unattended', { kind: 'http', transport: 'http', ...server }],
    ]);
    expect(text).toContain('written: a2a-codex');
  });

  it('follows the catalogue for a tool chosen from it', () => {
    const tool = (approval: 'ask' | 'unattended') => () => ({ name: 'web', entry: {}, approval });
    const use: StudioChange[] = [{ op: 'useTool', agent: 'lead', tool: 'web' }];
    expect(lead(run(two, use, { tool: tool('unattended') })).claude.allowedTools).toContain(
      'mcp__web',
    );
    expect(lead(run(two, use, { tool: tool('ask') })).interactions).toEqual({ mode: 'ask' });
  });
});
