import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { roleChange, roleWord } from '@/lib/roles';
import { apiMock, resetApi } from './api-mock';
import { me } from './fixtures';
import { renderApp } from './render';
import { choose } from './choose';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });
const ago = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

const member = (over: Record<string, unknown> = {}) => ({
  userId: 'u_dana',
  name: 'Dana Okafor',
  email: 'dana@example.com',
  role: 'operator',
  roles: ['operator'],
  createdAt: ago(60 * 24 * 30),
  lastSignInAt: ago(180),
  you: false,
  ...over,
});
const PEOPLE = [
  member({
    userId: 'u_priya',
    name: 'Priya',
    email: 'priya@example.com',
    role: 'admin',
    roles: ['admin'],
    you: true,
  }),
  member(),
  member({
    userId: 'u_jon',
    name: 'Jon',
    email: undefined,
    role: 'viewer',
    roles: ['viewer'],
    lastSignInAt: undefined,
  }),
];

beforeEach(() => {
  resetApi();
  localStorage.clear();
});

describe('role words', () => {
  it('says what a person gains going up and loses going down', () => {
    expect(roleChange('viewer', 'author').gains).toHaveLength(3);
    expect(roleChange('viewer', 'author').loses).toEqual([]);
    expect(roleChange('operator', 'approver').loses).toHaveLength(2);
    expect(roleChange('operator', 'operator')).toEqual({ gains: [], loses: [] });
    expect(roleWord('admin')).toBe('Administrator');
    expect(roleWord('mystery')).toBe('mystery');
  });
});

describe('Manage, People', () => {
  it('lists names and roles, and keeps the ids and dates behind a button', async () => {
    calls().listMembers!.mockResolvedValue(page(PEOPLE));
    renderApp('/settings/people');
    const row = (await screen.findByText('Dana Okafor')).closest('li')!;
    expect(within(row).getByText('Operator')).toBeTruthy();
    expect(screen.getByText('(you)')).toBeTruthy();
    expect(screen.queryByText('u_dana')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('u_dana')).toBeTruthy();
    expect(screen.getByText('Not yet')).toBeTruthy();
    expect(screen.getByText('What each role may do')).toBeTruthy();
    // The menu leads here for an administrator.
    expect(screen.getAllByRole('link', { name: /People/ }).length).toBeGreaterThan(0);
  });

  it('shows no list, and asks for none, to anyone who is not an administrator', async () => {
    (apiMock.me as ReturnType<typeof vi.fn>).mockResolvedValue({ ...me, roles: ['operator'] });
    renderApp('/settings/people');
    expect(await screen.findByText(/Only an administrator can see the people/)).toBeTruthy();
    expect(calls().listMembers).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: /People/ })).toBeNull();
  });

  it('says so when no one has signed in', async () => {
    renderApp('/settings/people');
    expect(await screen.findByText('No one has signed in yet')).toBeTruthy();
  });

  it('changes a role only after saying what the person gains or loses', async () => {
    calls().listMembers!.mockResolvedValue(page(PEOPLE));
    calls().updateMember!.mockResolvedValue(member({ role: 'viewer', roles: ['viewer'] }));
    renderApp('/settings/people');
    await userEvent.click(
      await screen.findByRole('button', { name: 'Change role of Dana Okafor' }),
    );
    const dialog = await screen.findByRole('dialog');
    // Nothing is changed by opening it, and the main button waits for a different role.
    expect(calls().updateMember).not.toHaveBeenCalled();
    expect(
      (within(dialog).getByRole('button', { name: 'Change role' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await choose(userEvent, within(dialog).getByLabelText('Role'), 'viewer');
    expect(within(dialog).getByText(/Dana Okafor will no longer be able to/)).toBeTruthy();
    expect(within(dialog).getByText(/build packs, agents and skills/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make viewer' }));
    await waitFor(() =>
      expect(calls().updateMember).toHaveBeenCalledWith({
        params: { userId: 'u_dana' },
        body: { role: 'viewer' },
      }),
    );
    expect(await screen.findByText('Dana Okafor is now viewer')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('will not let the only administrator be made something else', async () => {
    calls().listMembers!.mockResolvedValue(page(PEOPLE));
    renderApp('/settings/people');
    await userEvent.click(await screen.findByRole('button', { name: 'Change role of Priya' }));
    const dialog = await screen.findByRole('dialog');
    await choose(userEvent, within(dialog).getByLabelText('Role'), 'operator');
    expect(within(dialog).getByText(/the only administrator/)).toBeTruthy();
    expect(
      (within(dialog).getByRole('button', { name: 'Make operator' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('tells the person why a refused change was refused', async () => {
    calls().listMembers!.mockResolvedValue(page(PEOPLE));
    calls().updateMember!.mockRejectedValue(new Error('This is the last administrator'));
    renderApp('/settings/people');
    await userEvent.click(await screen.findByRole('button', { name: 'Change role of Jon' }));
    const dialog = await screen.findByRole('dialog');
    await choose(userEvent, within(dialog).getByLabelText('Role'), 'author');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make author' }));
    expect(await screen.findByText('Could not change the role')).toBeTruthy();
    expect(screen.getByText('This is the last administrator')).toBeTruthy();
  });
});
