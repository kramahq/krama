import { Input } from '@/components/ui/base/input';
import { Checkbox } from '@/components/ui/primitives';
import { Textarea } from '@/components/ui/base/textarea';
import { Link, useNavigate } from '@tanstack/react-router';
import type { StudioInputField, StudioOutline, StudioStop } from '@kramahq/contract';
import { ChevronRight, Plus } from 'lucide-react';
import {
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from 'react';
import type { StudioChanges } from '@/api/studio';
import { GrowingTextarea } from '@/components/ui/growing-textarea';
import { ConfirmDialog, Dialog, Menu, type MenuItem } from '@/components/ui/overlay';
import {
  Button,
  Card,
  Chip,
  Disclosure,
  EmptyState,
  Field,
  Notice,
  Section,
  Segmented,
  LinkButton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { inputNameFrom, localId, roleOf, studioFieldErrors } from '@/lib/studio';
import { NotSaved } from './not-saved';
import type { StudioTabProps } from './types';
import {
  InputList,
  ReviewModeInfo,
  StepText,
  StopList,
  Timeline,
  TimelineStep,
  stopTitle,
} from './work-parts';

/** The longest step the server takes. */
const STEP_MAX = 4000;

/** The step a stop that is not a line of its own belongs to, by its words. */
function stepOfStop(outline: StudioOutline, stop: StudioStop): number {
  const t = stop.text.trim();
  return outline.steps.findIndex((s) => s.text.includes(t) || t.includes(s.text.trim()));
}

/** Errors from the server, kept for a dialog: each under its field when it names one, else at the top. */
type Errors = { fields: Record<string, string>; other?: string };
const noErrors: Errors = { fields: {} };
function errorsOf(e: unknown): Errors {
  const r = studioFieldErrors(e);
  return { fields: r.fields, ...(r.other ? { other: r.other } : {}) };
}

// ---- order of work ---------------------------------------------------------------------------------------------------

interface Row {
  id: string;
  text: string;
}
const rowsOf = (texts: readonly string[]): Row[] => texts.map((text, i) => ({ id: `s${i}`, text }));
const textsOf = (rows: readonly Row[]): string[] =>
  rows.map((r) => r.text.trim()).filter((t) => t !== '');
const same = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((t, i) => t === b[i]);

const rowId = (id: string) => `studio-step-${id}`;
const fieldId = (id: string) => `studio-step-field-${id}`;

/**
 * The steps on their way between the document, the person and the server. What is on the screen is the person's own list
 * while they change it and until it is saved; a list the server refused stays too, with why.
 */
function useSteps(outline: StudioOutline, changes: StudioChanges) {
  const { holds, send, registerDebounce, forgetRefused } = changes;
  const saved = outline.steps.map((s) => s.text.trim());
  const refused = changes.refusedDrafts.get('steps');
  /** The person's list, and what was saved when they last touched it. */
  const [local, setMine] = useState<{ rows: Row[]; basis: string[] }>();
  /** The one step that is a text field now. */
  const [editing, setEditing] = useState<string>();
  const sent = useRef<string[]>(undefined);
  const waiting = holds('steps');
  const refusedTexts = refused?.draft as string[] | undefined;

  const mine = local && textsOf(local.rows);
  const landed = !!mine && same(mine, saved);
  // It is saved: from now on another list in the document is news (the draft was put back, or somebody else wrote).
  if (local && landed && !same(local.basis, saved)) setMine({ rows: local.rows, basis: saved });
  // The person's list stays while they write, while it is on its way, and until the document says the same or says
  // something new. It keeps its rows as they are then, so the focus stays on the step it was on.
  const own =
    local &&
    mine &&
    (editing !== undefined ||
      waiting ||
      landed ||
      same(refusedTexts ?? saved, refusedTexts ? mine : local.basis))
      ? local.rows
      : undefined;
  const rows = own ?? rowsOf(refusedTexts ?? saved);
  const setLocal = (list: Row[]) => setMine({ rows: list, basis: saved });

  /** Sends the whole list, without its empty steps, unless it is saved or on its way already. */
  const commit = (list: readonly Row[]) => {
    const texts = textsOf(list);
    if (sent.current && same(texts, sent.current)) return;
    if (!holds('steps') && same(texts, saved)) {
      forgetRefused('steps');
      return;
    }
    // A list that was refused is sent again when it changes, or when the person asks.
    if (!holds('steps') && refusedTexts && same(texts, refusedTexts)) return;
    sent.current = texts;
    void send({ op: 'setSteps', steps: texts }, { key: 'steps', draft: texts });
  };

  // Leaving the page in the middle of a step, or closing it, sends what was written.
  const flush = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    flush.current = () => {
      if (local && editing !== undefined) commit(local.rows);
    };
  });
  useEffect(() => {
    const off = registerDebounce(() => flush.current());
    return () => {
      off();
      flush.current();
    };
  }, [registerDebounce]);

  return {
    rows,
    editing,
    change: (list: Row[]) => {
      if (!waiting) sent.current = undefined;
      setLocal(list);
      commit(list);
    },
    write: (id: string, text: string) =>
      setLocal(rows.map((r) => (r.id === id ? { ...r, text } : r))),
    commit: () => commit(rows),
    start: (id: string) => {
      if (!waiting) sent.current = undefined;
      setLocal(rows);
      setEditing(id);
    },
    add: () => {
      if (!waiting) sent.current = undefined;
      const id = `n${localId()}`;
      setLocal([...rows, { id, text: '' }]);
      setEditing(id);
    },
    /** Back to reading; a step left empty is dropped. */
    stop: (id: string) => {
      setMine(
        (now) =>
          now && { ...now, rows: now.rows.filter((r) => r.text.trim() !== '' || r.id !== id) },
      );
      setEditing((now) => (now === id ? undefined : now));
    },
    refused: refused && {
      error: refused.error,
      retry: () => {
        const texts = textsOf(rows);
        setLocal(rows);
        sent.current = texts;
        void send({ op: 'setSteps', steps: texts }, { key: 'steps', draft: texts });
      },
      forget: () => {
        setEditing(undefined);
        setMine(undefined);
        sent.current = undefined;
        forgetRefused('steps');
      },
    },
  };
}

/** Whether a pointer is down: what it is over must not move away under it. */
function usePointerDown() {
  const down = useRef(false);
  useEffect(() => {
    const on = () => (down.current = true);
    const off = () => (down.current = false);
    window.addEventListener('pointerdown', on, true);
    window.addEventListener('pointerup', off, true);
    window.addEventListener('pointercancel', off, true);
    return () => {
      window.removeEventListener('pointerdown', on, true);
      window.removeEventListener('pointerup', off, true);
      window.removeEventListener('pointercancel', off, true);
    };
  }, []);
  return down;
}

interface StepsHandle {
  /** Opens a step to write in, by its place in the list. */
  edit: (index: number) => void;
}

function Steps({
  name,
  outline,
  changes,
  ref,
}: Pick<StudioTabProps, 'name' | 'changes'> & { outline: StudioOutline; ref: Ref<StepsHandle> }) {
  const steps = useSteps(outline, changes);
  const { rows, editing } = steps;
  const [removing, setRemoving] = useState<string>();
  const [said, setSaid] = useState('');
  const pointerDown = usePointerDown();
  /** Where the focus goes once the list is drawn again. */
  const focusNext = useRef<string>(undefined);
  const lead = outline.lead ?? outline.agents.find((a) => a.lead)?.id;

  // The field takes the cursor, at the end of what it holds.
  useEffect(() => {
    if (editing === undefined) return;
    const el = document.getElementById(fieldId(editing)) as HTMLTextAreaElement | null;
    el?.focus({ preventScroll: true });
    el?.setSelectionRange(el.value.length, el.value.length);
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [editing]);
  useEffect(() => {
    if (focusNext.current === undefined) return;
    document
      .querySelector<HTMLElement>(`#${rowId(focusNext.current)} button[aria-haspopup]`)
      ?.focus();
    focusNext.current = undefined;
  });

  useImperativeHandle(ref, () => ({
    edit: (index) => {
      const row = rows[index];
      if (row) steps.start(row.id);
    },
  }));

  const move = (i: number, by: -1 | 1) => {
    const list = [...rows];
    const j = i + by;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j]!, list[i]!];
    focusNext.current = list[j]!.id;
    setSaid(`Step ${i + 1} is now step ${j + 1}`);
    steps.change(list);
  };

  const done = (id: string) => {
    steps.commit();
    focusNext.current = id;
    steps.stop(id);
  };

  if (rows.length === 0)
    return (
      <>
        <NotSaved refused={steps.refused} />
        <Card>
          <EmptyState
            title="No steps are written down"
            action={
              <>
                <Button onClick={steps.add}>
                  <Plus className="size-4" aria-hidden />
                  Add a step
                </Button>
                {lead && (
                  <LinkButton variant="ghost">
                    <Link to="/studio/p/$name/agent/$agentId" params={{ name, agentId: lead }}>
                      Open the lead's instructions
                    </Link>
                  </LinkButton>
                )}
              </>
            }
          />
        </Card>
      </>
    );

  const gone = rows.findIndex((r) => r.id === removing);
  return (
    <div className="flex flex-col gap-2">
      <NotSaved refused={steps.refused} />
      <Timeline>
        {rows.map((row, i) => {
          const n = i + 1;
          const open = row.id === editing;
          return (
            <TimelineStep
              key={row.id}
              id={rowId(row.id)}
              number={n}
              last={i === rows.length - 1}
              asks={!!outline.steps.find((s) => s.text.trim() === row.text.trim())?.asks}
              menu={
                <Menu
                  label={`More for step ${n}`}
                  items={[
                    // After the menu has closed and given the focus back, or it would take it from the field.
                    { label: 'Edit', onSelect: () => void setTimeout(() => steps.start(row.id)) },
                    { label: 'Move up', disabled: i === 0, onSelect: () => move(i, -1) },
                    {
                      label: 'Move down',
                      disabled: i === rows.length - 1,
                      onSelect: () => move(i, 1),
                    },
                    { label: 'Remove step', danger: true, onSelect: () => setRemoving(row.id) },
                  ]}
                />
              }
            >
              {open ? (
                <>
                  <GrowingTextarea
                    id={fieldId(row.id)}
                    aria-label={`Step ${n}`}
                    minRows={1}
                    maxLength={STEP_MAX}
                    value={row.text}
                    onChange={(e) => steps.write(row.id, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Escape') return;
                      e.preventDefault();
                      done(row.id);
                    }}
                    onBlur={(e) => {
                      steps.commit();
                      // Another window was chosen: the person comes back to the same field.
                      if (document.activeElement === e.currentTarget) return;
                      // The row gets shorter: not before the press that left it has landed on what it was aimed at.
                      const stop = () => steps.stop(row.id);
                      if (!pointerDown.current) return stop();
                      const later = () => void setTimeout(stop);
                      window.addEventListener('pointerup', later, { once: true });
                      window.addEventListener('pointercancel', later, { once: true });
                    }}
                    className="min-h-0 text-sm leading-6"
                  />
                  <Button size="sm" className="pointer-coarse:h-11" onClick={() => done(row.id)}>
                    Done
                  </Button>
                </>
              ) : (
                // A press on the words is a short way in for a pointer; the keyboard has "Edit" in the menu.
                <div
                  className="-mx-2 w-[calc(100%+1rem)] cursor-text rounded-control px-2 pb-1 transition-colors duration-150 hover:bg-hover"
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest('button, a')) return;
                    if (window.getSelection()?.isCollapsed === false) return;
                    steps.start(row.id);
                  }}
                >
                  <StepText text={row.text} number={n} />
                </div>
              )}
            </TimelineStep>
          );
        })}
      </Timeline>
      <Button variant="ghost" className="self-start" onClick={steps.add}>
        <Plus className="size-4" aria-hidden />
        Add a step
      </Button>
      <span className="sr-only" aria-live="polite">
        {said}
      </span>
      <ConfirmDialog
        open={gone >= 0}
        title={`Remove step ${gone + 1}?`}
        confirmLabel="Remove step"
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          setRemoving(undefined);
          steps.change(rows.filter((r) => r.id !== removing));
        }}
      >
        <p className="m-0">
          It is taken out of the lead's instructions. You can go back to this save from the Changes
          tab.
        </p>
      </ConfirmDialog>
    </div>
  );
}

// ---- where a person is asked -----------------------------------------------------------------------------------------

function AskDialog({
  outline,
  changes,
  onClose,
}: {
  outline: StudioOutline;
  changes: StudioChanges;
  onClose: () => void;
}) {
  const id = useId();
  const toast = useToast();
  const [when, setWhen] = useState('');
  const [ask, setAsk] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Errors>(noErrors);
  const lead =
    outline.agents.find((a) => a.id === outline.lead) ?? outline.agents.find((a) => a.lead);
  const after = (lead?.calls ?? []).slice(0, 4).map((c) => `After ${roleOf(outline, c.agent)}`);
  const whenProblem =
    errors.fields.when ?? (tried && !when.trim() ? 'Say when the lead stops' : undefined);
  const askProblem =
    errors.fields.ask ?? (tried && !ask.trim() ? 'Say what the person decides' : undefined);

  async function save() {
    setTried(true);
    if (busy || !when.trim() || !ask.trim()) return;
    setBusy(true);
    setErrors(noErrors);
    try {
      await changes.send({ op: 'addStop', when: when.trim(), ask: ask.trim() });
      toast.ok('A person is asked there now');
      onClose();
    } catch (e) {
      setErrors(errorsOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title="Ask a person"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Add a place to ask
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4 pb-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {errors.other && <Notice tone="bad">{errors.other}</Notice>}
        <div className="flex flex-col gap-2">
          <Field label="When" htmlFor={`${id}-when`} error={whenProblem}>
            <Input
              id={`${id}-when`}
              value={when}
              maxLength={300}
              data-autofocus
              placeholder="After the outline"
              onChange={(e) => setWhen(e.target.value)}
              aria-invalid={!!whenProblem}
              className="w-full"
            />
          </Field>
          {after.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {after.map((a) => (
                <Chip key={a} active={when === a} onClick={() => setWhen(a)}>
                  {a}
                </Chip>
              ))}
            </div>
          )}
        </div>
        <Field label="What should they decide?" htmlFor={`${id}-ask`} error={askProblem}>
          <Textarea
            id={`${id}-ask`}
            rows={3}
            maxLength={1000}
            value={ask}
            placeholder="to approve the outline before the slides are written"
            onChange={(e) => setAsk(e.target.value)}
            aria-invalid={!!askProblem}
            className="w-full"
          />
        </Field>
      </form>
    </Dialog>
  );
}

function StopEditDialog({
  stop,
  changes,
  onClose,
}: {
  stop: StudioStop;
  changes: StudioChanges;
  onClose: () => void;
}) {
  const id = useId();
  const [text, setText] = useState(stop.text);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Errors>(noErrors);
  const problem = errors.fields.text ?? (!text.trim() ? 'Say what the person is asked' : undefined);
  async function save() {
    if (busy || !text.trim()) return;
    if (text.trim() === stop.text.trim()) return onClose();
    setBusy(true);
    setErrors(noErrors);
    try {
      await changes.send({ op: 'setStop', index: stop.index, text: text.trim() });
      onClose();
    } catch (e) {
      setErrors(errorsOf(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title="Change where a person is asked"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 pb-2">
        {errors.other && <Notice tone="bad">{errors.other}</Notice>}
        <Field
          label="What the lead is told"
          htmlFor={`${id}-t`}
          hint="Markdown is fine."
          error={problem}
        >
          <Textarea
            id={`${id}-t`}
            rows={5}
            value={text}
            data-autofocus
            onChange={(e) => setText(e.target.value)}
            aria-invalid={!!problem}
            className="w-full"
          />
        </Field>
      </div>
    </Dialog>
  );
}

function Stops({
  name,
  outline,
  changes,
  onEditStep,
}: Pick<StudioTabProps, 'name' | 'changes'> & {
  outline: StudioOutline;
  onEditStep: (index: number) => void;
}) {
  const toast = useToast();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<StudioStop>();
  const [removing, setRemoving] = useState<StudioStop>();
  const [busy, setBusy] = useState(false);
  const lead = outline.lead ?? outline.agents.find((a) => a.lead)?.id;

  async function remove() {
    if (!removing) return;
    setBusy(true);
    try {
      await changes.send({ op: 'removeStop', index: removing.index });
      toast.ok('The lead no longer stops there');
      setRemoving(undefined);
    } catch (e) {
      setRemoving(undefined);
      toast.error('It was not removed', e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  /** What can be done about a stop: one of its own line is changed here, one inside a longer text where that text is. */
  const items = (s: StudioStop): MenuItem[] => {
    if (s.standalone)
      return [
        { label: 'Edit', onSelect: () => setEditing(s) },
        { label: 'Remove', danger: true, onSelect: () => setRemoving(s) },
      ];
    const step = stepOfStop(outline, s);
    if (step >= 0)
      return [
        {
          label: 'Change it in the steps',
          onSelect: () => void setTimeout(() => onEditStep(step)),
        },
      ];
    return lead
      ? [
          {
            label: "Open the lead's instructions",
            onSelect: () =>
              void navigate({
                to: '/studio/p/$name/agent/$agentId',
                params: { name, agentId: lead },
                hash: 'instructions',
              }),
          },
        ]
      : [];
  };

  return (
    <div className="flex flex-col gap-2">
      <StopList
        outline={outline}
        menu={(s) => <Menu label={`More for ${stopTitle(s)}`} items={items(s)} />}
      />
      <Button variant="ghost" className="self-start" onClick={() => setAdding(true)}>
        <Plus className="size-4" aria-hidden />
        Add a place to ask
      </Button>
      {adding && <AskDialog outline={outline} changes={changes} onClose={() => setAdding(false)} />}
      {editing && (
        <StopEditDialog stop={editing} changes={changes} onClose={() => setEditing(undefined)} />
      )}
      <ConfirmDialog
        open={!!removing}
        title="Remove this place where a person is asked?"
        confirmLabel="Remove it"
        busy={busy}
        onCancel={() => !busy && setRemoving(undefined)}
        onConfirm={() => void remove()}
      >
        <p className="m-0">
          The lead no longer stops there to ask. The rest of its instructions stay as they are.
        </p>
      </ConfirmDialog>
    </div>
  );
}

// ---- asked at the start ----------------------------------------------------------------------------------------------

type InputRow = StudioOutline['inputs'][number];
type Kind = StudioInputField['type'];

const KINDS: { value: Kind; label: string }[] = [
  { value: 'text', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'yes_no', label: 'Yes or no' },
  { value: 'choice', label: 'One of' },
];

function QuestionDialog({
  editing,
  outline,
  changes,
  onClose,
}: {
  /** The question changed; absent for a new one. */
  editing: InputRow | undefined;
  outline: StudioOutline;
  changes: StudioChanges;
  onClose: () => void;
}) {
  const id = useId();
  const toast = useToast();
  const [label, setLabel] = useState(editing?.label ?? '');
  const [ownName, setOwnName] = useState<string | undefined>(editing?.name);
  const [kind, setKind] = useState<Kind>(editing?.type ?? 'text');
  const [choices, setChoices] = useState((editing?.options ?? []).join('\n'));
  const [help, setHelp] = useState(editing?.help ?? '');
  const [required, setRequired] = useState(!!editing?.required);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Errors>(noErrors);
  const name = ownName ?? inputNameFrom(label);
  const options = choices
    .split('\n')
    .map((c) => c.trim())
    .filter(Boolean);

  const local = {
    // A question written in the pack file may have no words of its own (it is shown by its name): it can stay so.
    label:
      !label.trim() && !(editing && !editing.label)
        ? 'Write the question a person is asked'
        : undefined,
    name: !/^[A-Za-z][A-Za-z0-9_]*$/.test(name)
      ? 'Start with a letter; use letters, digits and underscores'
      : !editing && outline.inputs.some((f) => f.name === name)
        ? `There is already a question called ${name}`
        : undefined,
    options: kind === 'choice' && options.length < 2 ? 'Write at least two choices' : undefined,
  };
  const problem = (f: keyof typeof local) => errors.fields[f] ?? (tried ? local[f] : undefined);

  async function save() {
    setTried(true);
    if (busy || Object.values(local).some(Boolean)) return;
    setBusy(true);
    setErrors(noErrors);
    const field: StudioInputField = {
      type: kind,
      ...(label.trim() ? { label: label.trim() } : {}),
      ...(help.trim() ? { help: help.trim() } : {}),
      ...(kind === 'choice' ? { options } : {}),
      required,
    };
    try {
      await changes.send({ op: 'setInput', name, field });
      if (!editing) toast.ok('Question added');
      onClose();
    } catch (e) {
      setErrors(errorsOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title={editing ? 'Change the question' : 'Add a question'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            {editing ? 'Save' : 'Add question'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4 pb-2"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {errors.other && <Notice tone="bad">{errors.other}</Notice>}
        <Field label="Question" htmlFor={`${id}-label`} error={problem('label')}>
          <Input
            id={`${id}-label`}
            value={label}
            maxLength={200}
            data-autofocus
            placeholder={editing && !editing.label ? editing.name : 'Who is the deck for?'}
            onChange={(e) => setLabel(e.target.value)}
            aria-invalid={!!problem('label')}
            className="w-full"
          />
        </Field>
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-medium text-ink">Kind of answer</span>
          <Segmented label="Kind of answer" value={kind} onChange={setKind} options={KINDS} />
        </div>
        {kind === 'choice' && (
          <Field
            label="Choices"
            htmlFor={`${id}-choices`}
            hint="One per line."
            error={problem('options')}
          >
            <Textarea
              id={`${id}-choices`}
              rows={4}
              value={choices}
              onChange={(e) => setChoices(e.target.value)}
              aria-invalid={!!problem('options')}
              className="w-full"
            />
          </Field>
        )}
        <Field label="Help text" htmlFor={`${id}-help`} optional>
          <Input
            id={`${id}-help`}
            value={help}
            maxLength={500}
            onChange={(e) => setHelp(e.target.value)}
            className="w-full"
          />
        </Field>
        <label className="flex min-h-11 items-center gap-3 text-sm text-ink">
          <Checkbox checked={required} onChange={(e) => setRequired(e.target.checked)} />
          It must be answered
        </label>
        <Disclosure
          title="More options"
          summary={<span className="measured">{name || 'no name yet'}</span>}
          defaultOpen={!!problem('name')}
        >
          <Field
            label="Name"
            htmlFor={`${id}-name`}
            hint={
              editing
                ? 'It cannot be changed: the pack reads the answer by this name.'
                : 'What the pack reads the answer by. Made from the question.'
            }
            error={problem('name')}
          >
            <Input
              id={`${id}-name`}
              value={name}
              disabled={!!editing}
              maxLength={63}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setOwnName(e.target.value)}
              aria-invalid={!!problem('name')}
              className="measured w-full"
            />
          </Field>
        </Disclosure>
      </form>
    </Dialog>
  );
}

function Inputs({ outline, changes }: { outline: StudioOutline; changes: StudioChanges }) {
  const toast = useToast();
  const [dialog, setDialog] = useState<{ editing: InputRow | undefined }>();
  const [removing, setRemoving] = useState<InputRow>();
  const [busy, setBusy] = useState(false);

  async function remove() {
    if (!removing) return;
    setBusy(true);
    try {
      await changes.send({ op: 'removeInput', name: removing.name });
      toast.ok('Question removed');
      setRemoving(undefined);
    } catch (e) {
      setRemoving(undefined);
      toast.error('The question was not removed', e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <InputList
        outline={outline}
        menu={(f) =>
          f.known && (
            <Menu
              label={`More for ${f.label || f.name}`}
              items={[
                { label: 'Edit', onSelect: () => setDialog({ editing: f }) },
                { label: 'Remove', danger: true, onSelect: () => setRemoving(f) },
              ]}
            />
          )
        }
      />
      <Button
        variant="ghost"
        className="self-start"
        onClick={() => setDialog({ editing: undefined })}
      >
        <Plus className="size-4" aria-hidden />
        Add a question
      </Button>
      {dialog && (
        <QuestionDialog
          editing={dialog.editing}
          outline={outline}
          changes={changes}
          onClose={() => setDialog(undefined)}
        />
      )}
      <ConfirmDialog
        open={!!removing}
        title={`Remove the question "${removing?.label || removing?.name || ''}"?`}
        confirmLabel="Remove question"
        busy={busy}
        onCancel={() => !busy && setRemoving(undefined)}
        onConfirm={() => void remove()}
      >
        <p className="m-0">
          A person starting a run is no longer asked it. Instructions that use its answer get
          nothing.
        </p>
      </ConfirmDialog>
    </div>
  );
}

/**
 * The "How it works" tab (UI-SPEC 5.2): the order of work, where a person is asked, and what is asked at the start.
 * Props: `StudioTabProps` (`{ name, pack, document, options, changes }`), given by the workspace once all of it has loaded.
 */
export function WorkTab({ name, document, changes }: StudioTabProps) {
  const outline = document.outline;
  const lead = outline.lead ?? outline.agents.find((a) => a.lead)?.id;
  const steps = useRef<StepsHandle>(null);
  return (
    <div className="flex max-w-3xl flex-col gap-10">
      <Section title="Order of work">
        <Steps ref={steps} name={name} outline={outline} changes={changes} />
      </Section>
      <Section title="Where a person is asked" action={<ReviewModeInfo />}>
        <Stops
          name={name}
          outline={outline}
          changes={changes}
          onEditStep={(i) => steps.current?.edit(i)}
        />
      </Section>
      <Section title="Asked at the start">
        <Inputs outline={outline} changes={changes} />
      </Section>
      {lead && (
        <Link
          to="/studio/p/$name/agent/$agentId"
          params={{ name, agentId: lead }}
          hash="instructions"
          className="flex min-h-11 items-center justify-between gap-3 panel panel-link px-4 py-3 text-sm text-ink no-underline hover:bg-hover"
        >
          The lead's full instructions
          <ChevronRight className="size-4 shrink-0 text-ink3" aria-hidden />
        </Link>
      )}
    </div>
  );
}
