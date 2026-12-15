import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@kramahq/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, resetApi } from './api-mock';
import { capabilities, run } from './fixtures';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const artifacts = () => apiMock.artifacts as Spies;
const runs = () => apiMock.runs as Spies;
const MB = 1024 * 1024;
const limits = {
  enabled: true,
  maxBytes: 5 * MB,
  maxPerRun: 3,
  maxTotalBytes: 8 * MB,
  delivery: 'both',
};

const file = (name: string, size = 100, type = 'text/plain', lastModified = 1) => {
  const f = new File(['x'.repeat(Math.min(size, 10))], name, { type, lastModified });
  // The bytes are not needed, only the size the checks read.
  Object.defineProperty(f, 'size', { value: size });
  return f;
};

const created: string[] = [];
const revoked: string[] = [];
let seq = 0;
beforeEach(() => {
  resetApi();
  localStorage.clear();
  created.length = 0;
  revoked.length = 0;
  URL.createObjectURL = vi.fn(() => {
    const u = `blob:test/${++seq}`;
    created.push(u);
    return u;
  });
  URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u));
  (apiMock.capabilities as ReturnType<typeof vi.fn>).mockResolvedValue(
    capabilities({ attachments: limits } as never),
  );
});
afterEach(() => vi.unstubAllGlobals());

const openForm = async () => {
  const utils = renderApp('/runs/new');
  await screen.findByRole('button', { name: 'Start run' });
  return utils;
};
const input = () => screen.findByTestId('attach-input') as Promise<HTMLInputElement>;
const choose = async (...files: File[]) => {
  const el = await input();
  fireEvent.change(el, { target: { files } });
};
const start = () => screen.getByRole('button', { name: 'Start run' }) as HTMLButtonElement;
const startable = async (user: ReturnType<typeof userEvent.setup>) =>
  user.type(screen.getByLabelText('What should the team do?'), 'Look at these');

describe('Attach files on the new run form', () => {
  it('is hidden when the feature is off or missing', async () => {
    (apiMock.capabilities as ReturnType<typeof vi.fn>).mockResolvedValue(
      capabilities({ attachments: { ...limits, enabled: false } } as never),
    );
    const first = await openForm();
    expect(screen.queryByText('Attach files')).toBeNull();
    first.unmount();
    (apiMock.capabilities as ReturnType<typeof vi.fn>).mockResolvedValue(capabilities());
    await openForm();
    expect(screen.queryByText('Attach files')).toBeNull();
  });

  it('uploads on choose and sends the ids of finished files, in the order shown', async () => {
    const user = userEvent.setup();
    await openForm();
    expect(screen.getByText(/up to 5 MB\./)).toBeTruthy();
    let finishA!: (v: unknown) => void;
    artifacts().upload!.mockImplementationOnce(() => new Promise((r) => (finishA = r)));
    await choose(file('a.txt'), file('b.png', 200, 'image/png'));
    await startable(user);
    expect(await screen.findByRole('progressbar', { name: 'Uploading a.txt' })).toBeTruthy();
    // The second finished first, but order follows the list.
    await screen.findByText('Attached');
    expect(start().disabled).toBe(true);
    expect(screen.getByText('Waiting for the files to finish uploading.')).toBeTruthy();
    finishA({ id: 'art_a' });
    await waitFor(() => expect(start().disabled).toBe(false));
    await user.click(start());
    await waitFor(() =>
      expect(runs().create).toHaveBeenCalledWith(
        expect.objectContaining({
          input: { text: 'Look at these', attachments: ['art_a', 'art_b.png'] },
        }),
      ),
    );
    expect(artifacts().upload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ filename: 'b.png', mediaType: 'image/png' }),
    );
  });

  it('shows a thumbnail for an image from a local object URL and revokes it on remove', async () => {
    const user = userEvent.setup();
    await openForm();
    await choose(file('pic.png', 50, 'image/png'));
    const row = (await screen.findByText('pic.png')).closest('li')!;
    expect(row.querySelector('img')!.getAttribute('src')).toBe(created[0]);
    await user.click(screen.getByRole('button', { name: 'Remove pic.png' }));
    expect(revoked).toContain(created[0]);
  });

  it('refuses a file that is empty, too large, too many, or too much in total, and uploads nothing', async () => {
    await openForm();
    await choose(file('empty.txt', 0));
    expect(await screen.findByText(/“empty.txt” is empty/)).toBeTruthy();
    await choose(file('huge.bin', 6 * MB));
    expect(
      await screen.findByText('“huge.bin” is 6 MB. One file can be at most 5 MB.'),
    ).toBeTruthy();
    await choose(file('big1.bin', 4 * MB));
    await screen.findByText('big1.bin');
    await choose(file('big2.bin', 4 * MB + 1));
    expect(
      await screen.findByText(
        /“big2.bin” was not attached. Files on one run can add up to at most 8 MB/,
      ),
    ).toBeTruthy();
    expect(artifacts().upload).toHaveBeenCalledTimes(1);
    await choose(file('s1.txt', 10, 'text/plain', 2), file('s2.txt', 10, 'text/plain', 3));
    await screen.findByText('s2.txt');
    await choose(file('s3.txt', 10, 'text/plain', 4));
    expect(
      await screen.findByText(/“s3.txt” was not attached. A run takes at most 3 files/),
    ).toBeTruthy();
    expect(artifacts().upload).toHaveBeenCalledTimes(3);
  });

  it('ignores the same file added twice', async () => {
    await openForm();
    await choose(file('same.txt', 10, 'text/plain', 7));
    await screen.findByText('same.txt');
    await choose(file('same.txt', 10, 'text/plain', 7));
    expect(screen.getAllByText('same.txt')).toHaveLength(1);
    expect(artifacts().upload).toHaveBeenCalledTimes(1);
  });

  it('shows the server’s message when an upload fails, and leaves a failed file out of the run', async () => {
    const user = userEvent.setup();
    await openForm();
    artifacts().upload!.mockRejectedValueOnce(new ApiError('That file type is not accepted', 422));
    await choose(file('bad.txt'), file('good.txt', 20, 'text/plain', 2));
    expect(await screen.findByText(/That file type is not accepted/)).toBeTruthy();
    await startable(user);
    await user.click(start());
    await waitFor(() =>
      expect(runs().create).toHaveBeenCalledWith(
        expect.objectContaining({
          input: { text: 'Look at these', attachments: ['art_good.txt'] },
        }),
      ),
    );
    expect(artifacts().upload).toHaveBeenCalledTimes(2);
  });

  it('Retry uploads a failed file again', async () => {
    const user = userEvent.setup();
    await openForm();
    artifacts().upload!.mockRejectedValueOnce(new ApiError('Server busy', 503));
    await choose(file('bad.txt'));
    await user.click(await screen.findByRole('button', { name: 'Retry bad.txt' }));
    await screen.findByText('Attached');
    expect(artifacts().upload).toHaveBeenCalledTimes(2);
    await startable(user);
    await user.click(start());
    await waitFor(() =>
      expect(runs().create).toHaveBeenCalledWith(
        expect.objectContaining({
          input: { text: 'Look at these', attachments: ['art_bad.txt'] },
        }),
      ),
    );
  });

  it('aborts an upload in flight when the row is removed', async () => {
    const user = userEvent.setup();
    await openForm();
    let signal: AbortSignal | undefined;
    artifacts().upload!.mockImplementationOnce((_f: Blob, o: { signal: AbortSignal }) => {
      signal = o.signal;
      return new Promise(() => undefined);
    });
    await choose(file('slow.txt'));
    await user.click(await screen.findByRole('button', { name: 'Remove slow.txt' }));
    expect(signal!.aborted).toBe(true);
    expect(screen.queryByText('slow.txt')).toBeNull();
    await startable(user);
    expect(start().disabled).toBe(false);
  });

  it('aborts uploads when you leave the page', async () => {
    let signal: AbortSignal | undefined;
    artifacts().upload!.mockImplementationOnce((_f: Blob, o: { signal: AbortSignal }) => {
      signal = o.signal;
      return new Promise(() => undefined);
    });
    const { unmount } = await openForm();
    await choose(file('slow.txt'));
    await screen.findByText('Uploading…');
    unmount();
    expect(signal!.aborted).toBe(true);
  });

  it('attaches an image pasted into the request, but leaves pasted text alone', async () => {
    await openForm();
    const box = screen.getByLabelText('What should the team do?');
    const png = file('image.png', 30, 'image/png');
    fireEvent.paste(box, { clipboardData: { files: [png], getData: () => '' } });
    expect(await screen.findByText('image.png')).toBeTruthy();
    fireEvent.paste(box, {
      clipboardData: { files: [file('x.png', 5, 'image/png')], getData: () => 'words' },
    });
    expect(screen.queryByText('x.png')).toBeNull();
  });

  it('attaches files dropped on the area', async () => {
    await openForm();
    fireEvent.drop(await screen.findByTestId('attach-zone'), {
      dataTransfer: { files: [file('dropped.txt')] },
    });
    expect(await screen.findByText('dropped.txt')).toBeTruthy();
  });

  it('shows a 422 on the attachments next to the files', async () => {
    const user = userEvent.setup();
    await openForm();
    runs().create!.mockRejectedValueOnce(
      new ApiError('invalid', 422, {
        errors: [{ field: 'input.attachments', message: 'art_x is not a known file' }],
      } as never),
    );
    await choose(file('a.txt'));
    await screen.findByText('Attached');
    await startable(user);
    await user.click(start());
    expect(await screen.findByText('art_x is not a known file')).toBeTruthy();
  });
});

// A plain stand-in: building a real Response from the test environment's Blob fails on Node 22.
const fileResponse = (text: string) => ({
  ok: true,
  status: 200,
  blob: async () => new Blob([text]),
});

describe('Attached files on the run page', () => {
  const withFiles = (ids: string[]) =>
    runs().get!.mockResolvedValue(run({ input: { text: 'Build it', attachments: ids as never } }));
  const meta: Record<string, object> = {
    art_img: { id: 'art_img', name: 'shot.png', mediaType: 'image/png', size: 2048 },
    art_svg: { id: 'art_svg', name: 'logo.svg', mediaType: 'image/svg+xml', size: 300 },
    art_pdf: { id: 'art_pdf', name: 'spec.pdf', mediaType: 'application/pdf', size: 3 * MB },
  };
  beforeEach(() => {
    artifacts().get!.mockImplementation(async (id: string) => meta[id]);
    localStorage.setItem('krama.runView', 'details');
  });

  it('lists the files, uses a blob URL for a png and revokes it on unmount', async () => {
    withFiles(['art_img', 'art_svg', 'art_pdf']);
    const fetchMock = vi.fn().mockResolvedValue(fileResponse('png'));
    vi.stubGlobal('fetch', fetchMock);
    const { unmount } = renderApp('/runs/run_1');
    expect(await screen.findByText('shot.png')).toBeTruthy();
    expect(screen.getByText('2 KB')).toBeTruthy();
    const open = await screen.findByRole('button', { name: 'Open shot.png' });
    const img = open.querySelector('img')!;
    expect(img.getAttribute('src')).toMatch(/^blob:/);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/artifacts/art_img/content',
      expect.objectContaining({ headers: { authorization: 'Bearer test-token' } }),
    );
    // SVG and a pdf get no image at all, and nothing is fetched for them.
    const svgRow = screen.getByText('logo.svg').closest('li')!;
    expect(svgRow.querySelector('img')).toBeNull();
    expect(screen.getByText('spec.pdf').closest('li')!.querySelector('img')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = img.getAttribute('src')!;
    unmount();
    expect(revoked).toContain(url);
  });

  it('opens an image in a dialog, closes on Escape and returns focus', async () => {
    const user = userEvent.setup();
    withFiles(['art_img']);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fileResponse('png')));
    renderApp('/runs/run_1');
    const open = await screen.findByRole('button', { name: 'Open shot.png' });
    await user.click(open);
    const dialog = await screen.findByRole('dialog', { name: 'shot.png' });
    expect(within(dialog).getByRole('img', { name: 'shot.png' })).toBeTruthy();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(open);
  });

  it('downloads with the token and saves under the file name', async () => {
    const user = userEvent.setup();
    withFiles(['art_pdf']);
    const fetchMock = vi.fn().mockResolvedValue(fileResponse('pdf'));
    vi.stubGlobal('fetch', fetchMock);
    let saved: string | undefined;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved = this.download;
    });
    renderApp('/runs/run_1');
    await user.click(await screen.findByRole('button', { name: 'Download spec.pdf' }));
    await waitFor(() => expect(saved).toBe('spec.pdf'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/artifacts/art_pdf/content',
      expect.objectContaining({ headers: { authorization: 'Bearer test-token' } }),
    );
    click.mockRestore();
  });

  it('shows nothing when the run has no attachments', async () => {
    renderApp('/runs/run_1');
    await screen.findByRole('tab', { name: 'Overview' });
    expect(screen.queryByText('Attached files')).toBeNull();
  });

  it('Live view says how many files came with the request, and the line opens Details', async () => {
    const user = userEvent.setup();
    localStorage.setItem('krama.runView', 'live');
    withFiles(['art_svg', 'art_pdf']);
    renderApp('/runs/run_1');
    await screen.findByRole('region', { name: 'Live view' });
    await user.click(await screen.findByRole('button', { name: /2 attached files/ }));
    expect(await screen.findByRole('tab', { name: 'Overview' })).toBeTruthy();
    expect(await screen.findByText('logo.svg')).toBeTruthy();
  });
});
