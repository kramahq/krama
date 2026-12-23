import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  applyTextEdits,
  applyToData,
  formatPath,
  parsePath,
  sameJson,
  type EditPath,
  type Json,
  type TextEdit,
} from '../src/index.js';

/** The lines that differ between two texts, after their common start and end are set aside. */
function changed(a: string, b: string): { removed: string[]; added: string[] } {
  const x = a.split('\n');
  const y = b.split('\n');
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  return { removed: x.slice(s, x.length - e), added: y.slice(s, y.length - e) };
}

const HAND = `# A pack someone wrote by hand.
name: notes        # the id
version: 0.3.1
description: >-
  Writes notes
  and reviews them.

orchestrator: lead

# The team
agents:
    lead:
        role: orchestrator
        config:
            agentCard: { name: lead, description: Leads }
            claude:
                model: claude-opus-4-8   # the big one
                systemPromptAppend: |
                    You lead.

                    1. Ask the writer.
                    2. Ask the person.
        subAgents:
            - agent: writer
              hint: 'Writes it'
            - { agent: checker, hint: Checks it }
        x-future-field-unknown-to-the-studio: [keep, me]

    writer:
        config:
            agentCard:
                name: writer
                description: "Writes"
                skills:
                    - { id: write, name: Write, description: Writes notes }
            codex:
                model: "gpt-5.2"
                developerInstructions: You write notes.
        secrets:
            OPENAI_API_KEY: team-openai

    checker:
        external:
            name: checker
            agentCardUrl: https://example.test/card.json
        description: Checks facts
tags: [notes, writing]
`;

const one = (text: string, edit: TextEdit) => {
  const r = applyTextEdits(text, [edit]);
  expect(sameJson(parse(r.text), applyToData(parse(text) as Json, edit))).toBe(true);
  return r;
};

describe('edits on a hand-written pack', () => {
  it('changes a model and nothing else', () => {
    const r = one(HAND, {
      op: 'set',
      path: ['agents', 'lead', 'config', 'claude', 'model'],
      value: 'claude-sonnet-5-5',
    });
    expect(r.exact).toBe(true);
    expect(changed(HAND, r.text)).toEqual({
      removed: ['                model: claude-opus-4-8   # the big one'],
      added: ['                model: claude-sonnet-5-5   # the big one'],
    });
  });

  it('keeps the quoting of the value it replaces', () => {
    const r = one(HAND, {
      op: 'set',
      path: ['agents', 'writer', 'config', 'codex', 'model'],
      value: 'gpt-6',
    });
    expect(changed(HAND, r.text).added).toEqual(['                model: "gpt-6"']);
    const s = one(HAND, {
      op: 'set',
      path: ['agents', 'lead', 'subAgents', 0, 'hint'],
      value: "It's the writer",
    });
    expect(changed(HAND, s.text).added).toEqual(["              hint: 'It''s the writer'"]);
  });

  it('edits one line of a block of instructions', () => {
    const path = ['agents', 'lead', 'config', 'claude', 'systemPromptAppend'];
    const r = one(HAND, {
      op: 'set',
      path,
      value: 'You lead.\n\n1. Ask the writer.\n2. Ask the checker.\n3. Ask the person.\n',
    });
    expect(r.exact).toBe(true);
    expect(changed(HAND, r.text)).toEqual({
      removed: ['                    2. Ask the person.'],
      added: ['                    2. Ask the checker.', '                    3. Ask the person.'],
    });
  });

  it('turns one line of instructions into a block when it grows', () => {
    const r = one(HAND, {
      op: 'set',
      path: ['agents', 'writer', 'config', 'codex', 'developerInstructions'],
      value: 'You write notes.\nKeep them short.\n',
    });
    expect(r.exact).toBe(true);
    expect(changed(HAND, r.text).added).toEqual([
      '                developerInstructions: |',
      '                    You write notes.',
      '                    Keep them short.',
    ]);
  });

  it('adds an agent in the style of the file', () => {
    const r = one(HAND, {
      op: 'set',
      path: ['agents', 'editor'],
      value: { role: 'editor', config: { agentCard: { name: 'editor', description: 'Edits' } } },
    });
    expect(r.exact).toBe(true);
    const d = changed(HAND, r.text);
    expect(d.removed).toEqual([]);
    expect(d.added).toEqual([
      '    editor:',
      '        role: editor',
      '        config:',
      '            agentCard:',
      '                name: editor',
      '                description: Edits',
    ]);
  });

  it('wires an agent to a caller, into a block list and into an inline one', () => {
    const r = one(HAND, {
      op: 'insert',
      path: ['agents', 'lead', 'subAgents'],
      value: { agent: 'editor', hint: 'Edits it' },
    });
    expect(changed(HAND, r.text)).toEqual({
      removed: [],
      added: ['            - agent: editor', '              hint: Edits it'],
    });
    const s = one(HAND, { op: 'insert', path: ['tags'], value: 'new' });
    expect(changed(HAND, s.text).added).toEqual(['tags: [ notes, writing, new ]']);
  });

  it('makes a list that is not there yet', () => {
    const r = one(HAND, {
      op: 'insert',
      path: ['agents', 'writer', 'subAgents'],
      value: { agent: 'checker' },
    });
    expect(changed(HAND, r.text)).toEqual({
      removed: [],
      added: ['        subAgents:', '            - agent: checker'],
    });
  });

  it('removes a key, an item and an agent without touching their neighbours', () => {
    const a = one(HAND, { op: 'remove', path: ['agents', 'lead', 'subAgents', 0] });
    expect(changed(HAND, a.text)).toEqual({
      removed: ['            - agent: writer', "              hint: 'Writes it'"],
      added: [],
    });
    const b = one(HAND, { op: 'remove', path: ['agents', 'writer', 'secrets'] });
    expect(changed(HAND, b.text).removed).toEqual([
      '        secrets:',
      '            OPENAI_API_KEY: team-openai',
    ]);
    const c = one(HAND, { op: 'remove', path: ['agents', 'checker'] });
    expect(c.exact).toBe(true);
    expect(c.text).toContain('x-future-field-unknown-to-the-studio: [keep, me]');
    expect(c.text).toContain('# The team');
  });

  it('leaves an empty mapping behind when the last key goes', () => {
    const r = one(HAND, { op: 'remove', path: ['agents', 'writer', 'secrets', 'OPENAI_API_KEY'] });
    expect(changed(HAND, r.text).added).toEqual(['        secrets: {}']);
  });

  it('renames a key in place and moves a list item', () => {
    const r = one(HAND, { op: 'renameKey', path: ['agents'], from: 'writer', to: 'author' });
    expect(changed(HAND, r.text)).toEqual({ removed: ['    writer:'], added: ['    author:'] });
    const m = one(HAND, { op: 'move', path: ['agents', 'lead', 'subAgents'], from: 1, to: 0 });
    expect(m.exact).toBe(true);
    expect(m.text).toContain(
      "            - { agent: checker, hint: Checks it }\n            - agent: writer\n              hint: 'Writes it'\n",
    );
  });

  it('changes nothing when the edit changes nothing', () => {
    const r = applyTextEdits(HAND, [
      { op: 'set', path: ['version'], value: '0.3.1' },
      { op: 'remove', path: ['agents', 'nobody'] },
    ]);
    expect(r.text).toBe(HAND);
  });

  it('quotes a value that would read as something else', () => {
    const r = one(HAND, { op: 'set', path: ['version'], value: '1.0' });
    expect(changed(HAND, r.text).added).toEqual(['version: "1.0"']);
    const s = one(HAND, { op: 'set', path: ['description'], value: 'a: b # c' });
    expect(parse(s.text).description).toBe('a: b # c');
  });

  it('keeps Windows line endings', () => {
    const crlf = HAND.replace(/\n/g, '\r\n');
    const r = one(crlf, { op: 'set', path: ['agents', 'editor'], value: { role: 'editor' } });
    expect(r.text.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('round-trips a path', () => {
    const p: EditPath = ['agents', 'a', 'subAgents', 0, 'hint'];
    expect(formatPath(p)).toBe('agents.a.subAgents[0].hint');
    expect(parsePath('agents.a.subAgents[0].hint')).toEqual(p);
  });
});

/** Every path to a scalar in a document. */
function leaves(v: Json, path: EditPath = []): { path: EditPath; value: Json }[] {
  if (Array.isArray(v)) return v.flatMap((x, i) => leaves(x, [...path, i]));
  if (v && typeof v === 'object')
    return Object.entries(v).flatMap(([k, x]) => leaves(x, [...path, k]));
  return [{ path, value: v }];
}

const packs = process.env.KRAMA_PACKS_DIR ?? resolve(__dirname, '../../../../krama-packs');

describe.runIf(existsSync(packs))('the example packs', () => {
  for (const name of ['deck', 'tech-debt', 'sdlc', 'aws-aidlc']) {
    const text = existsSync(join(packs, name, 'krama-pack.yaml'))
      ? readFileSync(join(packs, name, 'krama-pack.yaml'), 'utf8')
      : '';
    it.runIf(text)(`${name}: every value can be changed alone`, () => {
      const data = parse(text) as Json;
      // Every value when asked for (KRAMA_SMOKE=1); a spread of them in the default run, which stays fast.
      const all = leaves(data);
      const every = process.env.KRAMA_SMOKE ? 1 : 11;
      for (const leaf of all.filter((_, i) => i % every === 0)) {
        const value: Json =
          typeof leaf.value === 'string'
            ? leaf.value.includes('\n')
              ? leaf.value.replace(/\n/, ' (edited)\n')
              : `${leaf.value} edited`
            : typeof leaf.value === 'number'
              ? leaf.value + 1
              : typeof leaf.value === 'boolean'
                ? !leaf.value
                : 'x';
        const r = applyTextEdits(text, [{ op: 'set', path: leaf.path, value }]);
        const where = formatPath(leaf.path);
        expect(r.exact, where).toBe(true);
        const d = changed(text, r.text);
        expect(d.removed.length, where).toBe(1);
        expect(d.added.length, where).toBe(1);
        // And back again gives the file as it was.
        const back = applyTextEdits(r.text, [{ op: 'set', path: leaf.path, value: leaf.value }]);
        expect(back.text === text, where).toBe(true);
      }
    });

    it.runIf(text)(`${name}: adding and removing an agent gives the file back`, () => {
      const data = parse(text) as { orchestrator: string };
      const added = applyTextEdits(text, [
        {
          op: 'set',
          path: ['agents', 'fact-checker'],
          value: {
            role: 'checker',
            config: { agentCard: { name: 'c', description: 'Checks\nfacts' } },
          },
        },
        {
          op: 'insert',
          path: ['agents', data.orchestrator, 'subAgents'],
          value: { agent: 'fact-checker', hint: 'Check it' },
        },
      ]);
      expect(added.exact).toBe(true);
      const list = (parse(added.text) as { agents: Record<string, { subAgents: unknown[] }> })
        .agents[data.orchestrator]!.subAgents;
      const removed = applyTextEdits(added.text, [
        { op: 'remove', path: ['agents', data.orchestrator, 'subAgents', list.length - 1] },
        { op: 'remove', path: ['agents', 'fact-checker'] },
      ]);
      expect(removed.exact).toBe(true);
      expect(removed.text).toBe(text);
    });
  }
});
