import type { BackendAuth } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import {
  decidePlacement,
  mergeRequests,
  targetOf,
  type PlacementAgent,
  type PlacementInput,
  type PlacementRunner,
} from '../../src/index.js';

const claudeAuth: BackendAuth = {
  default: 'subscriptionLogin',
  modes: [
    { mode: 'subscriptionLogin', description: 'login', env: [], options: [], confirmed: true },
    { mode: 'apiKey', description: 'key', env: ['K'], options: [], confirmed: true },
  ],
};
const geminiAuth: BackendAuth = {
  default: 'apiKey',
  modes: [{ mode: 'apiKey', description: 'key', env: ['G'], options: [], confirmed: true }],
};

const agent = (id: string, o: Partial<PlacementAgent> = {}): PlacementAgent => ({
  id,
  name: id,
  backend: { id: 'a2a-claude', auth: claudeAuth },
  target: 'auto',
  calls: [],
  ...o,
});
const runner = (id: string, o: Partial<PlacementRunner> = {}): PlacementRunner => ({
  id,
  name: id,
  kind: 'client',
  ownerId: 'usr_me',
  connected: true,
  backends: [
    { id: 'a2a-claude', installed: true, signedIn: true },
    { id: 'a2a-gemini', installed: true, signedIn: true },
  ],
  labels: ['laptop'],
  ...o,
});
const input = (o: Partial<PlacementInput> = {}): PlacementInput => ({
  agents: [agent('a')],
  runners: [runner('laptop')],
  caller: { userId: 'usr_me' },
  policy: { hosted: { allowed: true, auto: true } },
  ...o,
});
const placed = (o: Partial<PlacementInput>, id = 'a') => {
  const r = decidePlacement(input(o));
  if (!r.ok) throw new Error(JSON.stringify(r.refusals));
  return r.agents[id]!;
};
const refused = (o: Partial<PlacementInput>) => {
  const r = decidePlacement(input(o));
  if (r.ok) throw new Error('expected a refusal');
  return r.refusals;
};

describe('targetOf', () => {
  it('takes the most specific wish of the first layer that has one', () => {
    const run = { agents: { w: 'hosted' as const } };
    const pack = { orchestrator: 'hosted' as const, default: { runner: 'r' } };
    expect(targetOf('w', false, [run, pack])).toBe('hosted');
    expect(targetOf('o', true, [run, pack])).toBe('hosted');
    expect(targetOf('x', false, [run, pack])).toEqual({ runner: 'r' });
    // A run-wide choice beats what the pack says for its orchestrator.
    expect(targetOf('o', true, [{ default: { labels: ['laptop'] } }, pack])).toEqual({
      labels: ['laptop'],
    });
    expect(targetOf('x', false, [undefined, undefined])).toBe('auto');
  });
  it('merges layers for the record', () => {
    expect(
      mergeRequests([{ default: 'hosted' }, { default: 'auto', agents: { a: 'hosted' } }]),
    ).toEqual({ default: 'hosted', agents: { a: 'hosted' } });
  });
});

describe('credential rule', () => {
  it('refuses hosted for a subscription login, naming the agent', () => {
    const [r] = refused({ agents: [agent('coder', { target: 'hosted' })] });
    expect(r!.message).toContain('coder');
    expect(r!.message).toContain('API key');
  });
  it('allows hosted for an agent that states an API key', () => {
    expect(placed({ agents: [agent('a', { target: 'hosted', mode: 'apiKey' })] }).where).toEqual({
      type: 'hosted',
    });
  });
  it('refuses a mode the backend does not offer', () => {
    const [r] = refused({ agents: [agent('a', { mode: 'cloudCredential' })] });
    expect(r!.message).toContain('does not support');
  });
});

describe('a machine whose agent tools are not there yet', () => {
  const at = (b: Partial<PlacementRunner['backends'][number]>) =>
    runner('laptop', {
      backends: [{ id: 'a2a-claude', installed: false, signedIn: 'unknown', ...b }],
    });

  it('is used when Krama installs them at first use, and says that this start takes longer', () => {
    const p = placed({ runners: [at({ onDemand: true })] });
    expect(p.where).toMatchObject({ type: 'runner', runnerId: 'laptop' });
    expect(p.warnings?.join(' ')).toContain('the first time an agent needs it');
  });
  it('is refused when nothing would install them', () => {
    expect(refused({ runners: [at({})] })[0]!.message).toContain('is not installed on');
  });
  it('is refused when nobody is signed in there, unless the agent brings its own credential', () => {
    const out = at({ installed: true, signedIn: false });
    expect(refused({ runners: [out] })[0]!.message).toMatch(/not signed in.*System health/);
    expect(
      placed({ runners: [out], agents: [agent('a', { ownCredential: true })] }).where,
    ).toMatchObject({ runnerId: 'laptop' });
  });
});

describe('a refusal that a sign-in would lift', () => {
  const at = (signedIn: boolean, installed = true) =>
    runner('laptop', { backends: [{ id: 'a2a-claude', installed, signedIn }] });
  const then = (r: PlacementRunner) => {
    const o = decidePlacement(input({ runners: [r] }));
    return o.ok ? 'placed' : o.ifSignedIn?.['a']?.where;
  };
  it('says where the agents would run then, and nothing when something else is in the way too', () => {
    expect(then(at(true))).toBe('placed');
    expect(then(at(false))).toMatchObject({ type: 'runner', runnerId: 'laptop' });
    expect(then(at(false, false))).toBeUndefined();
  });
});

describe('runner checks', () => {
  it('refuses hosted when the organisation does not allow it, with the reason', () => {
    const [r] = refused({
      agents: [agent('a', { target: 'hosted', mode: 'apiKey' })],
      policy: { hosted: { allowed: false, auto: false, refusal: 'The sandbox quota is used up.' } },
    });
    expect(r!.message).toContain('sandbox quota');
  });
  it("keeps a personal runner to its owner's runs unless it is shared", () => {
    const other = runner('theirs', { ownerId: 'usr_other' });
    const [r] = refused({ runners: [other] });
    expect(r!.detail).toContain('belongs to someone else');
    expect(
      placed({
        agents: [agent('a', { mode: 'apiKey' })],
        runners: [{ ...other, shared: true }],
        policy: { hosted: { allowed: false, auto: false } },
      }).where,
    ).toMatchObject({ runnerId: 'theirs' });
  });
  it("never runs someone else's agent on a shared runner with its owner's subscription login", () => {
    const shared = runner('theirs', { ownerId: 'usr_other', shared: true });
    // No authMode: the backend's default, its local login, is meant.
    const [r] = refused({ runners: [shared] });
    expect(r!.detail).toContain("owner's subscription login");
    expect(r!.detail).toContain('authMode to apiKey');
    const [stated] = refused({
      agents: [agent('a', { mode: 'subscriptionLogin' })],
      runners: [shared],
    });
    expect(stated!.detail).toContain("owner's subscription login");
    // The owner's own runs still use it.
    expect(placed({ runners: [shared], caller: { userId: 'usr_other' } }).where).toMatchObject({
      runnerId: 'theirs',
    });
  });
  it('names a runner that was asked for and is someone else', () => {
    const [r] = refused({
      agents: [agent('a', { target: { runner: 'theirs' } })],
      runners: [runner('theirs', { ownerId: 'usr_other' })],
    });
    expect(r!.message).toContain('belongs to someone else');
  });
  it('needs the backend installed', () => {
    const [r] = refused({ runners: [runner('laptop', { backends: [] })] });
    expect(r!.detail).toContain('not installed');
  });
  it('needs a login to be signed in, warns when that is unknown, and does not ask a key to be', () => {
    const no = runner('l', { backends: [{ id: 'a2a-claude', installed: true, signedIn: false }] });
    expect(refused({ runners: [no] })[0]!.detail).toContain('not signed in');
    const unknown = runner('l', {
      backends: [{ id: 'a2a-claude', installed: true, signedIn: 'unknown' }],
    });
    expect(placed({ runners: [unknown] }).warnings[0]).toContain('could not say');
    expect(
      placed({ agents: [agent('a', { mode: 'apiKey', target: { runner: 'l' } })], runners: [no] })
        .where,
    ).toMatchObject({ runnerId: 'l' });
  });
  it('never chooses a disconnected runner or one made for another run', () => {
    expect(refused({ runners: [runner('l', { connected: false })] })[0]!.detail).toContain(
      'not connected',
    );
    expect(
      refused({ runId: 'run_1', runners: [runner('l', { runId: 'run_2' })] })[0]!.detail,
    ).toContain('another run');
  });
  it('never chooses a runner that is updating or too old, and says so', () => {
    expect(refused({ runners: [runner('l', { updating: true })] })[0]!.detail).toContain(
      'is updating',
    );
  });
  it('respects the organisation allow-list and runner capacity', () => {
    expect(
      refused({
        runners: [runner('l')],
        policy: { hosted: { allowed: false, auto: false }, allowedRunners: ['x'] },
      })[0]!.detail,
    ).toContain('allows');
    expect(
      refused({ runners: [runner('l', { capacity: { maxAgents: 1, runningAgents: 1 } })] })[0]!
        .detail,
    ).toContain('as many agents');
  });
  it('finds a runner by id or by labels', () => {
    const runners = [
      runner('one', { labels: ['gpu'] }),
      runner('two', { labels: ['laptop', 'gpu'] }),
    ];
    expect(
      placed({ agents: [agent('a', { target: { runner: 'one' } })], runners }).where,
    ).toMatchObject({ runnerId: 'one' });
    expect(
      placed({ agents: [agent('a', { target: { labels: ['laptop', 'gpu'] } })], runners }).where,
    ).toMatchObject({ runnerId: 'two' });
    expect(
      refused({ agents: [agent('a', { target: { runner: 'nope' } })], runners })[0]!.message,
    ).toContain('not one of the runners');
    expect(
      refused({ agents: [agent('a', { target: { labels: ['tpu'] } })], runners })[0]!.message,
    ).toContain('tpu');
  });
});

describe("the server's own runner on a shared server", () => {
  const server = runner('srv', { kind: 'inprocess', ownerId: undefined, labels: [] });
  const noHosted = { hosted: { allowed: false, auto: false } };

  it("runs a subscription agent on one person's install, as before", () => {
    expect(placed({ runners: [server], policy: noHosted }).where).toMatchObject({
      runnerId: 'srv',
    });
  });

  it('refuses a subscription agent there, by default or stated, for every backend with a login', () => {
    const shared = { ...noHosted, sharedServer: true };
    expect(refused({ runners: [server], policy: shared })[0]!.detail).toContain(
      'not used on a shared server',
    );
    const codex = agent('a', {
      mode: 'subscriptionLogin',
      backend: { id: 'a2a-codex', auth: claudeAuth },
    });
    expect(refused({ agents: [codex], runners: [server], policy: shared })[0]!.detail).toContain(
      'not used on a shared server',
    );
  });

  it("takes an agent with a key there, and a subscription agent goes to the caller's own machine", () => {
    const shared = { ...noHosted, sharedServer: true };
    expect(
      placed({ agents: [agent('a', { mode: 'apiKey' })], runners: [server], policy: shared }).where,
    ).toMatchObject({ runnerId: 'srv' });
    expect(placed({ runners: [server, runner('mine')], policy: shared }).where).toMatchObject({
      runnerId: 'mine',
    });
  });
});

describe('automatic placement', () => {
  it("puts a subscription agent on the owner's connected machine", () => {
    const p = placed({
      runners: [runner('theirs', { ownerId: 'usr_other', shared: true }), runner('mine')],
    });
    expect(p.where).toMatchObject({ runnerId: 'mine' });
    expect(p.reason).toContain('subscription');
  });
  it('puts an agent with an organisation credential hosted, else on a machine', () => {
    const gem = agent('g', { backend: { id: 'a2a-gemini', auth: geminiAuth } });
    expect(placed({ agents: [gem] }, 'g').where).toEqual({ type: 'hosted' });
    expect(
      placed({ agents: [gem], policy: { hosted: { allowed: false, auto: false } } }, 'g').where,
    ).toMatchObject({ runnerId: 'laptop' });
    expect(
      placed({ agents: [gem], policy: { hosted: { allowed: true, auto: false } } }, 'g').where,
    ).toMatchObject({ runnerId: 'laptop' });
  });
  it('prefers a machine to hosted when the install says so', () => {
    const gem = agent('g', { backend: { id: 'a2a-gemini', auth: geminiAuth } });
    expect(
      placed(
        { agents: [gem], policy: { hosted: { allowed: true, auto: true }, preferClient: true } },
        'g',
      ).where,
    ).toMatchObject({ runnerId: 'laptop' });
  });
  it('falls back to the in-process runner, after the owner machine', () => {
    const inproc = runner('inproc', { kind: 'inprocess', ownerId: undefined });
    expect(placed({ runners: [inproc, runner('mine')] }).where).toMatchObject({ runnerId: 'mine' });
    expect(placed({ runners: [inproc] }).where).toMatchObject({ runnerId: 'inproc' });
  });
  it('says what to do when a subscription agent has no machine', () => {
    const [r] = refused({ runners: [] });
    expect(r!.message).toContain('your own machine');
  });
});

describe('agents that call each other', () => {
  const tree = (extra: Partial<PlacementAgent> = {}) => [
    agent('lead', { calls: ['coder'], ...extra }),
    agent('coder'),
  ];
  it('keeps them together on the runner both can use', () => {
    const r = decidePlacement(input({ agents: tree() }));
    expect(r.ok && r.agents['lead']!.where).toEqual(r.ok && r.agents['coder']!.where);
    expect(r.ok && r.agents['coder']!.reason).toContain('Kept together with lead');
  });
  it('refuses, naming both, when one is hosted and the other needs the laptop', () => {
    const lead = agent('lead', {
      calls: ['coder'],
      target: 'hosted',
      mode: 'apiKey',
    });
    const [r] = refused({ agents: [lead, agent('coder')] });
    expect(r!.reason).toBe('cannot_share');
    expect(r!.agents).toEqual(['lead', 'coder']);
    expect(r!.message).toContain('lead and coder call each other directly');
  });
  describe('when calls between runners are relayed', () => {
    const relaying = { hosted: { allowed: true, auto: true, relay: true } };
    const lead = agent('lead', { calls: ['coder'], target: 'hosted', mode: 'apiKey' });

    it('places each where it runs best and says the call is relayed, on both ends', () => {
      const r = decidePlacement(input({ agents: [lead, agent('coder')], policy: relaying }));
      if (!r.ok) throw new Error(JSON.stringify(r.refusals));
      expect(r.agents['lead']!.where).toEqual({ type: 'hosted' });
      expect(r.agents['coder']!.where).toMatchObject({ runnerId: 'laptop' });
      expect(r.agents['lead']!.reason).toContain(
        'Its calls to coder (on laptop) are relayed through Krama',
      );
      expect(r.agents['coder']!.reason).toContain(
        "It is called by lead (in a hosted sandbox) through Krama's relay",
      );
    });

    it('needs the relay on the caller’s side only: an older runner can still be called', () => {
      const old = runner('laptop', { relay: false });
      const r = decidePlacement(
        input({ agents: [lead, agent('coder')], runners: [old], policy: relaying }),
      );
      expect(r.ok).toBe(true);
    });

    it('keeps the refusal when the caller’s runner cannot ask for the relay, and names it', () => {
      // The caller is on the laptop, the callee is hosted, and the laptop's runner is an older one.
      const caller = agent('lead', { calls: ['writer'], target: { runner: 'laptop' } });
      const writer = agent('writer', {
        target: 'hosted',
        backend: { id: 'a2a-gemini', auth: geminiAuth },
      });
      const [r] = refused({ agents: [caller, writer], policy: relaying });
      expect(r!.reason).toBe('cannot_share');
      expect(r!.message).toContain('laptop cannot ask for that yet and needs an update');
      expect(r!.detail).toContain('lead would call writer from laptop');
      // The same run on a runner that relays is placed.
      const ok = decidePlacement(
        input({
          agents: [caller, writer],
          runners: [runner('laptop', { relay: true })],
          policy: relaying,
        }),
      );
      expect(ok.ok && ok.agents['lead']!.reason).toContain('relayed through Krama');
    });

    it('still keeps agents on one runner when one can take them all', () => {
      const r = decidePlacement(
        input({
          agents: [agent('lead', { calls: ['coder'], mode: 'apiKey' }), agent('coder')],
          runners: [runner('laptop', { relay: true })],
          policy: relaying,
        }),
      );
      if (!r.ok) throw new Error('refused');
      expect(r.agents['lead']!.where).toMatchObject({ runnerId: 'laptop' });
      expect(r.agents['lead']!.reason).toContain('Kept together with coder');
      expect(r.agents['lead']!.reason).not.toContain('relayed');
    });

    it('relays only what crosses: two agents on the laptop stay beside each other', () => {
      const three = [
        agent('lead', { calls: ['coder', 'reviewer'], target: 'hosted', mode: 'apiKey' }),
        agent('coder', { calls: ['reviewer'] }),
        agent('reviewer'),
      ];
      const r = decidePlacement(input({ agents: three, policy: relaying }));
      if (!r.ok) throw new Error(JSON.stringify(r.refusals));
      expect(r.agents['lead']!.reason).toContain('coder (on laptop), reviewer (on laptop)');
      expect(r.agents['coder']!.reason).toContain('Kept together with reviewer');
      expect(r.agents['coder']!.reason).not.toContain('Its calls to');
    });
  });
  it('moves an automatic caller to where its callee must be', () => {
    const lead = agent('lead', { calls: ['coder'], mode: 'apiKey' });
    const r = decidePlacement(input({ agents: [lead, agent('coder')] }));
    expect(r.ok && r.agents['lead']!.where).toMatchObject({ runnerId: 'laptop' });
  });
  it('does not tie agents together when nobody calls anybody (relay delegation)', () => {
    const lead = agent('lead', { target: 'hosted', mode: 'apiKey' });
    const r = decidePlacement(input({ agents: [lead, agent('coder')] }));
    expect(r.ok && r.agents['lead']!.where).toEqual({ type: 'hosted' });
    expect(r.ok && r.agents['coder']!.where).toMatchObject({ runnerId: 'laptop' });
  });
  it('reports every refusal at once', () => {
    const r = refused({ agents: [agent('a'), agent('b')], runners: [] });
    expect(r.map((x) => x.agents[0])).toEqual(['a', 'b']);
  });
});

describe('runners that are away', () => {
  it('says when only an offline runner stands in the way', () => {
    const r = decidePlacement(input({ runners: [runner('l', { connected: false })] }));
    expect(!r.ok && r.runnerOffline).toBe(true);
  });
  it('does not, when the runner would not do anyway', () => {
    const r = decidePlacement(
      input({ runners: [runner('l', { connected: false, backends: [] })] }),
    );
    expect(!r.ok && r.runnerOffline).toBe(false);
    expect(!decidePlacement(input({ runners: [] })).ok).toBe(true);
  });
});

describe('an agent with instruction or skill files', () => {
  const a = agent('a', { files: true });
  const server = runner('server', { kind: 'inprocess', ownerId: undefined });

  it('goes to a machine that can receive them, or to the server, which has them', () => {
    const where = (runners: PlacementRunner[]) => placed({ agents: [a], runners }).where;
    expect(where([runner('old'), runner('new', { files: true })])).toMatchObject({
      runnerId: 'new',
    });
    expect(where([runner('old'), server])).toMatchObject({ runnerId: 'server' });
  });

  it('is refused before the run starts when no machine can, with what to do', () => {
    const r = refused({ agents: [a], policy: { hosted: { allowed: false, auto: false } } });
    expect(r[0]!.message).toContain('the runner on laptop is too old to receive them');
    expect(r[0]!.message).toContain('npm i -g kramahq@latest');
  });

  it('does not concern an agent without files', () => {
    expect(placed({ agents: [agent('a')] }).where).toMatchObject({ runnerId: 'laptop' });
  });
});
