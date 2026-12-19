import { act, render, screen, within } from '@testing-library/react';
import { useEffect } from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider, useToast, UNDO_MS, type Undoable } from '@/components/ui/toast';
import { hideForUndo, releaseHidden, useHidden } from '@/lib/pending-removals';

/** The harness hands over the toast's own `undoable`, once it has rendered. */
let offer: (u: Undoable) => void = () => {};
function Harness() {
  const toast = useToast();
  useEffect(() => {
    offer = toast.undoable;
  }, [toast]);
  return (
    <>
      <button onClick={() => toast.ok('Saved')}>plain</button>
      <input aria-label="note" />
    </>
  );
}
const setup = () =>
  render(
    <ToastProvider>
      <Harness />
    </ToastProvider>,
  );
const spies = () => ({ undo: vi.fn(), commit: vi.fn() });
const offered = (s: ReturnType<typeof spies>, title = 'Schedule deleted') =>
  act(() => offer({ title, detail: 'Nightly check', undo: s.undo, commit: s.commit }));

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => vi.useRealTimers());

describe('the undo toast', () => {
  it('says what was done, offers Undo, and is a polite live region', () => {
    setup();
    offered(spies());
    const region = screen.getByRole('region', { name: 'Notifications' });
    expect(region.getAttribute('aria-live')).toBe('polite');
    const t = within(region).getByRole('status');
    expect(within(t).getByText('Schedule deleted')).toBeTruthy();
    expect(within(t).getByText('Nightly check')).toBeTruthy();
    expect(within(t).getByRole('button', { name: 'Undo' })).toBeTruthy();
    expect(within(t).getByText('Press Undo to take it back.')).toBeTruthy();
  });

  it('Undo runs the inverse, never the held action, and says Undone', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const s = spies();
    setup();
    offered(s);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(s.undo).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Undone')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS * 2));
    expect(s.commit).not.toHaveBeenCalled();
  });

  it('does the held action when the time is up without an Undo', async () => {
    const s = spies();
    setup();
    offered(s);
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS - 100));
    expect(s.commit).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(s.commit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('does the held action at once when the toast is dismissed', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const s = spies();
    setup();
    offered(s);
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(s.commit).toHaveBeenCalledTimes(1);
    expect(s.undo).not.toHaveBeenCalled();
  });

  it('waits while the pointer or the keyboard is on the toast', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const s = spies();
    setup();
    offered(s);
    const card = screen.getByRole('status');
    await user.hover(card);
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS * 3));
    expect(s.commit).not.toHaveBeenCalled();
    await user.unhover(card);
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS + 100));
    expect(s.commit).toHaveBeenCalledTimes(1);

    const t = spies();
    offered(t, 'Pack removed');
    await user.tab(); // the Undo button of the toast is the only thing after the page's own controls
    await user.tab();
    await user.tab();
    const undo = screen.getByRole('button', { name: 'Undo' });
    act(() => undo.focus());
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS * 3));
    expect(t.commit).not.toHaveBeenCalled();
    act(() => undo.blur());
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS + 100));
    expect(t.commit).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+Z takes back the latest, but not while someone is typing', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const a = spies();
    const b = spies();
    setup();
    offered(a, 'First');
    offered(b, 'Second');
    await user.click(screen.getByLabelText('note'));
    await user.keyboard('{Control>}z{/Control}');
    expect(b.undo).not.toHaveBeenCalled();
    await user.click(document.body);
    await user.keyboard('{Control>}z{/Control}');
    expect(b.undo).toHaveBeenCalledTimes(1);
    expect(a.undo).not.toHaveBeenCalled();
  });

  it('does a held action that newer toasts push out, instead of losing it', async () => {
    const s = spies();
    setup();
    offered(s);
    for (let i = 0; i < 4; i++) act(() => offer({ title: `Other ${i}`, undo: vi.fn() }));
    expect(s.commit).toHaveBeenCalledTimes(1);
  });

  it('says so when the Undo itself fails, and does not also do the held action', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const s = spies();
    s.undo.mockRejectedValue(new Error('The server is not reachable'));
    setup();
    offered(s);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Could not undo it');
    expect(screen.getByText('The server is not reachable')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS * 2));
    expect(s.commit).not.toHaveBeenCalled();
  });

  it('leaves an ordinary toast without Undo', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    setup();
    await user.click(screen.getByRole('button', { name: 'plain' }));
    expect(screen.getByText('Saved')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.queryByText('Saved')).toBeNull();
  });
});

describe('things held for Undo', () => {
  it('are left out of lists until they are released', () => {
    function List() {
      const gone = useHidden('thing');
      return <p data-testid="ids">{['a', 'b'].filter((i) => !gone(i)).join(',')}</p>;
    }
    render(<List />);
    const ids = () => screen.getByTestId('ids').textContent;
    expect(ids()).toBe('a,b');
    act(() => hideForUndo('thing', 'a'));
    expect(ids()).toBe('b');
    act(() => releaseHidden('thing', 'a'));
    expect(ids()).toBe('a,b');
  });
});
