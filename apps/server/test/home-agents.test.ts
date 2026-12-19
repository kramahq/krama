/**
 * The agents of the git home as things to update and remove, with the git home and the packs faked (fast; the flows over
 * real git are in `agent-home-followups.test.ts`). Which packs use an agent and whether each pins its newest commit,
 * what is moved in one step and what is not, and why a removal is refused, in words.
 */
import type { OrgId } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { homeAgentId, type PackAgentEntry } from '../src/agents/catalogue.js';
import { HomeAgents } from '../src/git-home/agents.js';
import type { GitHome, HomeAgentFiles } from '../src/git-home/service.js';
import type { StudioService } from '../src/studio/service.js';

const ORG = 'org_fakeHome' as OrgId;
const URL = 'https://git.acme.example/acme/home.git';
const OLD = '1'.repeat(40);
const NEW = '2'.repeat(40);
const agent: HomeAgentFiles = {
  repository: 'main',
  url: URL,
  dir: 'agents/checker/a2a-claude',
  sha: NEW,
  name: 'checker',
  backend: 'a2a-claude',
  config: {},
};
const id = homeAgentId(URL, agent.dir);
const config = { agentCard: { name: 'checker', description: 'Checks.' }, claude: {} };

const use = (where: 'studio' | 'installed', pack: string, ref: string): PackAgentEntry => ({
  where,
  pack,
  agent: 'checker',
  kind: 'git',
  source: `${URL}@${ref}#${agent.dir}`,
});

function make(uses: PackAgentEntry[], o: { runs?: number } = {}) {
  const saved: { pack: string; ref: string }[] = [];
  const home = {
    agents: async () => [agent],
    lastChange: async (_r: string, _d: string, ref: string) => ref,
    readDir: async () => ({
      sha: NEW,
      files: [{ path: 'config.json', bytes: Buffer.from(JSON.stringify(config)) }],
    }),
    diff: async (_r: string, _d: string, from: string, to: string) => ({
      from,
      to,
      files: [{ path: `${agent.dir}/config.json`, status: 'modified' as const }],
      patch: '-old\n+new\n',
      truncated: false,
    }),
  } as unknown as GitHome;
  const studio = {
    change: async (pack: string, req: { changes: { ref?: string }[] }) => {
      saved.push({ pack, ref: req.changes[0]!.ref! });
      return { saved: { id: 'save-1' } };
    },
  } as unknown as StudioService;
  const agents = new HomeAgents({
    home: async () => home,
    uses: async () => uses,
    pool: async () => [],
    installed: async () => [],
    activeRuns: async () => o.runs ?? 0,
    studio: async () => studio,
    backends: () => [],
  });
  return { agents, saved };
}
const who = {
  person: { name: 'Art', email: 'art@example.com' },
  actor: { type: 'user' as const, id: 'u_art' },
};

describe('the agents of the git home', () => {
  it('says which packs use an agent, at which commit, and whether an update is available', async () => {
    const { agents } = make([
      use('studio', 'newsroom', OLD),
      use('studio', 'legal', NEW),
      use('installed', 'ops', OLD),
      // Another agent of another repository is not this one.
      { ...use('studio', 'other', OLD), source: `https://elsewhere.example/r.git@${OLD}#x` },
    ]);
    const a = await agents.get(ORG, id);
    expect(a.uses).toEqual([
      {
        where: 'studio',
        pack: 'newsroom',
        agent: 'checker',
        ref: OLD,
        behind: true,
        canUpdate: true,
      },
      {
        where: 'studio',
        pack: 'legal',
        agent: 'checker',
        ref: NEW,
        behind: false,
        canUpdate: true,
      },
      {
        where: 'installed',
        pack: 'ops',
        agent: 'checker',
        ref: OLD,
        behind: true,
        canUpdate: false,
      },
    ]);
    expect(a.source).toBe(`${URL}@${NEW}#${agent.dir}`);
    expect(a.removeBlocked).toMatch(
      /still used by the pack newsroom \(as checker\), the pack legal \(as checker\), the installed pack ops/,
    );
  });

  it('moves the Studio packs that are behind in one step, and says why an installed pack is not moved', async () => {
    const { agents, saved } = make([use('studio', 'newsroom', OLD), use('installed', 'ops', OLD)]);
    const preview = await agents.update(ORG, id, { preview: true }, who);
    expect(preview.updated).toEqual([{ pack: 'newsroom', agent: 'checker', from: OLD, to: NEW }]);
    expect(preview.skipped).toEqual([
      expect.objectContaining({ pack: 'ops', reason: expect.stringMatching(/installed pack/) }),
    ]);
    expect(preview.diffs).toHaveLength(1);
    expect(saved).toEqual([]);
    const done = await agents.update(ORG, id, {}, who);
    expect(saved).toEqual([{ pack: 'newsroom', ref: NEW }]);
    expect(done.updated[0]!.saved).toBe('save-1');
  });

  it('refuses to remove an agent that a pack or a run still uses, saying which', async () => {
    const { agents } = make([use('installed', 'ops', NEW)], { runs: 2 });
    await expect(agents.remove(ORG, id, who)).rejects.toThrow(
      /the installed pack ops \(as checker\); 2 runs going on now/,
    );
    await expect(agents.get(ORG, 'h-000000000000')).rejects.toThrow(/no agent h-000000000000/);
  });
});
