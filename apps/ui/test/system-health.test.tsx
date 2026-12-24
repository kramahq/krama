import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AgentHealth, BackendDescriptor, MachineHealth, Pack } from '@kramahq/contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { machineSummary, neededAgents, readiness } from '../src/lib/system-health';
import { INITIAL_TARGET } from '../src/lib/placement';
import { apiMock, resetApi } from './api-mock';
import { packs } from './fixtures';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

const calls = () => apiMock.api as Record<string, ReturnType<typeof vi.fn>>;
const page = <T,>(items: T[]) => ({ items, total: items.length });

const agent = (over: Partial<AgentHealth> = {}): AgentHealth => ({
  backend: 'a2a-claude',
  label: 'Claude',
  state: 'ready',
  summary: 'Installed and signed in',
  checks: [
    {
      id: 'wrapper',
      label: "Krama's connection to Claude",
      state: 'ok',
      detail: 'a2a-claude 1.2.0',
    },
    { id: 'sign-in', label: 'Sign-in', state: 'ok', detail: 'Signed in' },
  ],
  checkedAt: new Date().toISOString(),
  ...over,
});
const signedOut = agent({
  state: 'needs_sign_in',
  summary: 'Installed, but not signed in',
  checks: [
    {
      id: 'wrapper',
      label: "Krama's connection to Claude",
      state: 'ok',
      detail: 'a2a-claude 1.2.0',
    },
    {
      id: 'sign-in',
      label: 'Sign-in',
      state: 'problem',
      detail: 'Not signed in on this machine',
      fix: 'Sign in to Claude Code on this machine.',
      command: 'claude auth login',
    },
  ],
});
const copilot = agent({
  backend: 'a2a-copilot',
  label: 'GitHub Copilot',
  state: 'first_use',
  summary: 'Krama installs it the first time a run needs it',
  checks: [{ id: 'wrapper', label: "Krama's connection to GitHub Copilot", state: 'pending' }],
});
const machine = (over: Partial<MachineHealth> = {}): MachineHealth => ({
  id: 'rnr_server',
  name: 'This server',
  kind: 'server',
  os: 'macOS (arm64)',
  online: true,
  canCheck: true,
  canInstall: true,
  agents: [signedOut, copilot],
  ...over,
});

beforeEach(() => {
  resetApi();
  localStorage.clear();
});

describe('System health', () => {
  it('shows each agent of each machine with its state, and what to do about one that is not ready', async () => {
    const user = userEvent.setup();
    calls().getSystemHealth!.mockResolvedValue({
      machines: [
        machine(),
        machine({
          id: 'rnr_studio',
          name: 'studio',
          kind: 'connected',
          mine: true,
          canInstall: false,
          agents: [agent()],
        }),
      ],
    });
    renderApp('/health');
    const server = await screen.findByRole('region', { name: 'This server' });
    expect(
      within(server).getByText('0 of 2 agents ready, 1 needs something from you'),
    ).toBeTruthy();
    expect(within(server).getByText('Needs sign-in')).toBeTruthy();
    expect(within(server).getByText('Installs when needed')).toBeTruthy();

    await user.click(within(server).getByRole('button', { name: 'What to do' }));
    expect(within(server).getByText('Sign in to Claude Code on this machine.')).toBeTruthy();
    expect(within(server).getByLabelText('Command for Claude: Sign-in').textContent).toBe(
      'claude auth login',
    );

    const other = screen.getByRole('region', { name: 'studio' });
    expect(within(other).getByText('The agent is ready')).toBeTruthy();
    expect(within(other).getByText('Ready')).toBeTruthy();
    expect(within(other).queryByRole('button', { name: /Install/ })).toBeNull();
  });

  it('looks at a machine again, and puts the answer in its place', async () => {
    const user = userEvent.setup();
    calls().getSystemHealth!.mockResolvedValue({ machines: [machine({ agents: [signedOut] })] });
    calls().checkSystemHealth!.mockResolvedValue(machine({ agents: [agent()] }));
    renderApp('/health');
    await user.click(await screen.findByRole('button', { name: 'Check This server again' }));
    expect(await screen.findByText('Ready')).toBeTruthy();
    expect(screen.queryByText('Needs sign-in')).toBeNull();
    expect(calls().checkSystemHealth).toHaveBeenCalledWith({ body: { machineId: 'rnr_server' } });
  });

  it('installs an agent now for an administrator, and says so while it runs', async () => {
    const user = userEvent.setup();
    let done!: (m: MachineHealth) => void;
    calls().getSystemHealth!.mockResolvedValue({ machines: [machine({ agents: [copilot] })] });
    calls().checkSystemHealth!.mockReturnValue(new Promise((r) => (done = r)));
    renderApp('/health');
    await user.click(await screen.findByRole('button', { name: 'Install GitHub Copilot now' }));
    expect(await screen.findByText('Installing')).toBeTruthy();
    expect(calls().checkSystemHealth).toHaveBeenCalledWith({
      body: { machineId: 'rnr_server', backend: 'a2a-copilot', install: true },
    });
    done(
      machine({
        agents: [{ ...copilot, state: 'ready', summary: 'Installed and signed in', checks: [] }],
      }),
    );
    expect(await screen.findByText('Ready')).toBeTruthy();
  });

  it('keeps what it knew and says why when a machine cannot be asked', async () => {
    const user = userEvent.setup();
    calls().getSystemHealth!.mockResolvedValue({ machines: [machine({ agents: [signedOut] })] });
    calls().checkSystemHealth!.mockRejectedValue(new Error('This machine is offline.'));
    renderApp('/health');
    await user.click(await screen.findByRole('button', { name: 'Check This server again' }));
    expect(await screen.findByText('This machine is offline.')).toBeTruthy();
    expect(screen.getByText('Needs sign-in')).toBeTruthy();
  });

  it('shows an offline machine without guessing, and an empty page with the way to connect one', async () => {
    calls().getSystemHealth!.mockResolvedValue({
      machines: [
        machine({
          id: 'rnr_l',
          name: 'laptop',
          kind: 'connected',
          online: false,
          canCheck: false,
          canInstall: false,
          agents: [],
        }),
      ],
    });
    const { unmount } = renderApp('/health');
    const laptop = await screen.findByRole('region', { name: 'laptop' });
    expect(within(laptop).getByText('Offline')).toBeTruthy();
    expect(within(laptop).getByText(/Start Krama on it to see/)).toBeTruthy();
    expect(within(laptop).queryByRole('button')).toBeNull();
    unmount();

    calls().getSystemHealth!.mockResolvedValue({ machines: [] });
    renderApp('/health');
    expect(await screen.findByText('No machines to look at')).toBeTruthy();
  });

  it('shows someone who may not see the details only whether each agent is ready', async () => {
    const plain = { ...signedOut };
    delete plain.checks;
    calls().getSystemHealth!.mockResolvedValue({
      machines: [machine({ canInstall: false, agents: [plain] })],
    });
    renderApp('/health');
    expect(await screen.findByText('Needs sign-in')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'What to do' })).toBeNull();
  });

  it('is in the menu', async () => {
    renderApp('/');
    expect((await screen.findAllByRole('link', { name: 'System health' })).length).toBeGreaterThan(
      0,
    );
  });
});

const claude = {
  id: 'a2a-claude',
  label: 'Claude',
  providerKey: 'claude',
  mapping: { model: 'model' },
  auth: {
    default: 'subscriptionLogin',
    modes: [
      { mode: 'subscriptionLogin', env: [], options: [] },
      { mode: 'apiKey', env: ['ANTHROPIC_API_KEY'], options: ['apiKeyEnv'] },
    ],
  },
} as unknown as BackendDescriptor;
const pack = (config: Record<string, unknown> = { claude: { model: 'opus' } }) =>
  ({
    ...packs[0],
    orchestrator: 'lead',
    agents: { lead: { config, subAgents: [{ agent: 'helper' }] }, helper: { config } },
  }) as unknown as Pack;

describe('whether a run could go ahead', () => {
  const needed = neededAgents(pack(), [claude], []);
  const at = (state: AgentHealth['state'], over: Partial<MachineHealth> = {}) =>
    machine({ agents: [agent({ state })], ...over });

  it('names each kind of agent once, and knows one that brings its own key', () => {
    expect(needed).toEqual([{ backend: 'a2a-claude', label: 'Claude', ownCredential: false }]);
    expect(neededAgents(pack({ claude: { apiKeyEnv: 'K' } }), [claude], [])[0]!.ownCredential).toBe(
      true,
    );
  });

  it('is stopped by a missing sign-in or a problem, and not by an install or something unsure', () => {
    const blocked = (s: AgentHealth['state']) =>
      readiness(needed, [at(s)], INITIAL_TARGET, false)[0]!.blocked;
    expect(blocked('ready')).toBe(false);
    expect(blocked('first_use')).toBe(false);
    expect(blocked('unknown')).toBe(false);
    expect(blocked('needs_sign_in')).toBe(true);
    expect(blocked('problem')).toBe(true);
    const own = [{ ...needed[0]!, ownCredential: true }];
    expect(readiness(own, [at('needs_sign_in')], INITIAL_TARGET, false)[0]!.blocked).toBe(false);
  });

  it('goes by the best machine the run can use, or the one that was chosen', () => {
    const mine = at('ready', { id: 'rnr_mine', kind: 'connected', mine: true });
    const theirs = at('ready', { id: 'rnr_theirs', kind: 'connected', mine: false });
    const server = at('needs_sign_in');
    expect(readiness(needed, [server, mine], INITIAL_TARGET, false)[0]!.machine.id).toBe(
      'rnr_mine',
    );
    expect(readiness(needed, [server, theirs], INITIAL_TARGET, false)[0]!.blocked).toBe(true);
    const laptop = { runOn: 'laptop' as const, machineId: 'rnr_mine', agents: {} };
    expect(readiness(needed, [server, { ...mine, online: false }], laptop, false)).toEqual([]);
    expect(readiness(needed, [server], { runOn: 'hosted', agents: {} }, true)).toEqual([]);
  });

  it('counts the agents of a machine in a sentence', () => {
    expect(machineSummary(at('ready'))).toBe('The agent is ready');
    expect(machineSummary({ agents: [agent(), agent()] })).toBe('All 2 agents are ready');
    expect(machineSummary({ agents: [agent(), copilot] })).toBe('1 of 2 agents ready');
  });

  it('warns on the form before a run that would stop, and says where to fix it', async () => {
    (apiMock.packs as Record<string, ReturnType<typeof vi.fn>>).list!.mockResolvedValue(
      page([pack()]),
    );
    calls().listBackends!.mockResolvedValue(page([claude]));
    calls().getSystemHealth!.mockResolvedValue({ machines: [machine()] });
    renderApp('/runs/new');
    expect(await screen.findByText('Claude is not ready, so this run would stop')).toBeTruthy();
    expect(screen.getByText('Claude on this server: installed, but not signed in.')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'See what is missing' });
    expect(link.getAttribute('href')).toBe('/health?agent=a2a-claude');
    await waitFor(() => expect(screen.getByText('Agents it needs')).toBeTruthy());
  });

  it('says nothing on the form when everything is there', async () => {
    (apiMock.packs as Record<string, ReturnType<typeof vi.fn>>).list!.mockResolvedValue(
      page([pack()]),
    );
    calls().listBackends!.mockResolvedValue(page([claude]));
    calls().getSystemHealth!.mockResolvedValue({ machines: [at('ready')] });
    renderApp('/runs/new');
    expect(await screen.findByText('Agents it needs')).toBeTruthy();
    expect(screen.queryByText(/would stop/)).toBeNull();
  });
});
