import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PermissionRequest } from '@kramahq/contract';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { Permissions } from '@/components/catalog/permissions';
import { accessTitle, groupAccess } from '@/lib/access';
import { folderAddress, repositoryName } from '@/lib/git-address';

const ask = (over: Partial<PermissionRequest> = {}): PermissionRequest => {
  const p = {
    kind: 'workspace' as const,
    subject: 'claude.permissionMode',
    access: 'acceptEdits',
    risk: 'high' as const,
    reason: 'Permission mode.',
    requestedBy: 'reviewer',
    ...over,
  };
  return { id: `${p.kind}:${p.subject}:${p.requestedBy}`, ...p };
};
const four = ['security-architect', 'patch-developer', 'reviewer', 'qa'].map((requestedBy) =>
  ask({ requestedBy }),
);
const TITLE = 'Changes files without asking each time';

/** The list as the review uses it, with what is granted so far written out. */
function Review({ permissions }: { permissions: PermissionRequest[] }) {
  const [granted, setGranted] = useState<string[]>([]);
  return (
    <>
      <Permissions permissions={permissions} granted={granted} onChange={setGranted} />
      <output>{granted.join(' ')}</output>
    </>
  );
}
const granted = () => screen.getByRole('status').textContent!.split(' ').filter(Boolean);
const all = () => screen.getByRole('checkbox', { name: `Allow: ${TITLE}, for 4 agents` });

describe('one row for the same thing', () => {
  it('grants every id of the row with one tick, and takes them all back', async () => {
    const user = userEvent.setup();
    render(<Review permissions={four} />);
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(granted()).toEqual([]);
    await user.click(all());
    expect(granted()).toEqual(four.map((p) => p.id));
    await user.click(all());
    expect(granted()).toEqual([]);
  });

  it('opens to the raw setting and a tick for each agent; some of them is a mixed state', async () => {
    const user = userEvent.setup();
    render(<Review permissions={four} />);
    await user.click(screen.getByRole('button', { name: new RegExp(TITLE) }));
    screen.getByText('claude.permissionMode = acceptEdits');
    screen.getByText('Permission mode.');
    await user.click(screen.getByRole('checkbox', { name: `Allow for QA: ${TITLE}` }));
    expect(granted()).toEqual([four[3]!.id]);
    expect(all().getAttribute('aria-checked')).toBe('mixed');
    await user.click(all());
    expect(granted().sort()).toEqual(four.map((p) => p.id).sort());
    expect(all().getAttribute('aria-checked')).toBe('true');
  });

  it('keeps a different value or risk of the same setting apart', () => {
    expect(
      groupAccess([
        ask(),
        ask({ requestedBy: 'qa', access: 'bypassPermissions' }),
        ask({ requestedBy: 'lead', risk: 'medium' }),
      ]),
    ).toHaveLength(3);
  });

  it('shows high risk, and who asks, without opening anything, the riskiest first', () => {
    render(
      <Permissions
        permissions={[
          ask({ kind: 'network', subject: 'example.com', access: 'MCP server x', risk: 'low' }),
          ...four,
        ]}
      />,
    );
    const rows = screen.getAllByRole('button');
    within(rows[0]!).getByText('High risk');
    within(rows[0]!).getByRole('img', {
      name: 'Security architect, Patch developer, Reviewer, QA',
    });
    expect(within(rows[1]!).queryByText(/risk/)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    // Three rows or fewer need no headings.
    expect(screen.queryByRole('heading')).toBeNull();
  });

  it('always shows the whole sentence about a source that is not trusted', () => {
    const reason =
      'This source is not on the trusted list. What it contains runs with the access listed here.';
    render(
      <Permissions
        permissions={[
          ask({
            kind: 'network',
            subject: 'https://example.com/x.git',
            access: undefined,
            reason,
            requestedBy: 'source',
          }),
        ]}
      />,
    );
    const row = within(screen.getByRole('button'));
    expect(
      row.getByText((_, el) => el?.textContent === `https://example.com/x.git${reason}`),
    ).toBeTruthy();
    row.getByText('High risk');
  });
});

describe('what is asked, in words', () => {
  it('has words for each kind', () => {
    const title = (kind: PermissionRequest['kind'], subject: string, access?: string) =>
      accessTitle(ask({ kind, subject, access }));
    expect(title('mcp_server', 'github', 'runs npx')).toBe('Uses the tool github');
    expect(title('network', 'example.com')).toBe('Connects to example.com');
    expect(title('secret_ref', 'jira-token', 'as JIRA')).toBe('Gets the key jira-token');
    expect(title('memory_scope', 'project', 'write')).toBe('Writes shared memory project');
    expect(title('memory_scope', 'project', 'read')).toBe('Reads shared memory project');
    expect(title('script_execution', './skills/deploy', 'scripts/')).toBe(
      'Runs scripts from the skill deploy',
    );
  });

  it('shows the backend’s own words and the value for a setting nobody has checked', () => {
    expect(accessTitle(ask({ access: 'brandNew' }))).toBe('Permission mode: brandNew');
    expect(accessTitle(ask({ subject: 'x.y', access: 'z', reason: undefined }))).toBe('x.y: z');
  });

  it('never writes the value of a setting that holds a secret', () => {
    const [group] = groupAccess([
      ask({ subject: 'copilot.githubToken', access: 'ghp_value', reason: 'A token.' }),
    ]);
    expect(JSON.stringify([group!.title, group!.raw])).not.toContain('ghp_value');
  });
});

describe('the address of a folder', () => {
  it('is split into the repository, the branch and the folder', () => {
    expect(folderAddress('https://github.com/o/r/tree/main/packs/tech-debt/')).toEqual({
      url: 'https://github.com/o/r.git',
      ref: 'main',
      path: 'packs/tech-debt',
    });
    expect(folderAddress('https://gitlab.com/a/b/r/-/tree/v2/x?ref_type=heads')).toEqual({
      url: 'https://gitlab.com/a/b/r.git',
      ref: 'v2',
      path: 'x',
    });
    expect(folderAddress('https://github.com/o/r/tree/main')?.path).toBe('');
  });

  it('is left alone when it is only a repository, or not an address', () => {
    for (const t of ['https://github.com/o/r.git', 'https://github.com/o/r', 'git@h:o/r', 'x', ''])
      expect(folderAddress(t)).toBeUndefined();
    expect(repositoryName('https://github.com/o/r.git')).toBe('o/r');
    expect(repositoryName('https://git.example.com/o/r.git')).toBe('git.example.com/o/r');
  });
});
