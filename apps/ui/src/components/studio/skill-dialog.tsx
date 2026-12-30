import type { FoundStudioSkills, StudioChange, StudioOutlineAgent } from '@kramahq/contract';
import { FolderOpen } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { useFindSkills, useStudioFile, type StudioChanges } from '@/api/studio';
import { FormDialog, errorsOf, useDialogSend } from '@/components/studio/form-dialog';
import { Input } from '@/components/ui/base/input';
import { Textarea } from '@/components/ui/base/textarea';
import {
  Badge,
  Button,
  Checkbox,
  Disclosure,
  Field,
  Notice,
  Segmented,
  Skeleton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { pluralise } from '@/lib/format';
import { base64Of, skillBody, skillsIn, type PickedSkill } from '@/lib/skill-folder';

type From = 'write' | 'repository' | 'folder';

/** A phone's browser has no way to choose a folder, so it is not offered there. */
const canPickFolder = (): boolean => 'webkitdirectory' in document.createElement('input');

interface Listed {
  path: string;
  name: string;
  description: string;
  scripts: boolean;
  problem?: string | undefined;
}

/** The skills that were found, to tick the ones to add. */
function Found({
  skills,
  has,
  chosen,
  onChange,
}: {
  skills: readonly Listed[];
  /** The names the agent has already. */
  has: ReadonlySet<string>;
  chosen: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
}) {
  const id = useId();
  return (
    <ul
      aria-label="Skills found"
      className="m-0 flex list-none flex-col divide-y divide-line rounded-control border border-line p-0"
    >
      {skills.map((s, i) => {
        const why = has.has(s.name)
          ? 'The agent has a skill of this name'
          : s.problem && s.problem.charAt(0).toUpperCase() + s.problem.slice(1);
        return (
          <li key={s.path || s.name}>
            <label
              className={`flex min-h-11 items-start gap-3 px-3 py-2.5 ${why ? '' : 'cursor-pointer'}`}
            >
              <Checkbox
                checked={chosen.has(s.path)}
                disabled={!!why}
                aria-describedby={`${id}-${i}`}
                aria-label={s.name}
                onChange={(e) => {
                  const next = new Set(chosen);
                  if (e.target.checked) next.add(s.path);
                  else next.delete(s.path);
                  onChange(next);
                }}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-sm break-words text-ink">{s.name}</span>
                  {s.scripts && <Badge tone="warn">Has scripts</Badge>}
                </span>
                <span id={`${id}-${i}`} className="line-clamp-3 text-[13px] break-words text-ink2">
                  {why ?? s.description}
                </span>
              </span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}

/** What the person writes of a skill: when to use it, and what it says. */
function Words({
  id,
  when,
  onWhen,
  whenProblem,
  body,
  onBody,
  bodyProblem,
}: {
  id: string;
  when: string;
  onWhen: (v: string) => void;
  whenProblem: string | undefined;
  body: string;
  onBody: (v: string) => void;
  bodyProblem: string | undefined;
}) {
  return (
    <>
      <Field label="When to use it" htmlFor={`${id}-when`} error={whenProblem}>
        <Textarea
          id={`${id}-when`}
          rows={2}
          value={when}
          maxLength={1000}
          onChange={(e) => onWhen(e.target.value)}
          aria-invalid={!!whenProblem}
          className="w-full"
        />
      </Field>
      <Field
        label="What it says"
        htmlFor={`${id}-body`}
        hint="Markdown is fine."
        error={bodyProblem}
      >
        <Textarea
          id={`${id}-body`}
          rows={10}
          value={body}
          onChange={(e) => onBody(e.target.value)}
          className="w-full"
        />
      </Field>
    </>
  );
}

const noWhen = (when: string) => (when.trim() ? undefined : 'Say when the agent should use it');

/**
 * "Add a skill" on an agent, three ways: written here, copied from a repository, or taken from a folder on this computer.
 * Whichever it is, the skill ends up in the pack.
 */
export function SkillDialog({
  agent,
  changes,
  onClose,
}: {
  agent: StudioOutlineAgent;
  changes: StudioChanges;
  onClose: () => void;
}) {
  const id = useId();
  const toast = useToast();
  const send = useDialogSend(changes);
  const [from, setFrom] = useState<From>('write');
  const [tried, setTried] = useState(false);
  const has = new Set(agent.skills.map((s) => s.path.split('/').pop()!));

  const [name, setName] = useState('');
  const [when, setWhen] = useState('');
  const [body, setBody] = useState('');

  const find = useFindSkills();
  const [git, setGit] = useState('');
  const [ref, setRef] = useState('');
  const [folder, setFolder] = useState('');
  const [found, setFound] = useState<FoundStudioSkills & { asked: string }>();

  const input = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<PickedSkill[]>();
  const [reading, setReading] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [chosen, setChosen] = useState<Set<string>>(new Set());

  const go = (to: From) => {
    setFrom(to);
    setTried(false);
    setFailed(undefined);
    setChosen(new Set());
  };
  /** What was asked for, so that a list never stands for an address that was changed since. */
  const asking = JSON.stringify([git.trim(), ref.trim(), folder.trim()]);
  const listed: Listed[] | undefined =
    from === 'folder' ? picked : found?.asked === asking ? found.skills : undefined;

  const look = () => {
    setTried(true);
    setFailed(undefined);
    if (!git.trim()) return;
    find.mutate(
      {
        git: git.trim(),
        ...(ref.trim() ? { ref: ref.trim() } : {}),
        ...(folder.trim() ? { path: folder.trim() } : {}),
      },
      {
        onSuccess: (r) => {
          setFound({ ...r, asked: asking });
          const free = r.skills.filter((s) => !s.problem && !has.has(s.name));
          // The only one there is what they came for.
          setChosen(new Set(r.skills.length === 1 && free[0] ? [free[0].path] : []));
        },
        onError: (e) => {
          const { fields, other } = errorsOf(e);
          setFailed(fields['git'] ?? fields['path'] ?? other ?? 'It could not be read.');
        },
      },
    );
  };

  const pick = async (files: FileList | null) => {
    if (!files?.length) return;
    setReading(true);
    setFailed(undefined);
    try {
      const skills = await skillsIn([...files]);
      setPicked(skills);
      const free = skills.filter((s) => !s.problem && !has.has(s.name));
      setChosen(new Set(skills.length === 1 && free[0] ? [free[0].path] : []));
    } catch {
      setFailed('The folder could not be read. Choose it again.');
    } finally {
      setReading(false);
    }
  };

  const done = (names: string[]) => () => {
    toast.ok(names.length === 1 ? `${names[0]} added` : `${names.length} skills added`);
    onClose();
  };

  const badName = !/^[a-z0-9][a-z0-9-]*$/.test(name)
    ? 'Use lowercase letters, digits and hyphens'
    : has.has(name)
      ? `The agent has a skill called ${name}`
      : undefined;

  const submit = async () => {
    setTried(true);
    setFailed(undefined);
    if (from === 'write') {
      if (badName || noWhen(when)) return;
      const c = { op: 'addSkill' as const, agent: agent.id, name, description: when.trim(), body };
      return void send.run(c, done([name]));
    }
    if (from === 'repository' && !listed) return look();
    const ticked = (listed ?? []).filter((s) => chosen.has(s.path));
    if (ticked.length === 0) return;
    const names = ticked.map((s) => s.name);
    if (from === 'repository')
      return void send.run(
        ticked.map((s): StudioChange => ({
          op: 'copySkill',
          agent: agent.id,
          from: { git: git.trim(), ref: found!.commit, path: s.path },
          name: s.name,
        })),
        done(names),
      );
    // Files travel in the request, which holds one skill's; so each is a step of its own.
    setReading(true);
    const added: string[] = [];
    try {
      for (const s of ticked as PickedSkill[]) {
        const files = await Promise.all(
          s.files.map(async (f) => ({
            path: f.path,
            content: await base64Of(f.file),
            encoding: 'base64' as const,
          })),
        );
        await changes.send({ op: 'addSkillFolder', agent: agent.id, name: s.name, files });
        added.push(s.name);
      }
      done(added)();
    } catch (e) {
      const { fields, other } = errorsOf(e);
      const why = Object.values(fields)[0] ?? other ?? 'It was not added.';
      setFailed(added.length ? `${added.join(', ')} added. The next one was not: ${why}` : why);
    } finally {
      setReading(false);
    }
  };

  const busy = send.busy || reading || find.isPending;
  const n = (listed ?? []).filter((s) => chosen.has(s.path)).length;
  const action =
    from === 'repository' && !listed
      ? 'Look for skills'
      : n > 1
        ? `Add ${pluralise(n, 'skill')}`
        : 'Add skill';
  const nothing = listed?.length === 0;

  return (
    <FormDialog
      title="Add a skill"
      action={action}
      busy={busy}
      onClose={onClose}
      onSubmit={() => void submit()}
      error={failed ?? send.errors.other ?? send.errors.fields['from']}
    >
      <Segmented
        label="Where the skill comes from"
        value={from}
        onChange={go}
        options={[
          { value: 'write' as const, label: 'Write it' },
          { value: 'repository' as const, label: 'Repository' },
          ...(canPickFolder() ? [{ value: 'folder' as const, label: 'Folder' }] : []),
        ]}
        className="self-start"
      />

      {from === 'write' && (
        <>
          <Field
            label="Name"
            htmlFor={`${id}-name`}
            error={send.errors.fields['name'] ?? (tried ? badName : undefined)}
          >
            <Input
              id={`${id}-name`}
              value={name}
              data-autofocus
              placeholder="check-sources"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))}
              aria-invalid={!!(tried && badName)}
              className="measured w-full"
            />
          </Field>
          <Words
            id={id}
            when={when}
            onWhen={setWhen}
            whenProblem={send.errors.fields['description'] ?? (tried ? noWhen(when) : undefined)}
            body={body}
            onBody={setBody}
            bodyProblem={send.errors.fields['body']}
          />
        </>
      )}

      {from === 'repository' && (
        <>
          <Field
            label="Repository"
            htmlFor={`${id}-git`}
            hint="Owner and name on GitHub, or the full address of any other"
            error={tried && !git.trim() ? 'Name a repository' : undefined}
          >
            <Input
              id={`${id}-git`}
              value={git}
              placeholder="anthropics/skills"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setGit(e.target.value)}
              className="measured w-full"
            />
          </Field>
          <Disclosure
            quiet
            title="Branch or folder"
            summary={[ref.trim(), folder.trim()].filter(Boolean).join(', ')}
          >
            <div className="grid gap-4 pt-1 sm:grid-cols-2">
              <Field label="Branch, tag or commit" htmlFor={`${id}-ref`} optional>
                <Input
                  id={`${id}-ref`}
                  value={ref}
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(e) => setRef(e.target.value)}
                  className="measured w-full"
                />
              </Field>
              <Field label="Folder" htmlFor={`${id}-folder`} optional>
                <Input
                  id={`${id}-folder`}
                  value={folder}
                  placeholder="skills"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(e) => setFolder(e.target.value)}
                  className="measured w-full"
                />
              </Field>
            </div>
          </Disclosure>
        </>
      )}

      {from === 'folder' && (
        <div className="flex flex-col gap-2">
          <input
            ref={(el) => {
              input.current = el;
              // Not an attribute React knows.
              el?.setAttribute('webkitdirectory', '');
            }}
            type="file"
            multiple
            hidden
            aria-label="Folder with skills"
            onChange={(e) => void pick(e.target.files)}
          />
          <Button className="self-start" onClick={() => input.current?.click()} disabled={busy}>
            <FolderOpen className="size-4" aria-hidden />
            {picked ? 'Choose another folder' : 'Choose a folder'}
          </Button>
          {!picked && (
            <p className="m-0 text-[13px] text-ink3">
              A skill, or a folder of them, such as <span className="measured">.claude/skills</span>
            </p>
          )}
        </div>
      )}

      {from === 'repository' && find.isPending && (
        <div className="flex flex-col gap-2" aria-busy="true">
          <Skeleton className="h-14 rounded-control" />
          <Skeleton className="h-14 rounded-control" />
        </div>
      )}
      {from !== 'write' && !find.isPending && listed && (
        <div className="flex flex-col gap-2" aria-live="polite">
          {nothing ? (
            <Notice>There is no skill here. A skill is a folder with a file named SKILL.md.</Notice>
          ) : (
            <Found skills={listed} has={has} chosen={chosen} onChange={setChosen} />
          )}
          {from === 'repository' && found?.more && (
            <p className="m-0 text-[13px] text-ink3">
              There are more. Name a folder above to see them.
            </p>
          )}
          {!nothing && (
            <p className="m-0 text-[13px] text-ink3">
              {tried && n === 0
                ? 'Tick the ones to add.'
                : from === 'repository'
                  ? 'They are copied into the pack. What changes in the repository later does not reach it.'
                  : 'They are copied into the pack.'}
            </p>
          )}
        </div>
      )}
    </FormDialog>
  );
}

/** "Edit" on a skill of the pack: when to use it and what it says. */
export function SkillEditDialog({
  pack,
  agent,
  skill,
  changes,
  onClose,
}: {
  pack: string;
  agent: StudioOutlineAgent;
  skill: StudioOutlineAgent['skills'][number];
  changes: StudioChanges;
  onClose: () => void;
}) {
  const id = useId();
  const toast = useToast();
  const send = useDialogSend(changes);
  const path = `${skill.path.replace(/^\.\//, '').replace(/\/+$/, '')}/SKILL.md`;
  const file = useStudioFile(pack, path);
  const [when, setWhen] = useState(skill.description ?? '');
  const [typed, setTyped] = useState<string>();
  const [tried, setTried] = useState(false);
  // What was read for an earlier edit may be old by now: wait for what the draft holds.
  const text = file.isFetching ? undefined : file.data?.content;
  const ready = text !== undefined;
  const cut = file.data?.truncated;
  const body = typed ?? (text !== undefined ? skillBody(text) : '');
  const submit = () => {
    setTried(true);
    if (!ready || cut || noWhen(when)) return;
    void send.run(
      { op: 'setSkill', agent: agent.id, path: skill.path, description: when.trim(), body },
      () => {
        toast.ok(`${skill.name} saved`);
        void file.refetch();
        onClose();
      },
    );
  };
  return (
    <FormDialog
      title={`Edit ${skill.name}`}
      action="Save"
      busy={send.busy}
      onClose={onClose}
      onSubmit={submit}
      error={
        send.errors.other ??
        send.errors.fields['path'] ??
        (file.isError
          ? 'It could not be read. Close this and try again.'
          : cut
            ? 'It is too long to change here. Change its file in the pack.'
            : undefined)
      }
    >
      {file.isFetching ? (
        <div className="flex flex-col gap-3" aria-busy="true">
          <Skeleton className="h-16 rounded-control" />
          <Skeleton className="h-40 rounded-control" />
        </div>
      ) : (
        ready &&
        !cut && (
          <Words
            id={id}
            when={when}
            onWhen={setWhen}
            whenProblem={send.errors.fields['description'] ?? (tried ? noWhen(when) : undefined)}
            body={body}
            onBody={setTyped}
            bodyProblem={send.errors.fields['body']}
          />
        )
      )}
    </FormDialog>
  );
}
