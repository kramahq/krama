import type { AgentHealth, CheckMachine, MachineHealth } from '@kramahq/contract';
import type { MockState } from './state.js';

/** A machine whose agents are in every state the System health page has. */
export function serverHealth(at = new Date().toISOString()): AgentHealth[] {
  const wrapper = (label: string) => `Krama's connection to ${label}`;
  return [
    {
      backend: 'a2a-claude',
      label: 'Claude',
      state: 'ready',
      summary: 'Installed and signed in',
      checks: [
        { id: 'wrapper', label: wrapper('Claude'), state: 'ok', detail: 'a2a-claude 1.3.0' },
        {
          id: 'program',
          label: 'Claude Code',
          state: 'ok',
          detail: '2.1.337, comes with the connection above',
        },
        { id: 'sign-in', label: 'Sign-in', state: 'ok', detail: 'Signed in' },
      ],
      checkedAt: at,
    },
    {
      backend: 'a2a-codex',
      label: 'Codex',
      state: 'needs_sign_in',
      summary: 'Installed, but not signed in',
      checks: [
        { id: 'wrapper', label: wrapper('Codex'), state: 'ok', detail: 'a2a-codex 2.2.3' },
        {
          id: 'program',
          label: 'Codex',
          state: 'ok',
          detail: '0.174.0, comes with the connection above',
        },
        {
          id: 'sign-in',
          label: 'Sign-in',
          state: 'problem',
          detail: 'Not signed in on this machine',
          fix: 'Sign in to Codex on this machine, or add an OPENAI_API_KEY under Credentials.',
          command: 'codex login',
        },
      ],
      checkedAt: at,
    },
    {
      backend: 'a2a-copilot',
      label: 'GitHub Copilot',
      state: 'first_use',
      summary: 'Krama installs it the first time a run needs it. That takes a minute or so, once',
      checks: [
        {
          id: 'wrapper',
          label: wrapper('GitHub Copilot'),
          state: 'pending',
          detail: 'Krama installs a2a-copilot by itself the first time an agent needs it',
        },
        {
          id: 'sign-in',
          label: 'Sign-in',
          state: 'pending',
          detail: 'Checked once the connection is installed',
        },
      ],
      checkedAt: at,
    },
    {
      backend: 'a2a-opencode',
      label: 'OpenCode',
      state: 'problem',
      summary: 'Nothing answers at http://localhost:4096',
      checks: [
        { id: 'wrapper', label: wrapper('OpenCode'), state: 'ok', detail: 'a2a-opencode 2.2.3' },
        {
          id: 'server',
          label: 'A running OpenCode server',
          state: 'problem',
          detail: 'Nothing answers at http://localhost:4096',
          fix: 'Install OpenCode and start its server on that machine.',
          command: 'opencode serve',
        },
        {
          id: 'sign-in',
          label: 'Sign-in',
          state: 'unknown',
          detail: 'Krama cannot tell whether OpenCode is signed in',
        },
      ],
      checkedAt: at,
    },
  ];
}

/** The server's machine, then the connected ones with what they reported when they attached. */
export function machinesHealth(s: Pick<MockState, 'health' | 'runners'>): MachineHealth[] {
  return [
    {
      id: 'rnr_server',
      name: 'This server',
      kind: 'server',
      os: 'macOS (arm64)',
      online: true,
      canCheck: true,
      canInstall: true,
      agents: s.health,
    },
    ...s.runners
      .filter((r) => r.kind === 'client' && r.status === 'active')
      .map((r): MachineHealth => ({
        id: r.id,
        name: r.name,
        kind: 'connected',
        ...(r.ownerName ? { ownerName: r.ownerName } : {}),
        mine: r.ownerId === 'u_priya',
        ...(r.os ? { os: r.os } : {}),
        online: r.connected,
        ...(!r.connected && r.lastSeenAt ? { lastSeenAt: r.lastSeenAt } : {}),
        canCheck: r.connected,
        canInstall: false,
        agents: r.connected ? s.health.map((a) => ({ ...a })) : [],
      })),
  ];
}

/** A check finds what it found before, later; an install leaves the agent there and not signed in. */
export function checkServerHealth(s: Pick<MockState, 'health'>, req: CheckMachine): void {
  const at = new Date().toISOString();
  s.health = s.health.map((a) => {
    if (req.backend && a.backend !== req.backend) return a;
    if (!req.install) return { ...a, checkedAt: at };
    return {
      ...a,
      state: 'needs_sign_in',
      summary: 'Installed, but not signed in',
      checks: (a.checks ?? []).map((c) =>
        c.id === 'wrapper'
          ? { ...c, state: 'ok', detail: `${a.backend}, just installed` }
          : c.id === 'sign-in'
            ? { ...c, state: 'problem', detail: 'Not signed in on this machine' }
            : c,
      ),
      checkedAt: at,
    };
  });
}
