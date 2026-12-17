import { Link } from '@tanstack/react-router';
import type { StudioInputField, StudioOutline, StudioStop } from '@kramahq/contract';
import { ArrowDown, ArrowUp, ChevronRight, Info, Plus } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { StudioChanges } from '@/api/studio';
import { RichText } from '@/components/text';
import { GrowingTextarea } from '@/components/ui/growing-textarea';
import { ConfirmDialog, Dialog, Menu } from '@/components/ui/overlay';
import {
  Badge,
  Button,
  Card,
  Chip,
  Disclosure,
  EmptyState,
  Field,
  IconButton,
  Notice,
  Section,
  Segmented,
  buttonStyle,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { inputNameFrom, inputTypeWords, roleOf, studioFieldErrors } from '@/lib/studio';
import type { StudioTabProps } from './types';

/** The longest step the server takes. */
const STEP_MAX = 4000;

const stepId = (i: number) => `studio-step-${i}`;

/** Takes the person to a step and puts the cursor in it. */
function showStep(i: number) {
  const el = document.getElementById(stepId(i));
  el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  el?.focus({ preventScroll: true });
}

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

function Steps({
  name,
  outline,
  changes,
}: Pick<StudioTabProps, 'name' | 'changes'> & { outline: StudioOutline }) {
  const fromDocument = outline.steps.map((s) => s.text);
  // The person's list while they edit it or while it is on its way; the document's otherwise.
  const [local, setLocal] = useState<string[]>();
  const editing = useRef(false);
  /** The step to put the cursor in once it is drawn (one just added). */
  const focusNext = useRef<number | undefined>(undefined);
  const [removing, setRemoving] = useState<number>();
  const steps = local ?? fromDocument;
  const waiting = changes.holds('steps');
  const lead = outline.lead ?? outline.agents.find((a) => a.lead)?.id;

  useEffect(() => {
    if (local !== undefined && !waiting && !editing.current) setLocal(undefined);
  }, [local, waiting]);

  useEffect(() => {
    if (focusNext.current === undefined) return;
    document.getElementById(stepId(focusNext.current))?.focus();
    focusNext.current = undefined;
  });

  /** Sends the whole list, without its empty steps, when it differs from what is saved. */
  const commit = (list: string[]) => {
    const clean = list.map((s) => s.trim()).filter(Boolean);
    if (
      clean.length === fromDocument.length &&
      clean.every((s, i) => s === fromDocument[i]?.trim())
    )
      return;
    void changes.send({ op: 'setSteps', steps: clean }, { key: 'steps' });
  };

  const move = (i: number, by: -1 | 1) => {
    const list = [...steps];
    const j = i + by;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j]!, list[i]!];
    setLocal(list);
    commit(list);
  };

  const add = () => {
    // The new row is being edited from now: it stays while it is empty, until the cursor leaves it.
    editing.current = true;
    setLocal([...steps, '']);
    focusNext.current = steps.length;
  };

  if (steps.length === 0)
    return (
      <Card>
        <EmptyState
          title="No steps are written down"
          action={
            <>
              <Button onClick={add}>
                <Plus className="size-4" aria-hidden />
                Add a step
              </Button>
              {lead && (
                <Link
                  to="/studio/p/$name/agent/$agentId"
                  params={{ name, agentId: lead }}
                  className={buttonStyle({ variant: 'ghost' })}
                >
                  Open the lead's instructions
                </Link>
              )}
            </>
          }
        >
          The lead's instructions do not list the order of the work. Add the first step, or write
          the instructions yourself.
        </EmptyState>
      </Card>
    );

  return (
    <div className="flex flex-col gap-2">
      <Card className="overflow-hidden">
        <ol className="m-0 flex list-none flex-col divide-y divide-line p-0">
          {steps.map((text, i) => {
            const saved = outline.steps[i];
            const asks = !!saved?.asks && saved.text === text;
            const controls = (
              <div className="flex shrink-0 items-center gap-1">
                <IconButton
                  label={`Move step ${i + 1} up`}
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                >
                  <ArrowUp />
                </IconButton>
                <IconButton
                  label={`Move step ${i + 1} down`}
                  disabled={i === steps.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown />
                </IconButton>
                <Menu
                  label={`More for step ${i + 1}`}
                  items={[{ label: 'Remove step', danger: true, onSelect: () => setRemoving(i) }]}
                />
              </div>
            );
            return (
              <li key={i} className="flex items-start gap-2 p-3 md:gap-3 md:p-4">
                <span className="measured w-5 shrink-0 pt-2.5 text-right text-sm text-ink3">
                  {i + 1}
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <GrowingTextarea
                    id={stepId(i)}
                    aria-label={`Step ${i + 1}`}
                    minRows={1}
                    maxLength={STEP_MAX}
                    value={text}
                    onFocus={() => {
                      editing.current = true;
                    }}
                    onChange={(e) => {
                      const list = [...steps];
                      list[i] = e.target.value;
                      setLocal(list);
                    }}
                    onBlur={() => {
                      editing.current = false;
                      commit(steps);
                      // A step left empty is dropped: show the list as it will be saved.
                      if (!text.trim()) setLocal(steps.filter((s) => s.trim()));
                    }}
                    className="min-h-0 text-sm leading-6"
                  />
                  {/* On a phone the controls sit under the text, so the text keeps the width. */}
                  <div className="flex min-h-10 items-center justify-between gap-2 md:hidden">
                    <span>{asks && <Badge tone="warn">Asks a person</Badge>}</span>
                    {controls}
                  </div>
                  {asks && (
                    <Badge tone="warn" className="self-start max-md:hidden">
                      Asks a person
                    </Badge>
                  )}
                </div>
                <div className="max-md:hidden">{controls}</div>
              </li>
            );
          })}
        </ol>
      </Card>
      <Button variant="ghost" className="self-start" onClick={add}>
        <Plus className="size-4" aria-hidden />
        Add a step
      </Button>
      <ConfirmDialog
        open={removing !== undefined}
        title={`Remove step ${(removing ?? 0) + 1}?`}
        confirmLabel="Remove step"
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          const list = steps.filter((_, j) => j !== removing);
          setRemoving(undefined);
          setLocal(list);
          commit(list);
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
            <input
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
          <textarea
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
          <textarea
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
}: Pick<StudioTabProps, 'name' | 'changes'> & { outline: StudioOutline }) {
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<StudioStop>();
  const [removing, setRemoving] = useState<StudioStop>();
  const [busy, setBusy] = useState(false);
  const uncertain = outline.stops.some((s) => !s.certain);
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

  return (
    <div className="flex flex-col gap-3">
      {uncertain && (
        <Notice>
          These were read from the wording of the instructions. They never name the tool that asks a
          person, so the lead may not stop.
        </Notice>
      )}
      {outline.stops.length === 0 ? (
        <p className="m-0 text-sm text-ink2">
          The lead never stops for a person, except at the end in review mode.
        </p>
      ) : (
        <Card className="overflow-hidden">
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
            {outline.stops.map((s) => {
              const step = s.standalone ? -1 : stepOfStop(outline, s);
              return (
                <li key={s.index} className="flex items-start gap-2 p-3 md:gap-3 md:p-4">
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <RichText text={s.text} className="text-sm break-words" />
                    {(s.section || !s.standalone) && (
                      <span className="text-xs text-ink3">
                        {[s.section, s.standalone ? undefined : 'part of a step']
                          .filter(Boolean)
                          .join(', ')}
                      </span>
                    )}
                    {!s.standalone &&
                      (step >= 0 ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="-ml-3 self-start"
                          onClick={() => showStep(step)}
                        >
                          Change it in the steps
                        </Button>
                      ) : (
                        lead && (
                          <Link
                            to="/studio/p/$name/agent/$agentId"
                            params={{ name, agentId: lead }}
                            hash="instructions"
                            className={buttonStyle({
                              variant: 'ghost',
                              size: 'sm',
                              className: '-ml-3 self-start',
                            })}
                          >
                            Open the lead's instructions
                          </Link>
                        )
                      ))}
                  </div>
                  {s.standalone && (
                    <Menu
                      label="More for this place"
                      items={[
                        { label: 'Edit', onSelect: () => setEditing(s) },
                        { label: 'Remove', danger: true, onSelect: () => setRemoving(s) },
                      ]}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}
      <p className="m-0 flex items-start gap-2 text-[13px] text-ink3">
        <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        At the end, a person approves the result when a run is started in review mode. That is part
        of Krama, not of this pack.
      </p>
      <Button className="self-start" onClick={() => setAdding(true)}>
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
          <input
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
            <textarea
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
          <input
            id={`${id}-help`}
            value={help}
            maxLength={500}
            onChange={(e) => setHelp(e.target.value)}
            className="w-full"
          />
        </Field>
        <label className="flex min-h-11 items-center gap-3 text-sm text-ink">
          <input
            type="checkbox"
            checked={required}
            onChange={(e) => setRequired(e.target.checked)}
            className="size-5 shrink-0"
          />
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
            <input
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
      <Card className="overflow-hidden">
        <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
          <li className="flex flex-col gap-0.5 p-3 md:p-4">
            <span className="text-sm">
              A request, in their own words, and any files they attach
            </span>
            <span className="text-xs text-ink3">Always asked</span>
          </li>
          {outline.inputs.map((f) => (
            <li key={f.name} className="flex items-start gap-2 p-3 md:gap-3 md:p-4">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-sm break-words">{f.label || f.name}</span>
                  {f.required && <Badge>Required</Badge>}
                </span>
                <span className="text-xs break-words text-ink3">
                  {f.known ? inputTypeWords(f) : 'Set in the pack file'}
                </span>
                {f.help && <span className="text-[13px] break-words text-ink2">{f.help}</span>}
              </div>
              {f.known && (
                <Menu
                  label={`More for ${f.label || f.name}`}
                  items={[
                    { label: 'Edit', onSelect: () => setDialog({ editing: f }) },
                    { label: 'Remove', danger: true, onSelect: () => setRemoving(f) },
                  ]}
                />
              )}
            </li>
          ))}
        </ul>
      </Card>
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
  return (
    <div className="flex flex-col gap-10">
      <Section
        title="Order of work"
        sub="The steps the lead follows. They are part of its instructions."
      >
        <Steps name={name} outline={outline} changes={changes} />
      </Section>
      <Section
        title="Where a person is asked"
        sub="The lead stops here and waits for someone to decide."
      >
        <Stops name={name} outline={outline} changes={changes} />
      </Section>
      <Section
        title="Asked at the start"
        sub="What a person fills in when they start a run of this pack."
      >
        <Inputs outline={outline} changes={changes} />
      </Section>
      {lead && (
        <Link
          to="/studio/p/$name/agent/$agentId"
          params={{ name, agentId: lead }}
          hash="instructions"
          className="flex min-h-11 items-center justify-between gap-3 rounded-card border border-line bg-raised px-4 py-3 text-sm text-ink no-underline transition-colors duration-150 hover:bg-hover"
        >
          Read or edit the lead's full instructions
          <ChevronRight className="size-4 shrink-0 text-ink3" aria-hidden />
        </Link>
      )}
    </div>
  );
}
