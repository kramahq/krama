import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, resetApi } from './api-mock';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

const backend = (id: string, label: string, modes: unknown[]) => ({
  id,
  label,
  auth: { default: 'subscriptionLogin', modes },
});
const BACKENDS = [
  backend('a2a-claude', 'Claude', [
    { mode: 'subscriptionLogin', description: 'login', env: [] },
    { mode: 'apiKey', description: 'key', env: ['ANTHROPIC_API_KEY'] },
    {
      mode: 'cloudCredential',
      description: 'cloud',
      env: ['AWS_REGION', 'AWS_ACCESS_KEY_ID'],
    },
  ]),
  backend('a2a-codex', 'OpenAI Codex', [
    { mode: 'apiKey', description: 'key', env: ['OPENAI_API_KEY'] },
  ]),
];

const secret = (over: Record<string, unknown> = {}) => ({
  name: 'ANTHROPIC_API_KEY',
  kind: 'apiKey',
  description: '',
  provider: 'a2a-claude',
  env: 'ANTHROPIC_API_KEY',
  location: 'internal',
  createdBy: 'u_priya',
  createdAt: minutesAgo(600),
  updatedBy: 'u_priya',
  updatedAt: minutesAgo(600),
  lastUsedAt: minutesAgo(120),
  ...over,
});

beforeEach(() => {
  resetApi();
  localStorage.clear();
  (apiMock.api as Spies).listBackends!.mockResolvedValue(page(BACKENDS));
});

describe('Settings → Credentials', () => {
  it('shows an end user a plain list, and keeps the detail behind a button', async () => {
    calls().listOrgSecrets!.mockResolvedValue(page([secret()]));
    renderApp('/settings/credentials');
    const row = (await screen.findByText('Claude API key')).closest('li')!;
    expect(within(row).getByText('Set')).toBeTruthy();
    expect(within(row).getByText(/last used 2 hr\. ago|last used 2 hours ago/)).toBeTruthy();
    // The variable name, who set it and where it is kept are for administrators, one click away.
    expect(screen.queryByText('ANTHROPIC_API_KEY')).toBeNull();
    expect(screen.queryByText('Krama (encrypted)')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getAllByText('ANTHROPIC_API_KEY').length).toBeGreaterThan(0);
    expect(screen.getByText('Krama (encrypted)')).toBeTruthy();
    expect(screen.getByText(/Where keys are kept/)).toBeTruthy();
    // The menu leads here, under Settings.
    expect(screen.getAllByRole('link', { name: /Credentials/ }).length).toBeGreaterThan(0);
  });

  it('adds a key with one plain form: the provider is picked, the variable name is not typed', async () => {
    calls().createOrgSecret!.mockResolvedValue(secret());
    renderApp('/settings/credentials');
    await userEvent.click((await screen.findAllByRole('button', { name: /Add a key/ }))[0]!);
    const form = screen.getByRole('button', { name: 'Save key' }).closest('form')!;
    const choose = within(form).getByLabelText('What is it for?') as HTMLSelectElement;
    expect([...choose.options].map((o) => o.text)).toEqual([
      'Claude API key',
      'Claude cloud credentials',
      'OpenAI Codex API key',
      'Something else',
    ]);
    // A subscription login is never offered: hosted agents cannot use one.
    expect(screen.queryByText(/subscription/i)).toBeNull();
    const field = within(form).getByLabelText('Key') as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(screen.getByRole('button', { name: 'Save key' })).toHaveProperty('disabled', true);
    await userEvent.type(field, 'sk-ant-test-123');
    await userEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(calls().createOrgSecret).toHaveBeenCalledTimes(1));
    expect(calls().createOrgSecret).toHaveBeenCalledWith({
      body: {
        name: 'ANTHROPIC_API_KEY',
        kind: 'apiKey',
        env: 'ANTHROPIC_API_KEY',
        provider: 'a2a-claude',
        value: 'sk-ant-test-123',
      },
    });
    // The value is not left on the screen.
    await waitFor(() => expect(screen.queryByText('sk-ant-test-123')).toBeNull());
  });

  it('adds a credential that is several variables as one secret each', async () => {
    calls().createOrgSecret!.mockResolvedValue(secret());
    renderApp('/settings/credentials');
    await userEvent.click((await screen.findAllByRole('button', { name: /Add a key/ }))[0]!);
    await userEvent.selectOptions(
      screen.getByLabelText('What is it for?'),
      'Claude cloud credentials',
    );
    await userEvent.type(screen.getByLabelText('AWS_REGION'), 'eu-west-1');
    await userEvent.type(screen.getByLabelText('AWS_ACCESS_KEY_ID'), 'AKIAEXAMPLE');
    await userEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(calls().createOrgSecret).toHaveBeenCalledTimes(2));
    expect(
      calls().createOrgSecret!.mock.calls.map(
        (c) => (c[0] as { body: { name: string } }).body.name,
      ),
    ).toEqual(['AWS_REGION', 'AWS_ACCESS_KEY_ID']);
  });

  it('replaces and removes a key, asking before it removes', async () => {
    calls().listOrgSecrets!.mockResolvedValue(page([secret()]));
    calls().updateOrgSecret!.mockResolvedValue(secret());
    renderApp('/settings/credentials');
    const row = (await screen.findByText('Claude API key')).closest('li')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Replace' }));
    await userEvent.type(within(row).getByLabelText('New key'), 'sk-new-456');
    await userEvent.click(within(row).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls().updateOrgSecret).toHaveBeenCalled());
    expect(calls().updateOrgSecret).toHaveBeenCalledWith({
      params: { name: 'ANTHROPIC_API_KEY' },
      body: { value: 'sk-new-456' },
    });
    await userEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    expect(calls().deleteOrgSecret).not.toHaveBeenCalled();
    await userEvent.click(within(row).getByRole('button', { name: 'Remove it' }));
    await waitFor(() =>
      expect(calls().deleteOrgSecret).toHaveBeenCalledWith({
        params: { name: 'ANTHROPIC_API_KEY' },
      }),
    );
  });

  it('says what to do when there are no keys yet', async () => {
    renderApp('/settings/credentials');
    expect(await screen.findByText('No keys yet')).toBeTruthy();
    expect(screen.getByText(/subscription login only works on your own machine/)).toBeTruthy();
  });
});
