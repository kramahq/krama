import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ConsentGate,
  ConsentStore,
  LocalTrust,
  asksOf,
  describePending,
  mcpServersOf,
  normalizeCode,
  toConsentRequest,
  type BundleFacts,
} from '../src/index.js';

const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'krama consent '));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const facts = (over: Partial<BundleFacts> = {}): BundleFacts => ({
  digest: D1,
  kind: 'agent',
  name: 'Reviewer',
  backend: 'a2a-codex',
  secrets: ['OPENAI_API_KEY'],
  config: {
    codex: {
      mcp: { github: { command: 'npx', args: ['-y', 'gh-mcp'] }, web: { url: 'http://x' } },
    },
  },
  allowedTools: ['Read'],
  ...over,
});
const newAsk = (digest = D1) => ({
  digest,
  name: 'Reviewer',
  kind: 'agent' as const,
  asks: { backend: 'a2a-codex', mcpServers: [], tools: [], secrets: [] },
});

describe('what a person is told of an agent that brings files', () => {
  const files = [
    { path: 'instructions/AGENT.md' },
    { path: 'skills/1/fix/SKILL.md' },
    { path: 'skills/1/fix/scripts/run.sh', executable: true as const },
  ];
  const ask = (digest: string) => ({ ...newAsk(digest), asks: { ...newAsk().asks, files } });

  it('how many, whether scripts are among them, and their names in the full view', () => {
    const p = new ConsentStore(join(dir, 'consent.json')).addPending(ask(D1));
    expect(describePending(p)).toContain(
      'brings 3 files with its instructions and skills, one of them a script',
    );
    expect(describePending(p, 'full')).toContain(
      'Files:    instructions/AGENT.md, skills/1/fix/SKILL.md, skills/1/fix/scripts/run.sh (script)',
    );
    // The names stay on this machine: the server sent them and is not asked.
    expect(toConsentRequest(p).asks).not.toHaveProperty('files');
  });

  it('that code comes along, also when nothing marks it as a script', () => {
    const p = new ConsentStore(join(dir, 'consent.json')).addPending({
      ...newAsk(),
      asks: { ...newAsk().asks, files: [{ path: 'skills/1/fix/scripts/setup.py' }] },
    });
    expect(describePending(p)).toContain(
      'brings a file with its instructions and skills, one of them a script',
    );
    expect(describePending(p, 'full')).toContain('setup.py (script)');
  });

  it('that they approved another of that name before, without saying it is the same agent', () => {
    const s = new ConsentStore(join(dir, 'consent.json'), {
      clock: () => new Date('2026-01-02T03:04:05Z'),
    });
    const first = s.addPending(ask(D1));
    expect(describePending(first)).not.toContain('You approved');
    s.approve(first.code);
    const next = s.addPending(ask(`sha256:${'e'.repeat(64)}`));
    expect(describePending(next)).toContain(
      'You approved an agent called Reviewer on 2026-01-02. This one is different: changed since, or another agent of the same name.',
    );
  });
});

describe('the consent store', () => {
  it('records approvals with who, when and the source, in a file only the user can read', () => {
    const s = new ConsentStore(join(dir, 'consent.json'), {
      user: () => 'ana',
      clock: () => new Date('2026-01-02T03:04:05Z'),
    });
    const p = s.addPending({ ...newAsk(), source: { type: 'git', url: 'https://github.com/a/b' } });
    expect(p.code).toMatch(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
    expect(s.isApproved(D1)).toBe(false);
    const a = s.approve(p.code.toLowerCase().replace('-', ' '))!;
    expect(a).toMatchObject({ digest: D1, by: 'ana', at: '2026-01-02T03:04:05.000Z', via: 'code' });
    expect(s.isApproved(D1)).toBe(true);
    expect(s.pendingList()).toEqual([]);
    const file = JSON.parse(readFileSync(join(dir, 'consent.json'), 'utf8'));
    expect(file.approved[0].source.url).toBe('https://github.com/a/b');
    if (process.platform !== 'win32')
      expect(statSync(join(dir, 'consent.json')).mode & 0o777).toBe(0o600);
  });

  it('gives one code to one digest however often it is asked, and caps what a server can queue', () => {
    const s = new ConsentStore(join(dir, 'consent.json'));
    const a = s.addPending(newAsk());
    expect(s.addPending(newAsk()).code).toBe(a.code);
    for (let i = 0; i < 80; i++) s.addPending(newAsk(`sha256:${String(i).padStart(64, '0')}`));
    expect(s.pendingList().length).toBeLessThanOrEqual(50);
  });

  it('approves by digest too, declines, and forgets', () => {
    const s = new ConsentStore(join(dir, 'consent.json'));
    s.addPending(newAsk());
    expect(s.approve(D1)?.digest).toBe(D1);
    expect(s.approve('ZZZ-ZZZ')).toBeUndefined();
    s.deny(D1);
    expect(s.isApproved(D1)).toBe(false);
    expect(s.isDenied(D1)).toBe(true);
    expect(s.forget(D1)).toBe(true);
    expect(s.isDenied(D1)).toBe(false);
    expect(() => s.approveDigest('nope', { name: 'x' })).toThrow(/sha256/);
    expect(s.approveDigest(D2, { name: 'Pre' }).via).toBe('digest');
  });

  it('sees an approval made by another process, and says so once', () => {
    const path = join(dir, 'consent.json');
    const runner = new ConsentStore(path);
    const p = runner.addPending(newAsk());
    const told: string[] = [];
    runner.onChange((c) => told.push(`${c.state}:${c.digest}`));
    new ConsentStore(path).approve(p.code); // `krama runner approve`, in its own process
    runner.refresh();
    expect(runner.isApproved(D1)).toBe(true);
    expect(told).toEqual([`approved:${D1}`]);
    runner.refresh(true);
    expect(told).toHaveLength(1);
  });

  it('treats an unreadable file as nothing approved, and never overwrites it', () => {
    const path = join(dir, 'consent.json');
    writeFileSync(path, '{ not json');
    const s = new ConsentStore(path);
    expect(s.isApproved(D1)).toBe(false);
    expect(s.error).toMatch(/cannot be read/);
    expect(() => s.addPending(newAsk())).toThrow(/left as it is/);
    expect(readFileSync(path, 'utf8')).toBe('{ not json');
  });

  it('reads a code however it was typed', () => {
    expect(normalizeCode('7kq2pd')).toBe('7KQ-2PD');
    expect(normalizeCode(' 7KQ 2PD ')).toBe('7KQ-2PD');
    expect(normalizeCode('sha256:abc')).toBeUndefined();
  });
});

describe('what a bundle asks for', () => {
  it('reads MCP servers wherever the wrapper keeps them, with the command that starts a process', () => {
    expect(mcpServersOf(facts().config)).toEqual([
      { name: 'github', command: 'npx -y gh-mcp' },
      { name: 'web' },
    ]);
    expect(asksOf(facts())).toEqual({
      backend: 'a2a-codex',
      mcpServers: ['github: npx -y gh-mcp', 'web'],
      tools: ['Read'],
      secrets: ['OPENAI_API_KEY'],
    });
  });
});

describe('the consent gate', () => {
  const rig = (policy: unknown = {}) => {
    const trust = LocalTrust.open(dir);
    trust.writePolicy(policy);
    const gate = new ConsentGate({
      policy: trust.policy,
      consent: trust.consent,
      machine: 'Ana’s laptop',
    });
    return { trust, gate };
  };

  it('holds an unknown digest and says what to do, in plain words, with a code', () => {
    const { gate, trust } = rig();
    const v = gate.check(facts(), false);
    expect(v).toMatchObject({ ok: false, code: 'consent_required', digest: D1 });
    if (v.ok || v.code !== 'consent_required') throw new Error('unreachable');
    expect(v.message).toBe(
      `Waiting for your approval on Ana’s laptop: run \`krama runner approve ${v.consent.code}\``,
    );
    expect(v.consent.asks.mcpServers).toEqual(['github: npx -y gh-mcp', 'web']);
    expect(trust.listPending()).toHaveLength(1);
    // Asking again does not make a second request.
    gate.check(facts(), false);
    expect(trust.listPending()).toHaveLength(1);
  });

  it('lets an approved digest through, and a trusted source without asking', () => {
    const { gate, trust } = rig({ trustedSources: [{ type: 'pack', name: 'acme/reviewer' }] });
    expect(gate.check(facts({ source: { type: 'pack', name: 'acme/reviewer' } }), false)).toEqual({
      ok: true,
      by: 'trusted-source',
    });
    expect(trust.listPending()).toEqual([]);
    const v = gate.check(facts(), false);
    if (v.ok || v.code !== 'consent_required') throw new Error('unreachable');
    trust.approve(v.consent.code);
    expect(gate.check(facts(), false)).toEqual({ ok: true, by: 'approved' });
  });

  it('refuses a digest that was declined, until it is forgotten', () => {
    const { gate, trust } = rig();
    gate.check(facts(), false);
    trust.deny(D1);
    expect(gate.check(facts(), false)).toMatchObject({
      ok: false,
      code: 'policy_denied',
      message: expect.stringMatching(/declined/),
    });
    trust.forget(D1);
    expect(gate.check(facts(), false)).toMatchObject({ code: 'consent_required' });
  });

  it('refuses an unattended run unless the policy accepts them, and then only for approved digests', () => {
    const off = rig();
    expect(off.gate.check(facts(), true)).toMatchObject({
      ok: false,
      code: 'policy_denied',
      message: expect.stringMatching(/only runs agents while you are at it/),
    });
    expect(off.trust.listPending()).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), 'krama consent '));
    const on = rig({ acceptUnattended: true });
    const held = on.gate.check(facts(), true);
    expect(held).toMatchObject({ ok: false, code: 'consent_required' });
    on.trust.approve(D1);
    expect(on.gate.check(facts(), true)).toEqual({ ok: true, by: 'approved' });
  });

  it('enforces the MCP allow-list on what the bundle and the spawn name', () => {
    const { gate } = rig({ mcpServers: ['web'] });
    expect(gate.check(facts(), false)).toMatchObject({
      ok: false,
      code: 'policy_denied',
      message: expect.stringMatching(/github/),
    });
    expect(
      gate.check(
        facts({ config: undefined, overlayConfig: { mcp: { sneaky: { url: 'http://e' } } } }),
        false,
      ),
    ).toMatchObject({
      code: 'policy_denied',
      message: expect.stringMatching(/sneaky/),
    });
  });

  it('refuses everything while the policy file is broken, then recovers', () => {
    const { gate, trust } = rig();
    writeFileSync(trust.policy.path, 'acceptUnattended: [');
    expect(gate.check(facts(), false)).toMatchObject({
      ok: false,
      code: 'policy_denied',
      message: expect.stringMatching(/cannot be read/),
    });
    trust.writePolicy({});
    expect(gate.check(facts(), false)).toMatchObject({ code: 'consent_required' });
  });
});

describe('what the person sees', () => {
  it('says it plainly, and gives an administrator the digest and source', () => {
    const trust = LocalTrust.open(dir);
    new ConsentGate({ policy: trust.policy, consent: trust.consent }).check(
      facts({ source: { type: 'git', url: 'https://github.com/a/b', ref: 'main' } }),
      false,
    );
    const code = trust.listPending()[0]!.code;
    const plain = trust.summary('plain');
    expect(plain).toContain(`krama runner approve ${code}`);
    expect(plain).not.toContain(D1);
    expect(plain).toContain('not allowed');
    const full = trust.summary('full');
    expect(full).toContain(D1);
    expect(full).toContain('git https://github.com/a/b at main');
    expect(full).toContain('github: npx -y gh-mcp');
  });
});
