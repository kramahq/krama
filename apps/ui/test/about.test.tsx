import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BackendDescriptor } from '@kramahq/contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { partsOf } from '@/pages/about';
import { apiMock, resetApi } from './api-mock';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;

const backend = (id: string, label: string, version: string, over: object = {}) =>
  ({
    id,
    label,
    origin: 'builtin',
    package: {
      name: id,
      version,
      includes: { '@a2a-wrapper/core': '3.7.0', 'a2a-mcp-skillmap': '1.0.1' },
    },
    ...over,
  }) as unknown as BackendDescriptor;
const two = [backend('a2a-claude', 'Claude', '1.6.0'), backend('a2a-codex', 'Codex', '2.5.0')];

beforeEach(() => {
  resetApi();
  localStorage.clear();
  calls().listBackends = vi.fn().mockResolvedValue({ items: two, total: 2 });
});

describe('About Krama', () => {
  it('says which version runs, and the version of each wrapper and of what they share', async () => {
    renderApp('/about');
    expect(await screen.findByRole('heading', { name: 'About Krama' })).toBeTruthy();
    // The version of the test server.
    expect(await screen.findByText('test')).toBeTruthy();
    const claude = (await screen.findByText('Claude')).closest('li')!;
    expect(within(claude).getByText('1.6.0')).toBeTruthy();
    expect(within(claude).getByRole('link', { name: 'a2a-claude' }).getAttribute('href')).toBe(
      'https://github.com/shashikanth-gs/a2a-wrapper/tree/main/a2a-claude',
    );
    // Shared by all of them, so said once.
    const bridge = screen.getByText('Lets one agent call another').closest('li')!;
    expect(within(bridge).getByText('1.0.1')).toBeTruthy();
    expect(screen.getAllByText('@a2a-wrapper/core')).toHaveLength(1);
    expect(
      screen.getByRole('link', { name: 'Contributions are open' }).getAttribute('href'),
    ).toMatch(/CONTRIBUTING\.md$/);
  });

  it('lists a shared package once for each version, and a wrapper an operator added', () => {
    const own = backend('a2a-mine', 'Mine', '0.1.0', {
      origin: 'user',
      package: { name: 'a2a-mine', minVersion: '0.1.0', docs: 'https://mine.example' },
    });
    const older = backend('a2a-old', 'Old', '1.0.0', {
      package: { name: 'a2a-old', version: '1.0.0', includes: { '@a2a-wrapper/core': '3.6.0' } },
    });
    const { agents, shared } = partsOf([...two, older, own]);
    expect(agents.at(-1)).toMatchObject({ version: '0.1.0', href: 'https://mine.example' });
    expect(shared.map((s) => `${s.name}@${s.version}`)).toEqual([
      '@a2a-wrapper/core@3.7.0',
      'a2a-mcp-skillmap@1.0.1',
      '@a2a-wrapper/core@3.6.0',
    ]);
  });

  it('is reached from the account menu, which names the project and not a person', async () => {
    renderApp('/');
    await userEvent.click(await screen.findByRole('button', { name: 'Your account' }));
    const href = async (name: string) =>
      (await screen.findByRole('link', { name })).getAttribute('href');
    expect(await href('krama.allsrc.dev')).toBe('https://krama.allsrc.dev');
    expect(await href('GitHub')).toBe('https://github.com/kramahq/krama');
    expect(screen.queryByText(/Shashi/)).toBeNull();
    await userEvent.click(screen.getByRole('link', { name: 'About Krama' }));
    expect(await screen.findByRole('heading', { name: 'About Krama' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'GitHub', hidden: false })).toBeTruthy();
  });

  it('says so when the versions did not load', async () => {
    calls().listBackends = vi.fn().mockRejectedValue(new Error('The server is away'));
    renderApp('/about');
    expect(await screen.findByText('The versions did not load')).toBeTruthy();
    expect(screen.getByText('The server is away')).toBeTruthy();
  });
});
