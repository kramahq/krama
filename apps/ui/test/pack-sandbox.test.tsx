import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PackSandboxCard } from '@/components/pack-sandbox';
import { ToastProvider } from '@/components/ui/toast';
import { apiMock, resetApi } from './api-mock';
import { isOn } from './choose';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;
const view = (setting: string, canChange = true) => ({
  packId: 'pack_sdlc',
  setting,
  canChange,
  resolves: [
    { where: 'this_server', sandboxed: setting !== 'off', reason: 'Because of the setting.' },
  ],
});
const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <PackSandboxCard packId="pack_sdlc" />
      </ToastProvider>
    </QueryClientProvider>,
  );
/** The choices are behind one button; the line beside it says the current one. */
const open = async () =>
  userEvent.click(await screen.findByRole('button', { name: /^(Change the|Show the) sandbox/ }));
const option = (name: RegExp) => screen.findByRole('radio', { name });

beforeEach(() => {
  resetApi();
  calls().getPackSandbox!.mockResolvedValue(view('auto'));
  calls().setPackSandbox!.mockImplementation(async (a: { body: { setting: string } }) =>
    view(a.body.setting),
  );
});

describe('the sandbox choice on the pack page', () => {
  it('says the current choice in one line, with nothing to choose until it is opened', async () => {
    show();
    expect(await screen.findByText('Automatic (recommended)')).toBeTruthy();
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
  });

  it('keeps the warning on show while the sandbox is off', async () => {
    calls().getPackSandbox!.mockResolvedValue(view('off'));
    show();
    expect(await screen.findByText(/your logins like you can/)).toBeTruthy();
  });

  it('offers three choices, automatic first', async () => {
    show();
    await open();
    expect(isOn(await option(/Automatic \(recommended\)/))).toBe(true);
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(screen.queryByText(/your logins like you can/)).toBeNull();
  });

  it('asks with a plain warning before it turns the sandbox off', async () => {
    show();
    await open();
    await userEvent.click(await option(/^Off/));
    expect(screen.getByRole('alert').textContent).toContain('your logins like you can');
    expect(calls().setPackSandbox).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Turn the sandbox off' }));
    await waitFor(() =>
      expect(calls().setPackSandbox).toHaveBeenCalledWith({
        params: { id: 'pack_sdlc' },
        body: { setting: 'off' },
      }),
    );
  });

  it('turns it on without asking', async () => {
    show();
    await open();
    await userEvent.click(await option(/^On/));
    await waitFor(() =>
      expect(calls().setPackSandbox).toHaveBeenCalledWith({
        params: { id: 'pack_sdlc' },
        body: { setting: 'on' },
      }),
    );
  });

  it('is read-only for somebody who is not an administrator', async () => {
    calls().getPackSandbox!.mockResolvedValue(view('on', false));
    show();
    await open();
    await option(/^On/);
    for (const r of screen.getAllByRole('radio')) expect(r).toHaveProperty('disabled', true);
    expect(screen.getByText('An administrator can change this.')).toBeTruthy();
  });

  it('keeps what it means in each place behind a disclosure', async () => {
    show();
    await open();
    const summary = await screen.findByText('What this means where agents run');
    expect(summary.closest('details')?.open).toBe(false);
  });
});
