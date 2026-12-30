import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BackendDescriptor, StudioDocument, StudioOptions } from '@kramahq/contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { describeOption, otherSettings, settingChange } from '@/lib/agent-settings';
import { base64Of, skillBody, skillsIn } from '@/lib/skill-folder';
import { apiMock, resetApi } from './api-mock';
import { choose } from './choose';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });

const claude = {
  id: 'a2a-claude',
  label: 'Claude',
  providerKey: 'claude',
  mapping: { workspace: 'workingDirectory', model: 'model', systemPrompt: 'systemPromptAppend' },
  options: [
    { key: 'model', type: 'string', description: 'Model.' },
    { key: 'workingDirectory', type: 'string', description: 'Where.' },
    { key: 'systemPromptAppend', type: 'string', description: 'Prompt.' },
    { key: 'effort', type: 'enum', values: ['low', 'max'], description: 'Effort.' },
    { key: 'permissionMode', type: 'enum', values: ['plan'], description: 'Mode.', risk: 'high' },
    { key: 'disallowedTools', type: 'string[]', description: 'Tools it never sees' },
    { key: 'sandbox', type: 'object', description: 'Opaque.', confined: true },
    { key: 'fallbackModel', type: 'string', description: 'Fallback model (e.g.' },
    { key: 'apiKey', type: 'string', description: 'A key.', secret: true },
  ],
} as unknown as BackendDescriptor;

function open(o: { config?: object; skills?: object[] } = {}) {
  const document = {
    outline: {
      lead: 'lead',
      agents: [
        {
          id: 'writer',
          role: 'Writer',
          description: 'Writes the draft',
          kind: 'own',
          lead: false,
          backend: { id: 'a2a-claude', label: 'Claude' },
          tools: [],
          skills: o.skills ?? [],
          secrets: [],
          calls: [],
          calledBy: ['lead'],
          depth: 1,
        },
      ],
      levels: [],
      steps: [],
      stops: [],
      inputs: [],
    },
    files: [],
    text: '',
    issues: [],
    manifest: { agents: { writer: { config: o.config ?? { claude: {} } } } },
  } as unknown as StudioDocument;
  calls().getStudioDocument = vi.fn().mockResolvedValue(document);
  calls().getStudioOptions = vi.fn().mockResolvedValue({
    backends: [],
    pool: [],
    secrets: [],
    packs: [],
    may: { edit: true, publish: true, allow: true },
  } as unknown as StudioOptions);
  calls().listBackends = vi.fn().mockResolvedValue(page([claude]));
  calls().changeStudioPack = vi.fn().mockResolvedValue({ document });
  renderApp('/studio/p/demo/agent/writer');
}
const sent = () =>
  calls().changeStudioPack!.mock.calls.flatMap(
    (c) => (c[0] as { body: { changes: unknown[] } }).body.changes,
  );
const more = async () =>
  userEvent.click(await screen.findByRole('button', { name: /More options/ }));

beforeEach(() => {
  resetApi();
  localStorage.clear();
  calls().getGitHome = vi.fn().mockResolvedValue({ repositories: [], canEdit: true });
});

describe('Studio: the settings of an agent', () => {
  it('offers the few that matter in plain words, and saves one as it is chosen', async () => {
    open();
    await more();
    await choose(userEvent, await screen.findByLabelText('How hard it thinks'), 'max');
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toEqual({
      op: 'set',
      path: ['agents', 'writer', 'config', 'claude', 'effort'],
      value: 'max',
    });
    // Minutes to a person, milliseconds to the wrapper.
    await userEvent.type(screen.getByLabelText('Stop a turn after, in minutes'), '90');
    await userEvent.tab();
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toMatchObject({
      path: ['agents', 'writer', 'config', 'timeouts', 'prompt'],
      value: 5_400_000,
    });
  });

  it('keeps a wrong number in the field and says so', async () => {
    open();
    await more();
    await userEvent.type(await screen.findByLabelText('Most steps in one turn'), 'ten');
    await userEvent.tab();
    expect(await screen.findByText('Give a number, 0 or more')).toBeTruthy();
    expect(sent()).toEqual([]);
  });

  it('has every other option of the backend one step further, and says what each brings with it', async () => {
    open({ config: { claude: { disallowedTools: ['Bash'] } } });
    await more();
    await userEvent.click(await screen.findByRole('button', { name: /All settings/ }));
    const mode = screen.getByLabelText('permissionMode').closest('li')!;
    expect(within(mode).getByText('Asks to be allowed')).toBeTruthy();
    const sandbox = screen.getByText('sandbox').closest('li')!;
    expect(within(sandbox).getByText('Left out while the agent is sandboxed')).toBeTruthy();
    expect(within(sandbox).getByRole('link').getAttribute('href')).toBe('/studio/p/demo/file');
    const tools = screen.getByLabelText('disallowedTools');
    expect((tools as HTMLTextAreaElement).value).toBe('Bash');
    await userEvent.type(tools, '\nWrite');
    await userEvent.tab();
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ op: 'set', value: ['Bash', 'Write'] });
  });

  it('leaves out what is set elsewhere, and any key', () => {
    expect(otherSettings(claude).map((s) => s.option.key)).toEqual([
      'permissionMode',
      'disallowedTools',
      'sandbox',
      'fallbackModel',
    ]);
    expect(describeOption(claude.options.find((o) => o.key === 'fallbackModel')!)).toBe(
      'Fallback model.',
    );
  });

  it('takes an empty group away with its last setting, but never the section of the provider', () => {
    const remove = (config: object, path: string[]) =>
      settingChange('a', config as Record<string, unknown>, path, undefined);
    const at = (...p: string[]) => ({ op: 'remove', path: ['agents', 'a', 'config', ...p] });
    expect(remove({ claude: { effort: 'low' } }, ['claude', 'effort'])).toEqual(
      at('claude', 'effort'),
    );
    expect(remove({ timeouts: { prompt: 1 } }, ['timeouts', 'prompt'])).toEqual(at('timeouts'));
    const deep = ['codex', 'configOverrides', 'model_reasoning_effort'];
    expect(remove({ codex: { configOverrides: { [deep[2]!]: 'low' } } }, deep)).toEqual(
      at('codex', 'configOverrides'),
    );
    expect(remove({ codex: { configOverrides: { [deep[2]!]: 'low', x: 1 } } }, deep)).toEqual(
      at(...deep),
    );
    expect(remove({ claude: {} }, ['claude', 'effort'])).toBeUndefined();
  });
});

describe('Studio: giving an agent a skill', () => {
  const found = (over: object[] = []) => ({
    git: 'https://github.com/acme/skills',
    commit: 'c'.repeat(40),
    more: false,
    skills: [
      { path: 'skills/pdf', name: 'pdf', description: 'Read PDFs', files: 3, scripts: true },
      { path: 'skills/mine', name: 'mine', description: 'Mine', files: 1, scripts: false },
      { path: 'skills/bad', name: 'bad', description: '', files: 1, scripts: false, problem: 'No' },
      ...over,
    ],
  });
  const add = async () => {
    await more();
    await userEvent.click(await screen.findByRole('button', { name: 'Add a skill' }));
    return screen.findByRole('dialog', { name: 'Add a skill' });
  };

  it('copies the ones that are ticked from a repository, at the commit that was looked at', async () => {
    open({ skills: [{ path: './agents/writer/skills/mine', name: 'mine' }] });
    calls().findStudioSkills = vi.fn().mockResolvedValue(found());
    const dialog = await add();
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Repository' }));
    await userEvent.type(within(dialog).getByLabelText('Repository'), 'acme/skills{Enter}');
    const pdf = await within(dialog).findByRole('checkbox', { name: 'pdf' });
    expect(calls().findStudioSkills).toHaveBeenCalledWith({ body: { git: 'acme/skills' } });
    expect(within(dialog).getByText('Has scripts')).toBeTruthy();
    // One it has already, and one that is none, are shown with why and cannot be ticked.
    const off = (name: string) =>
      (within(dialog).getByRole('checkbox', { name }) as HTMLButtonElement).disabled;
    expect([off('mine'), off('bad'), off('pdf')]).toEqual([true, true, false]);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add skill' }));
    expect(within(dialog).getByText('Tick the ones to add.')).toBeTruthy();
    expect(sent()).toEqual([]);
    await userEvent.click(pdf);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add skill' }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toEqual({
      op: 'copySkill',
      agent: 'writer',
      from: { git: 'acme/skills', ref: 'c'.repeat(40), path: 'skills/pdf' },
      name: 'pdf',
    });
    expect(await screen.findByText('pdf added')).toBeTruthy();
  });

  it('looks again when the address was changed, instead of adding from the old one', async () => {
    open();
    calls().findStudioSkills = vi.fn().mockResolvedValue(found());
    const dialog = await add();
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Repository' }));
    const address = within(dialog).getByLabelText('Repository');
    await userEvent.type(address, 'acme/skills{Enter}');
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: 'pdf' }));
    await userEvent.type(address, '-two');
    expect(within(dialog).queryByRole('checkbox', { name: 'pdf' })).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Look for skills' }));
    await waitFor(() => expect(calls().findStudioSkills).toHaveBeenCalledTimes(2));
    expect(sent()).toEqual([]);
  });

  it('says why a repository could not be read', async () => {
    open();
    calls().findStudioSkills = vi.fn().mockRejectedValue(new Error('It could not be reached'));
    const dialog = await add();
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Repository' }));
    await userEvent.type(within(dialog).getByLabelText('Repository'), 'acme/none{Enter}');
    expect(await within(dialog).findByText('It could not be reached')).toBeTruthy();
  });

  it('changes one that is in the pack, from what its file says now', async () => {
    open({
      skills: [
        { path: './skills/pdf', name: 'pdf', description: 'Read PDFs', editable: true },
        { path: '../out', name: 'out' },
      ],
    });
    calls().getStudioFile = vi.fn().mockResolvedValue({
      path: 'skills/pdf/SKILL.md',
      size: 1,
      content: '---\nname: pdf\ndescription: Read PDFs\n---\n\nUse the tool.\n',
    });
    await more();
    await userEvent.click(await screen.findByRole('button', { name: 'More for out' }));
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(await screen.findByRole('button', { name: 'More for pdf' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    const says = (await screen.findByLabelText('What it says')) as HTMLTextAreaElement;
    expect(says.value).toBe('Use the tool.\n');
    await userEvent.type(says, 'Twice.');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toEqual({
      op: 'setSkill',
      agent: 'writer',
      path: './skills/pdf',
      description: 'Read PDFs',
      body: 'Use the tool.\nTwice.',
    });
  });

  it('reads the skills of a folder on this computer', async () => {
    const file = (path: string, text: string) => {
      const f = new File([text], path.split('/').pop()!);
      Object.defineProperty(f, 'webkitRelativePath', { value: path });
      return f;
    };
    const head = (d: string) => `---\nname: x\ndescription: ${d}\n---\n\nBody\n`;
    const skills = await skillsIn([
      file('skills/PDF Tools/SKILL.md', head('"Read PDFs"')),
      file('skills/PDF Tools/scripts/a.py', 'print(1)'),
      file('skills/PDF Tools/examples/SKILL.md', head('inner')),
      file('skills/long/SKILL.md', head('>\n  Over\n  lines')),
      file('skills/none/SKILL.md', 'Only text'),
      file('skills/.git/SKILL.md', head('no')),
      file('skills/README.md', 'x'),
    ]);
    expect(skills.map((s) => [s.name, s.description, s.scripts, !!s.problem])).toEqual([
      ['pdf-tools', 'Read PDFs', true, false],
      ['long', 'Over', false, false],
      ['none', '', false, true],
    ]);
    expect(skills[0]!.files.map((f) => f.path)).toContain('examples/SKILL.md');
    expect(await base64Of(file('a/b', 'héllo'))).toBe('aMOpbGxv');
    expect(skillBody(head('x'))).toBe('Body\n');
  });
});
