import { describe, expect, it } from 'vitest';
import {
  findSecrets,
  newRecordId,
  parseRecord,
  serializeRecord,
  validateHeader,
  type MemoryHeader,
} from '../src/index.js';

const base =
  '---\nid: mem_1\nkind: lesson\nsummary: Use pnpm.\nstatus: active\n---\n\n# Use pnpm\n\nBecause.\n';

function codes(text: string): string[] {
  return parseRecord('a.md', text).problems.map((p) => p.code);
}

describe('parseRecord', () => {
  it('reads a record and takes the title from the first heading', () => {
    const { record, problems } = parseRecord('projects/x/a.md', base);
    expect(problems).toEqual([]);
    expect(record?.title).toBe('Use pnpm');
    expect(record?.body).toBe('# Use pnpm\n\nBecause.\n');
    expect(record?.header.id).toBe('mem_1');
  });

  it('falls back to the summary and ignores headings in code fences', () => {
    const t = '---\nid: a\nkind: k\nsummary: Sum.\nstatus: active\n---\n```\n# not a title\n```\n';
    expect(parseRecord('a.md', t).record?.title).toBe('Sum.');
  });

  it('handles CRLF and a BOM', () => {
    const t = '\uFEFF' + base.replace(/\n/g, '\r\n');
    const { record, problems } = parseRecord('a.md', t);
    expect(problems).toEqual([]);
    expect(record?.body).toBe('# Use pnpm\n\nBecause.\n');
  });

  it('reports no_header', () => {
    expect(codes('# just text\n')).toEqual(['no_header']);
    expect(codes('---\nid: a\n')).toEqual(['no_header']);
  });

  it('reports bad_yaml', () => {
    expect(codes('---\nid: [unclosed\n---\n')).toEqual(['bad_yaml']);
    expect(codes('---\n- a\n- b\n---\n')).toEqual(['bad_yaml']);
  });

  it('reports missing and empty required fields', () => {
    expect(codes('---\nid: a\n---\n')).toEqual(['missing_field', 'missing_field', 'missing_field']);
    expect(codes('---\n---\n')).toHaveLength(4);
    expect(codes('---\nid: " "\nkind: k\nsummary: s\nstatus: active\n---\n')).toEqual([
      'missing_field',
    ]);
  });

  it('reports wrong types for known fields', () => {
    const h = (extra: string) => `---\nid: a\nkind: k\nsummary: s\nstatus: active\n${extra}\n---\n`;
    expect(codes(h('tags: nope'))).toEqual(['bad_field']);
    expect(codes(h('tags: [1, 2]'))).toEqual(['bad_field', 'bad_field']);
    expect(codes(h('applies_to: [a]'))).toEqual(['bad_field']);
    expect(codes(h('applies_to: {tool: 3}'))).toEqual(['bad_field']);
    expect(codes(h('trust: maybe'))).toEqual(['bad_field']);
    expect(codes('---\nid: a\nkind: k\nsummary: s\nstatus: done\n---\n')).toEqual(['bad_field']);
    expect(codes('---\nid: 12\nkind: k\nsummary: s\nstatus: active\n---\n')).toEqual(['bad_field']);
  });

  it('reports a secret without echoing it, and returns no record', () => {
    const secret = 'ghp_' + 'a1B2c3D4e5'.repeat(4);
    const { record, problems } = parseRecord('a.md', base + `\ntoken ${secret}\n`);
    expect(record).toBeUndefined();
    expect(problems.map((p) => p.code)).toEqual(['secret']);
    expect(JSON.stringify(problems)).not.toContain(secret);
  });

  it('keeps unknown fields', () => {
    const t =
      '---\nid: a\nkind: custom-kind\nsummary: s\nstatus: active\nzeta: 1\nalpha: {x: [1]}\n---\n';
    const { record } = parseRecord('a.md', t);
    expect(record?.header.zeta).toBe(1);
    expect(record?.header.kind).toBe('custom-kind');
    expect(Object.keys(record!.header)).toEqual([
      'id',
      'kind',
      'summary',
      'status',
      'zeta',
      'alpha',
    ]);
  });
});

describe('serializeRecord', () => {
  const header: MemoryHeader = {
    zeta: 1,
    status: 'active',
    summary: 'A long summary '.repeat(20).trim(),
    confirmed: '2026-01-02',
    kind: 'fact',
    applies_to: { tool: 'git' },
    id: 'mem_2',
    tags: ['a', 'b'],
    trust: 'untrusted',
    source: { run: 'run_1', evidence: ['x'] },
    alpha: { nested: true },
  };

  it('writes a stable field order with unknown fields last', () => {
    const text = serializeRecord(header, '# T\n\nBody');
    const keys = text
      .split('---')[1]!
      .split('\n')
      .filter((l) => /^[a-z_]+:/.test(l))
      .map((l) => l.split(':')[0]);
    expect(keys).toEqual([
      'id',
      'kind',
      'summary',
      'status',
      'tags',
      'applies_to',
      'trust',
      'source',
      'confirmed',
      'zeta',
      'alpha',
    ]);
    expect(text.endsWith('Body\n')).toBe(true);
    expect(text).not.toContain('\r');
    expect(text.endsWith('\n\n')).toBe(false);
  });

  it('round-trips, including unknown fields and their order', () => {
    const body = '# T\n\nBody line\n';
    const { record, problems } = parseRecord('a.md', serializeRecord(header, body));
    expect(problems).toEqual([]);
    expect(record?.header).toEqual(header);
    expect(record?.body).toBe(body);
    expect(Object.keys(record!.header).slice(-2)).toEqual(['zeta', 'alpha']);
    expect(serializeRecord(record!.header, record!.body)).toBe(serializeRecord(header, body));
  });

  it('round-trips an empty body and normalises line endings', () => {
    const min: MemoryHeader = { id: 'a', kind: 'k', summary: 's', status: 'proposed' };
    expect(parseRecord('a.md', serializeRecord(min, '')).record?.body).toBe('');
    expect(serializeRecord(min, 'a\r\nb\n\n\n')).toMatch(/\na\nb\n$/);
  });
});

describe('validateHeader', () => {
  it('lists problems and accepts unknown fields', () => {
    expect(
      validateHeader({ id: 'a', kind: 'k', summary: 's', status: 'active', extra: 1 }),
    ).toEqual([]);
    expect(validateHeader({}).length).toBe(4);
    expect(validateHeader(null).length).toBe(1);
  });
});

describe('findSecrets', () => {
  it('finds obvious credentials', () => {
    expect(findSecrets('-----BEGIN RSA PRIVATE KEY-----\nabc')).toHaveLength(1);
    expect(findSecrets('key sk-ant-' + 'abcDEF123456'.repeat(3))).toHaveLength(1);
    expect(findSecrets('ghp_' + 'a1B2c3D4e5'.repeat(4))).toHaveLength(1);
    expect(findSecrets('xoxb-1234567890-abcdefghij')).toHaveLength(1);
    expect(findSecrets('id AKIAIOSFODNN7EXAMPLE')).toHaveLength(1);
    expect(findSecrets('password: Tr0ub4dor3xyz')).toHaveLength(1);
    expect(findSecrets('OPENAI_API_KEY="abc123def456ghi"')).toHaveLength(1);
    expect(findSecrets('api_key=9f8e7d6c5b4a')).toHaveLength(1);
  });

  it('does not echo what it found', () => {
    const out = findSecrets('password: Tr0ub4dor3xyz').join(' ');
    expect(out).not.toContain('Tr0ub4dor3xyz');
  });

  it('ignores placeholders and prose', () => {
    expect(findSecrets('api_key: <your-key>')).toEqual([]);
    expect(findSecrets('token=${TOKEN}')).toEqual([]);
    expect(findSecrets('password: {{ secret }}')).toEqual([]);
    expect(findSecrets('API_KEY=$API_KEY')).toEqual([]);
    expect(findSecrets('password: required')).toEqual([]);
    expect(findSecrets('Set the token: yourtoken123')).toEqual([]);
    expect(findSecrets('Use sk- prefixed keys; ghp_ tokens are PATs.')).toEqual([]);
  });
});

describe('newRecordId', () => {
  it('is prefixed, well formed and sorts by time', async () => {
    const a = newRecordId();
    expect(a).toMatch(/^mem_[0-9A-HJKMNP-TV-Z]{26}$/);
    await new Promise((r) => setTimeout(r, 3));
    const b = newRecordId();
    expect(a < b).toBe(true);
    expect(newRecordId()).not.toBe(newRecordId());
  });
});
