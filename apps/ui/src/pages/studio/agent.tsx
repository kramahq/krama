import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/base/input';
import { Textarea } from '@/components/ui/base/textarea';
import { Link, useNavigate, useParams, useRouterState } from '@tanstack/react-router';
import type {
  StudioChange,
  StudioDocument,
  StudioIssue,
  StudioOptions,
  StudioOutlineAgent,
  ToolKeyAs,
} from '@kramahq/contract';
import { Pencil, Plus } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useGitHome } from '@/api/git-home';
import { useMe } from '@/api/queries';
import {
  useStudioChanges,
  useStudioDocument,
  useStudioOptions,
  useQueuedText,
  type StudioChanges,
} from '@/api/studio';
import { AgentDisc } from '@/components/agent-disc';
import { GitHomeUpdateDialog } from '@/components/git-home-update-dialog';
import { Markdown } from '@/components/markdown';
import { AddAgentDialog } from '@/components/studio/add-agent-dialog';
import { ConnectionDialog } from '@/components/studio/connection-dialog';
import { FormDialog, useDialogSend } from '@/components/studio/form-dialog';
import { KeyAsFields, keyAsProblem } from '@/components/studio/key-as';
import { MakeIndependentDialog } from '@/components/studio/make-independent-dialog';
import { NotSaved } from '@/components/studio/not-saved';
import { SecretDialog } from '@/components/studio/secret-dialog';
import { ToolPicker } from '@/components/studio/tool-picker';
import { RichText } from '@/components/text';
import { ChoiceList } from '@/components/ui/choice-list';
import { Clamp } from '@/components/ui/clamp';
import { GrowingTextarea } from '@/components/ui/growing-textarea';
import { ConfirmDialog, Menu } from '@/components/ui/overlay';
import {
  BackLink,
  Badge,
  Button,
  Card,
  Disclosure,
  EmptyState,
  Field,
  IconButton,
  Notice,
  Page,
  PageHeader,
  RoleChip,
  Section,
  Segmented,
  Skeleton,
  LinkButton,
} from '@/components/ui/primitives';
import { SaveState } from '@/components/ui/save-state';
import { useToast } from '@/components/ui/toast';
import { agentName } from '@/lib/agent-name';
import { pluralise } from '@/lib/format';
import { isAdmin } from '@/lib/roles';
import { claudeApproval, configOf, readEntry, type ToolFields } from '@/lib/tool-entry';
import {
  addressWithKey,
  agentIdProblem,
  agentOf,
  keyInAddress,
  roleOf,
  sortIssues,
} from '@/lib/studio';
import { LoadError } from '../errors';

/** The parts of the agent page that live inside "More options": a link to one of them opens it. */
const IN_MORE = ['tools', 'skills', 'secrets', 'source'];

/** Everything a part of the agent page is given. */
interface Part {
  name: string;
  agent: StudioOutlineAgent;
  document: StudioDocument;
  options: StudioOptions;
  changes: StudioChanges;
}

// ---- the head: who it is ----------------------------------------------------------------------------------------------

/**
 * The top of the page: the agent's name, what it does, and where it stands. The two texts are read there, and become
 * fields when the person chooses "Edit" (or from the start, when nobody has said what it does). The fields live here
 * whether they are shown or not, so closing them loses nothing.
 */
function AgentHead({ agent, changes, back, startEditing }: Part & HeadProps) {
  const id = useId();
  const role = useQueuedText({
    changes,
    key: `role:${agent.id}`,
    value: agent.role,
    change: (t) => (t.trim() ? { op: 'describeAgent', id: agent.id, role: t.trim() } : undefined),
  });
  const description = useQueuedText({
    changes,
    key: `description:${agent.id}`,
    value: agent.description,
    change: (t) => ({ op: 'describeAgent', id: agent.id, description: t.trim() }),
  });
  const [leftRole, setLeftRole] = useState(false);
  const [editing, setEditing] = useState(startEditing || !agent.description.trim());
  const edit = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    // Not when the page opens on the fields by itself: only after the person's own press.
    if (!opened.current) return;
    if (editing) first.current?.focus();
    else edit.current?.focus();
  }, [editing]);
  const show = (on: boolean) => {
    opened.current = true;
    setEditing(on);
  };
  const named = role.value.trim() !== '';
  const name = agentName(role.value.trim() || agent.id);

  return (
    <>
      <PageHeader
        title={name}
        back={back}
        sub={
          <div className="flex flex-col items-start gap-2">
            {!editing && (
              <div className="flex max-w-full items-start gap-1">
                <Clamp of="what it does">
                  {description.value.trim() || 'Nobody has said what it does yet'}
                </Clamp>
                <Button
                  ref={edit}
                  variant="ghost"
                  size="sm"
                  className="hit -my-0.5 h-7 px-2 pointer-coarse:h-8"
                  aria-label="Edit its name and what it does"
                  onClick={() => show(true)}
                >
                  Edit
                </Button>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {/* An id that is "lead" already says so. */}
              {!(agent.lead && agent.id === 'lead') && <RoleChip role={agent.id} />}
              {agent.lead && <Badge>Lead</Badge>}
              {agent.kind === 'git' && <Badge>From git</Badge>}
              {agent.kind === 'external' && <Badge>Run by someone else</Badge>}
              <SaveState
                state={changes.state}
                pending={changes.pending}
                lastSavedAt={changes.lastSavedAt}
                error={changes.error}
                className="ml-1"
              />
            </div>
          </div>
        }
      />
      <div className="flex flex-col gap-3 empty:hidden">
        <NotSaved refused={role.refused ?? description.refused} />
        {editing && (
          <div className="panel flex flex-col items-start gap-4 p-4 md:p-5">
            <Field
              label="Name"
              htmlFor={`${id}-role`}
              className="w-full"
              error={leftRole && !named ? 'Give it a name, for example Fact checker' : undefined}
            >
              <Input
                ref={first}
                id={`${id}-role`}
                value={role.value}
                maxLength={80}
                onFocus={role.focus}
                onChange={(e) => role.set(e.target.value)}
                onBlur={() => {
                  setLeftRole(true);
                  role.commit();
                }}
                aria-invalid={leftRole && !named}
                className="w-full"
              />
            </Field>
            <Field
              label="What it does"
              htmlFor={`${id}-what`}
              hint="The agents that call it read this too"
              className="w-full"
            >
              <Textarea
                id={`${id}-what`}
                rows={2}
                maxLength={500}
                value={description.value}
                onFocus={description.focus}
                onChange={(e) => description.set(e.target.value)}
                onBlur={description.commit}
                className="w-full"
              />
            </Field>
            <Button size="sm" className="pointer-coarse:h-11" onClick={() => show(false)}>
              Done
            </Button>
          </div>
        )}
      </div>
    </>
  );
}

interface HeadProps {
  back: ReactNode;
  /** The address points at what it does: open the fields. */
  startEditing: boolean;
}

// ---- instructions -----------------------------------------------------------------------------------------------------

/** How much of a long text is read before "Read all". */
const READ_LINES = 14;

/**
 * One text of an agent (its instructions, or its playbook): read as a document, and a text field after "Edit". What is
 * typed is held by the queue's hook, which stays here in both, so going back to reading never loses or repeats an edit.
 */
function InstructionsField({
  agent,
  changes,
  where,
  title,
  value,
  path,
}: {
  agent: StudioOutlineAgent;
  changes: StudioChanges;
  where: 'inline' | 'file' | undefined;
  title: string;
  value: string;
  path?: string | undefined;
}) {
  const text = useQueuedText({
    changes,
    key: `instructions:${agent.id}:${where ?? 'own'}`,
    value,
    delay: 1200,
    change: (t) => ({
      op: 'setInstructions',
      agent: agent.id,
      text: t,
      ...(where ? { where } : {}),
    }),
  });
  // Nothing is written yet: there is nothing to read, so it starts as the field.
  const [editing, setEditing] = useState(!text.value.trim());
  const section = useRef<HTMLDivElement>(null);
  const edit = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (!opened.current) return;
    if (editing) field.current?.focus({ preventScroll: true });
    else {
      edit.current?.focus({ preventScroll: true });
      // The page is much shorter now: stay with the text that was edited.
      section.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [editing]);
  const show = (on: boolean) => {
    opened.current = true;
    setEditing(on);
  };
  const what = title.toLowerCase();

  return (
    <div ref={section} className="scroll-mt-20">
      <Section
        title={title}
        sub={path && <span className="measured text-xs break-all text-ink3">{path}</span>}
        action={
          !editing && (
            <Button
              ref={edit}
              size="sm"
              className="pointer-coarse:h-11"
              aria-label={`Edit the ${what}`}
              onClick={() => show(true)}
            >
              Edit
            </Button>
          )
        }
      >
        <NotSaved refused={text.refused} />
        {editing ? (
          <>
            <GrowingTextarea
              ref={field}
              aria-label={title}
              placeholder="What this agent is told, in your words. Markdown is fine."
              minRows={12}
              maxLength={200_000}
              value={text.value}
              onFocus={text.focus}
              onChange={(e) => text.set(e.target.value)}
              onBlur={text.commit}
              className="font-sans text-sm leading-6"
            />
            {/* A long text is taller than the screen: the way back stays in reach. */}
            <div className="sticky bottom-3 z-10 self-end">
              <Button className="pointer-coarse:h-11" onClick={() => show(false)}>
                Done
              </Button>
            </div>
          </>
        ) : (
          <Card className="p-4 md:px-6 md:py-5">
            {text.value.trim() ? (
              <Clamp lines={READ_LINES} fade more="Read all" of={`the ${what}`}>
                <InstructionsText text={text.value} />
              </Clamp>
            ) : (
              <p className="m-0 text-sm text-ink3">Nothing is written yet</p>
            )}
          </Card>
        )}
      </Section>
    </div>
  );
}

/** Instructions as a document. Their headings are inside a part of the page, so they are smaller than its own. */
function InstructionsText({ text }: { text: string }) {
  return (
    <div className="[&_h3]:text-base! [&_h4]:text-[15px]! [&_h5]:text-sm! [&_h6]:text-sm!">
      <Markdown text={text} />
    </div>
  );
}

/** "Replace it with an agent of this pack": an agent from git or run by someone else becomes one written here. */
function ReplaceButton({ agent, changes, label }: Part & { label: string }) {
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  async function replace() {
    setBusy(true);
    try {
      await changes.send({
        op: 'replaceAgent',
        id: agent.id,
        agent: {
          kind: 'new',
          ...(agent.role ? { role: agent.role } : {}),
          ...(agent.description ? { description: agent.description } : {}),
        },
      });
      toast.ok(`${agent.role || agent.id} is now an agent of this pack`);
      setAsking(false);
    } catch (e) {
      setAsking(false);
      toast.error('It was not replaced', e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button size="sm" className="self-start" onClick={() => setAsking(true)}>
        {label}
      </Button>
      <ConfirmDialog
        open={asking}
        tone="primary"
        title={`Replace ${agent.role || agent.id} with an agent of this pack?`}
        confirmLabel="Replace it"
        busy={busy}
        onCancel={() => !busy && setAsking(false)}
        onConfirm={() => void replace()}
      >
        <p className="m-0">
          It keeps its name, what it does and who calls it. Its instructions start empty, for you to
          write; where it came from is no longer used.
        </p>
      </ConfirmDialog>
    </>
  );
}

/** The way to where an agent kept in the git home is changed. */
function ChangeInHome({ agent }: { agent: StudioOutlineAgent }) {
  if (!agent.home) return null;
  return (
    <Link to="/agent-catalogue/$id" params={{ id: agent.home.agent }}>
      Change it in the git home
    </Link>
  );
}

/**
 * At the top of the page of an agent kept in the git home: where it is changed, and when a newer version of it is
 * there, a way to move this pack to it.
 */
function HomeNotices({ name, agent, changes }: Part) {
  const [updating, setUpdating] = useState(false);
  const home = agent.home;
  if (agent.kind !== 'git' || !home) return null;
  return (
    <div className="flex flex-col gap-3">
      {home.behind && (
        <Notice tone="warn" title="A newer version of this agent is in the git home.">
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <Button
              size="sm"
              variant="primary"
              className="w-full sm:w-auto"
              onClick={() => setUpdating(true)}
            >
              Update
            </Button>
          </div>
        </Notice>
      )}
      <Notice>
        <p className="m-0">
          This agent is kept in your git home. Change it there; this pack keeps the version it uses
          until you update it.
        </p>
        <LinkButton variant="secondary" size="sm" className="mt-2 w-full sm:w-auto">
          <Link to="/agent-catalogue/$id" params={{ id: home.agent }}>
            Change it
          </Link>
        </LinkButton>
      </Notice>
      {updating && (
        <GitHomeUpdateDialog
          agentId={home.agent}
          uses={[{ pack: name, agent: agent.id }]}
          prepare={changes.flush}
          onClose={() => setUpdating(false)}
        />
      )}
    </div>
  );
}

function Instructions(part: Part) {
  const { agent, changes } = part;
  if (agent.kind !== 'own') {
    const text =
      agent.kind === 'git' ? (agent.instructions?.text ?? agent.playbookText) : undefined;
    return (
      <Section title="Instructions">
        <Notice action={<ReplaceButton {...part} label="Replace it with an agent of this pack" />}>
          {agent.kind === 'git' ? (
            agent.home ? (
              <>
                They are set in your git home. <ChangeInHome agent={agent} />
              </>
            ) : (
              'They are set in its git repository.'
            )
          ) : (
            'Someone else runs this agent, so its instructions are theirs.'
          )}
        </Notice>
        {text && (
          <Card className="p-4 md:px-6 md:py-5">
            <Clamp lines={READ_LINES} fade more="Read all" of="the instructions">
              <InstructionsText text={text} />
            </Clamp>
          </Card>
        )}
      </Section>
    );
  }
  // With both, the playbook is a file the agent also reads; alone, it is the instructions.
  const both = !!agent.instructions && !!agent.playbook;
  return (
    <div className="flex flex-col gap-10">
      <InstructionsField
        agent={agent}
        changes={changes}
        where={agent.instructions ? 'inline' : agent.playbook ? 'file' : undefined}
        title="Instructions"
        value={(agent.instructions ? agent.instructions.text : agent.playbookText) ?? ''}
      />
      {both && (
        <InstructionsField
          agent={agent}
          changes={changes}
          where="file"
          title="Playbook"
          path={agent.playbook}
          value={agent.playbookText ?? ''}
        />
      )}
    </div>
  );
}

// ---- runs on ----------------------------------------------------------------------------------------------------------

const OTHER = '\u0000other';

function ModelInput({ agent, changes }: { agent: StudioOutlineAgent; changes: StudioChanges }) {
  const model = useQueuedText({
    changes,
    key: `model:${agent.id}`,
    value: agent.model ?? '',
    change: (t) => (t.trim() ? { op: 'setModel', agent: agent.id, model: t.trim() } : undefined),
  });
  return (
    <Input
      aria-label="Name of the model"
      value={model.value}
      placeholder="claude-opus-5-5"
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      onFocus={model.focus}
      onChange={(e) => model.set(e.target.value)}
      onBlur={model.commit}
      className="measured w-full"
    />
  );
}

function RunsOn({ agent, options, changes }: Part) {
  const toast = useToast();
  const [asking, setAsking] = useState<string>();
  const [busy, setBusy] = useState(false);
  // What the person chose shows until the draft changes (it then says the same, or the change was refused).
  const [pickedBackend, setPickedBackend] = useState<{ to: string; from: string | undefined }>();
  const [pickedModel, setPickedModel] = useState<{ to: string; from: string | undefined }>();
  const [other, setOther] = useState(false);
  const backendId =
    (pickedBackend && pickedBackend.from === agent.backend?.id ? pickedBackend.to : undefined) ??
    agent.backend?.id ??
    '';
  const model =
    (pickedModel && pickedModel.from === agent.model ? pickedModel.to : undefined) ??
    agent.model ??
    '';

  if (agent.kind === 'external')
    return <p className="m-0 text-sm text-ink2">Someone else runs it, on what they choose.</p>;
  if (agent.kind === 'git')
    return (
      <p className="m-0 text-sm text-ink2">
        {agent.backend?.label ?? 'What it runs on'}
        {agent.model && (
          <>
            , <span className="measured break-all">{agent.model}</span>
          </>
        )}
        {agent.home ? '. Set in the git home. ' : '. Set in its git repository.'}
        {agent.home && <ChangeInHome agent={agent} />}
      </p>
    );

  const backend = options.backends.find((b) => b.id === backendId);
  const models = backend?.models ?? [];
  const showInput = models.length === 0 || other;
  const oldLabel = agent.backend?.label ?? 'the one it runs on now';
  const newLabel = options.backends.find((b) => b.id === asking)?.label ?? asking ?? '';

  async function changeBackend() {
    if (!asking) return;
    const to = asking;
    setBusy(true);
    setPickedBackend({ to, from: agent.backend?.id });
    setPickedModel(undefined);
    setOther(false);
    try {
      await changes.send({ op: 'setBackend', agent: agent.id, backend: to });
      setAsking(undefined);
    } catch (e) {
      setPickedBackend(undefined);
      setAsking(undefined);
      toast.error('What it runs on was not changed', e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  function chooseModel(v: string) {
    if (v === OTHER) {
      setOther(true);
      return;
    }
    setOther(false);
    setPickedModel({ to: v, from: agent.model });
    changes
      .send({ op: 'setModel', agent: agent.id, model: v }, { key: `model:${agent.id}` })
      .catch((e: unknown) => {
        setPickedModel(undefined);
        toast.error('The model was not changed', e instanceof Error ? e.message : undefined);
      });
  }

  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div className="min-w-0">
        <Select
          aria-label="What it runs on"
          value={backendId}
          onChange={(e) => e.target.value !== backendId && setAsking(e.target.value)}
          className="w-full"
        >
          {!backend && <option value={backendId}>{agent.backend?.label ?? 'Not set'}</option>}
          {options.backends.map((b) => {
            const off = !b.allowed || (agent.lead && !b.canLead);
            return (
              <option key={b.id} value={b.id} disabled={off}>
                {b.label}
                {!b.allowed
                  ? ' (not allowed here)'
                  : agent.lead && !b.canLead
                    ? ' (cannot lead)'
                    : ''}
              </option>
            );
          })}
        </Select>
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        {models.length > 0 && (
          <Select
            aria-label="Model"
            value={showInput ? OTHER : model}
            onChange={(e) => chooseModel(e.target.value)}
            className="measured w-full"
          >
            {!model && <option value="">Its default model</option>}
            {model && !models.includes(model) && <option value={model}>{model}</option>}
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
            <option value={OTHER}>Another model…</option>
          </Select>
        )}
        {showInput && <ModelInput agent={agent} changes={changes} />}
      </div>
      <ConfirmDialog
        open={asking !== undefined}
        tone="primary"
        title={`Run ${agent.role || agent.id} on ${newLabel}?`}
        confirmLabel={`Run it on ${newLabel}`}
        busy={busy}
        onCancel={() => !busy && setAsking(undefined)}
        onConfirm={() => void changeBackend()}
      >
        <p className="m-0">
          Its instructions move with it. Settings that only {oldLabel} understands are dropped.
        </p>
      </ConfirmDialog>
    </div>
  );
}

// ---- who it works with ------------------------------------------------------------------------------------------------

function Connection({
  name,
  other,
  role,
  hint,
  editLabel,
  onEdit,
}: {
  name: string;
  other: string;
  role: string;
  hint: string | undefined;
  editLabel: string;
  onEdit: () => void;
}) {
  return (
    <li className="flex items-start gap-3 p-3 md:px-4">
      <AgentDisc name={role} size={36} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Link
          to="/studio/p/$name/agent/$agentId"
          params={{ name, agentId: other }}
          className="self-start text-sm font-medium break-words text-ink no-underline hover:underline"
        >
          {agentName(role)}
        </Link>
        {hint?.trim() ? (
          <Clamp of={`when it is called: ${agentName(role)}`}>
            <RichText text={hint} className="text-[13px] leading-5 text-ink2" />
          </Clamp>
        ) : (
          <span className="text-[13px] text-ink3">No guidance on when yet</span>
        )}
      </div>
      <IconButton label={editLabel} onClick={onEdit}>
        <Pencil />
      </IconButton>
    </li>
  );
}

function WorksWith({ name, agent, document, options, changes }: Part) {
  const outline = document.outline;
  const role = agentName(agent.role || agent.id);
  const [hint, setHint] = useState<{ caller: string; agent: string }>();
  const [adding, setAdding] = useState(false);
  const [letting, setLetting] = useState(false);
  const callers = agent.calledBy.map((c) => ({
    id: c,
    hint: agentOf(outline, c)?.calls.find((x) => x.agent === agent.id)?.hint,
  }));
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h3 className="m-0 text-sm font-medium">It can call</h3>
        {agent.calls.length === 0 ? (
          <p className="m-0 text-[13px] text-ink3">Nobody yet.</p>
        ) : (
          <Card className="overflow-hidden">
            <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
              {agent.calls.map((c) => (
                <Connection
                  key={c.agent}
                  name={name}
                  other={c.agent}
                  role={roleOf(outline, c.agent)}
                  hint={c.hint}
                  editLabel={`Edit when ${role} calls ${agentName(roleOf(outline, c.agent))}`}
                  onEdit={() => setHint({ caller: agent.id, agent: c.agent })}
                />
              ))}
            </ul>
          </Card>
        )}
        {agent.kind !== 'external' && (
          <Button
            variant="ghost"
            size="sm"
            className="-ml-1 self-start"
            onClick={() => setAdding(true)}
          >
            <Plus className="size-4" aria-hidden />
            Add an agent it can call
          </Button>
        )}
      </div>
      {/* The lead has no caller: the run itself starts it. */}
      {!agent.lead && (
        <div className="flex flex-col gap-2">
          <h3 className="m-0 text-sm font-medium">Called by</h3>
          <>
            {callers.length === 0 ? (
              <p className="m-0 text-[13px] text-ink2">Nobody calls it yet, so it never starts.</p>
            ) : (
              <Card className="overflow-hidden">
                <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
                  {callers.map((c) => (
                    <Connection
                      key={c.id}
                      name={name}
                      other={c.id}
                      role={roleOf(outline, c.id)}
                      hint={c.hint}
                      editLabel={`Edit when ${agentName(roleOf(outline, c.id))} calls ${role}`}
                      onEdit={() => setHint({ caller: c.id, agent: agent.id })}
                    />
                  ))}
                </ul>
              </Card>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="-ml-1 self-start"
              onClick={() => setLetting(true)}
            >
              <Plus className="size-4" aria-hidden />
              Let another agent call it
            </Button>
          </>
        </div>
      )}
      <ConnectionDialog
        open={!!hint}
        onClose={() => setHint(undefined)}
        document={document}
        changes={changes}
        agent={hint?.agent ?? ''}
        {...(hint ? { caller: hint.caller } : {})}
      />
      <ConnectionDialog
        open={letting}
        onClose={() => setLetting(false)}
        document={document}
        changes={changes}
        agent={agent.id}
      />
      <AddAgentDialog
        open={adding}
        onClose={() => setAdding(false)}
        name={name}
        document={document}
        options={options}
        changes={changes}
        caller={agent.id}
      />
    </div>
  );
}

// ---- more options -----------------------------------------------------------------------------------------------------

/** A titled part inside "More options", with its rows and its one add button. */
function Sub({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="flex scroll-mt-20 flex-col gap-2">
      <h3 className="m-0 text-sm font-medium">{title}</h3>
      {children}
    </section>
  );
}

function Rows({ children }: { children: ReactNode }) {
  return (
    <Card className="overflow-hidden">
      <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">{children}</ul>
    </Card>
  );
}

/** A row's "Remove", asked first. */
function useRemove(changes: StudioChanges) {
  const toast = useToast();
  const [asking, setAsking] = useState<{
    title: string;
    body: string;
    change: StudioChange;
    done: string;
  }>();
  const [busy, setBusy] = useState(false);
  const dialog = (
    <ConfirmDialog
      open={!!asking}
      title={asking?.title ?? ''}
      confirmLabel="Remove"
      busy={busy}
      onCancel={() => !busy && setAsking(undefined)}
      onConfirm={() => {
        if (!asking) return;
        setBusy(true);
        changes
          .send(asking.change)
          .then(() => toast.ok(asking.done))
          .catch((e: unknown) =>
            toast.error('It was not removed', e instanceof Error ? e.message : undefined),
          )
          .finally(() => {
            setBusy(false);
            setAsking(undefined);
          });
      }}
    >
      <p className="m-0">{asking?.body}</p>
    </ConfirmDialog>
  );
  return { ask: setAsking, dialog };
}

function ToolDialog({
  agent,
  changes,
  edit,
  onClose,
  onNeeds,
}: {
  agent: StudioOutlineAgent;
  changes: StudioChanges;
  /** The tool to change, as it is now. Absent: a new one. */
  edit?: { name: string; fields: ToolFields; approval: 'ask' | 'unattended' | undefined };
  onClose: () => void;
  /** Told, once it is added, which variables of the tool the agent has no secret for yet. */
  onNeeds: (variables: string[]) => void;
}) {
  const id = useId();
  const toast = useToast();
  const [toolName, setToolName] = useState(edit?.name ?? '');
  const was = edit?.fields;
  const [at, setAt] = useState<'url' | 'command'>(was?.at ?? 'url');
  const [url, setUrl] = useState(was?.url ?? '');
  const [type, setType] = useState<'http' | 'sse'>(was?.type ?? 'http');
  const [command, setCommand] = useState(was?.command ?? '');
  const [args, setArgs] = useState(was?.args.join('\n') ?? '');
  const [keys, setKeys] = useState(was?.keys.join(' ') ?? '');
  const [keyAs, setKeyAs] = useState<ToolKeyAs>(was?.keyAs ?? { in: 'bearer' });
  /** Chosen by the person, never for them: whether it may be used without asking. Only Claude can ask. */
  const [approval, setApproval] = useState(edit?.approval);
  const canAsk = agent.backend?.id === 'a2a-claude';
  const [tried, setTried] = useState(false);
  const send = useDialogSend(changes);
  const variables = [...new Set(keys.split(/[\s,]+/).filter(Boolean))];
  const badKey = variables.find((v) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v));
  const local = {
    name: !/^[A-Za-z0-9_-]+$/.test(toolName)
      ? 'Use letters, digits and hyphens'
      : toolName !== edit?.name && agent.tools.some((t) => t.name === toolName)
        ? `It already has a tool called ${toolName}`
        : undefined,
    url:
      at !== 'url'
        ? undefined
        : !url.trim()
          ? 'Give the address of the tool server'
          : keyInAddress(url)
            ? `Take ${keyInAddress(url)} out of the address, and name its key below`
            : undefined,
    keys: badKey
      ? 'Give the name of the key, like TAVILY_API_KEY, and not the key itself'
      : at === 'url' && variables.length > 1
        ? 'A tool at an address takes one key'
        : undefined,
    keyAs: at === 'url' && variables.length === 1 ? keyAsProblem(keyAs) : undefined,
    approval: canAsk && !approval ? 'Choose whether it asks' : undefined,
    command: at === 'command' && !command.trim() ? 'Give the command that starts it' : undefined,
  };
  const problem = (f: keyof typeof local) =>
    send.errors.fields[f] ?? (tried ? local[f] : undefined);
  const submit = () => {
    setTried(true);
    if (Object.values(local).some(Boolean)) return;
    const list = args
      .split('\n')
      .map((a) => a.trim())
      .filter(Boolean);
    const set: StudioChange = {
      op: 'setTool',
      agent: agent.id,
      name: toolName,
      approval: canAsk ? approval! : 'unattended',
      server:
        at === 'url'
          ? {
              ...(variables[0]
                ? addressWithKey(url.trim(), variables[0], keyAs)
                : { url: url.trim() }),
              type,
            }
          : {
              command: command.trim(),
              ...(list.length ? { args: list } : {}),
              ...(variables.length
                ? { env: Object.fromEntries(variables.map((v) => [v, `\${${v}}`])) }
                : {}),
            },
    };
    void send.run(
      // Under another name it is another entry, so the old one goes in the same save.
      edit && edit.name !== toolName
        ? [{ op: 'removeTool', agent: agent.id, name: edit.name }, set]
        : set,
      () => {
        toast.ok(edit ? `${toolName} saved` : `${toolName} added`);
        onClose();
        const given = new Set(agent.secrets.map((s) => s.variable));
        const waiting = variables.filter((v) => !given.has(v));
        if (waiting.length) onNeeds(waiting);
      },
    );
  };
  return (
    <FormDialog
      title={edit ? `Edit ${edit.name}` : 'Add a tool'}
      action={edit ? 'Save' : 'Add tool'}
      busy={send.busy}
      onClose={onClose}
      onSubmit={submit}
      error={send.errors.other}
    >
      <p className="m-0 text-[13px]">
        {edit
          ? 'What you change is new access: a person who may allow it is asked when you publish.'
          : 'A tool server (MCP). Adding one is new access: a person who may allow it is asked when you publish.'}
      </p>
      <Field label="Name" htmlFor={`${id}-name`} error={problem('name')}>
        <Input
          id={`${id}-name`}
          value={toolName}
          data-autofocus
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => setToolName(e.target.value)}
          aria-invalid={!!problem('name')}
          className="measured w-full"
        />
      </Field>
      <Segmented
        label="Where the tool is"
        value={at}
        onChange={setAt}
        options={[
          { value: 'url', label: 'It is at an address' },
          { value: 'command', label: 'It is a command to run' },
        ]}
      />
      {at === 'url' ? (
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
          <Field label="Address" htmlFor={`${id}-url`} error={problem('url')}>
            <Input
              id={`${id}-url`}
              type="url"
              inputMode="url"
              value={url}
              placeholder="https://"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setUrl(e.target.value)}
              aria-invalid={!!problem('url')}
              className="measured w-full"
            />
          </Field>
          <Field label="Kind" htmlFor={`${id}-type`}>
            <Select
              id={`${id}-type`}
              value={type}
              onChange={(e) => setType(e.target.value as 'http' | 'sse')}
              className="w-full"
            >
              <option value="http">http</option>
              <option value="sse">sse</option>
            </Select>
          </Field>
        </div>
      ) : (
        <>
          <Field label="Command" htmlFor={`${id}-cmd`} error={problem('command')}>
            <Input
              id={`${id}-cmd`}
              value={command}
              placeholder="npx"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setCommand(e.target.value)}
              aria-invalid={!!problem('command')}
              className="measured w-full"
            />
          </Field>
          <Field label="Arguments" htmlFor={`${id}-args`} hint="One per line." optional>
            <Textarea
              id={`${id}-args`}
              rows={3}
              value={args}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setArgs(e.target.value)}
              className="measured w-full"
            />
          </Field>
        </>
      )}
      <Field
        label="Key it needs"
        htmlFor={`${id}-keys`}
        optional
        hint="Its name, like TAVILY_API_KEY, as the tool’s page says. You give the key itself next"
        error={problem('keys')}
      >
        <Input
          id={`${id}-keys`}
          value={keys}
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => setKeys(e.target.value)}
          aria-invalid={!!problem('keys')}
          className="measured w-full"
        />
      </Field>
      {at === 'url' && variables.length > 0 && !badKey && (
        <KeyAsFields variable={variables[0]!} value={keyAs} onChange={setKeyAs} tried={tried} />
      )}
      {canAsk ? (
        <div className="flex flex-col gap-2">
          <span className="text-[13px] font-medium text-ink">When the agent uses it</span>
          <ChoiceList
            label="When the agent uses it"
            value={approval}
            onChange={setApproval}
            options={[
              {
                value: 'unattended',
                title: 'It does not ask',
                help: 'For a tool that only looks things up, like a web search',
              },
              {
                value: 'ask',
                title: 'It asks a person each time',
                help: 'For a tool that changes or sends something',
              },
            ]}
          />
          {problem('approval') && (
            <p role="alert" className="m-0 text-[13px] text-bad">
              {problem('approval')}
            </p>
          )}
        </div>
      ) : (
        <p className="m-0 text-[13px] text-ink2">
          {agent.backend?.label ?? 'This agent'} uses a tool without asking a person
        </p>
      )}
    </FormDialog>
  );
}

function SkillDialog({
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
  const [skill, setSkill] = useState('');
  const [when, setWhen] = useState('');
  const [body, setBody] = useState('');
  const [tried, setTried] = useState(false);
  const send = useDialogSend(changes);
  const local = {
    name: !/^[a-z0-9][a-z0-9-]*$/.test(skill)
      ? 'Use lowercase letters, digits and hyphens'
      : undefined,
    description: !when.trim() ? 'Say when the agent should use it' : undefined,
  };
  const problem = (f: keyof typeof local) =>
    send.errors.fields[f] ?? (tried ? local[f] : undefined);
  const submit = () => {
    setTried(true);
    if (Object.values(local).some(Boolean)) return;
    void send.run(
      { op: 'addSkill', agent: agent.id, name: skill, description: when.trim(), body },
      () => {
        toast.ok(`${skill} added`);
        onClose();
      },
    );
  };
  return (
    <FormDialog
      title="Add a skill"
      action="Add skill"
      busy={send.busy}
      onClose={onClose}
      onSubmit={submit}
      error={send.errors.other}
    >
      <Field label="Name" htmlFor={`${id}-name`} error={problem('name')}>
        <Input
          id={`${id}-name`}
          value={skill}
          data-autofocus
          placeholder="check-sources"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => setSkill(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))}
          aria-invalid={!!problem('name')}
          className="measured w-full"
        />
      </Field>
      <Field label="When to use it" htmlFor={`${id}-when`} error={problem('description')}>
        <Input
          id={`${id}-when`}
          value={when}
          maxLength={1000}
          onChange={(e) => setWhen(e.target.value)}
          aria-invalid={!!problem('description')}
          className="w-full"
        />
      </Field>
      <Field
        label="What it says"
        htmlFor={`${id}-body`}
        hint="Markdown is fine."
        error={send.errors.fields.body}
      >
        <Textarea
          id={`${id}-body`}
          rows={10}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          className="w-full"
        />
      </Field>
    </FormDialog>
  );
}

function RenameDialog({ name, agent, document, changes, onClose }: Part & { onClose: () => void }) {
  const id = useId();
  const toast = useToast();
  const navigate = useNavigate();
  const [to, setTo] = useState(agent.id);
  const [tried, setTried] = useState(false);
  const send = useDialogSend(changes);
  const taken = to !== agent.id && document.outline.agents.some((a) => a.id === to);
  const problem =
    send.errors.fields.to ??
    (tried ? (taken ? `There is already an agent called ${to}` : agentIdProblem(to)) : undefined);
  const submit = async () => {
    setTried(true);
    if (to === agent.id) return onClose();
    if (taken || agentIdProblem(to)) return;
    // What is still on its way names the agent by its old id: send it first.
    await changes.flush();
    void send.run({ op: 'renameAgent', id: agent.id, to }, () => {
      toast.ok(`Renamed to ${to}`);
      onClose();
      void navigate({
        to: '/studio/p/$name/agent/$agentId',
        params: { name, agentId: to },
        replace: true,
      });
    });
  };
  return (
    <FormDialog
      title={`Rename ${agent.id}`}
      action="Rename"
      busy={send.busy}
      onClose={onClose}
      onSubmit={() => void submit()}
      error={send.errors.other}
    >
      <Field
        label="New id"
        htmlFor={`${id}-to`}
        hint="It is renamed everywhere it is called. Start with a letter; use lowercase letters, digits and hyphens."
        error={problem}
      >
        <Input
          id={`${id}-to`}
          value={to}
          data-autofocus
          maxLength={63}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => setTo(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))}
          aria-invalid={!!problem}
          className="measured w-full"
        />
      </Field>
    </FormDialog>
  );
}

/** The variables an agent's tools and settings name that no secret is given for. */
const missingOf = (issues: readonly StudioIssue[]): string[] => [
  ...new Set(issues.flatMap((i) => (i.target?.variable ? [i.target.variable] : []))),
];

function MoreOptions(
  part: Part & {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** The variables it needs and has no secret for. */
    missing: string[];
    /** Opens the dialog that gives it a secret, for one variable or for any. */
    onGive: (variable?: string) => void;
  },
) {
  const { name, agent, document, changes, missing, onGive } = part;
  const toast = useToast();
  const navigate = useNavigate();
  const role = agent.role || agent.id;
  const remove = useRemove(changes);
  const [dialog, setDialog] = useState<
    'pick' | 'tool' | 'skill' | 'rename' | 'independent' | 'copy'
  >();
  const [bringing, setBringing] = useState(false);
  const [bringProblem, setBringProblem] = useState<string>();
  const home = useGitHome();
  const me = useMe();
  const admin = isAdmin(me.data?.roles);
  const hasHome = (home.data?.repositories.length ?? 0) > 0;
  const [asking, setAsking] = useState<'lead' | 'remove'>();
  const [busy, setBusy] = useState(false);
  const own = agent.kind === 'own';
  const config = configOf(document, agent.id);
  const [editing, setEditing] = useState<ComponentProps<typeof ToolDialog>['edit']>();
  const editTool = (tool: string) => {
    const mcp = config?.['mcp'] as Record<string, unknown> | undefined;
    const fields = readEntry(mcp?.[tool]);
    // More than the form can hold: opening it here would lose the rest, so the file is where it is changed.
    if (!fields) {
      toast.show({
        tone: 'info',
        title: `${tool} has settings the form cannot show`,
        detail: 'Change it in the pack file.',
      });
      void navigate({ to: '/studio/p/$name/file', params: { name } });
      return;
    }
    setEditing({ name: tool, fields, approval: claudeApproval(config, tool) });
  };
  const leadRole = roleOf(document.outline, document.outline.lead);

  const summary =
    [
      agent.tools.length > 0 && pluralise(agent.tools.length, 'tool'),
      agent.skills.length > 0 && pluralise(agent.skills.length, 'skill'),
      agent.secrets.length > 0 && pluralise(agent.secrets.length, 'secret'),
    ]
      .filter(Boolean)
      .join(', ') || 'No tools, skills or secrets';

  async function bringIn() {
    setBusy(true);
    setBringProblem(undefined);
    try {
      await changes.flush();
      await changes.send({ op: 'bringIntoPack', agent: agent.id });
      toast.ok(`${role} is part of this pack now`);
      setBringing(false);
    } catch (e) {
      setBringProblem(e instanceof Error ? e.message : 'It was not done.');
    } finally {
      setBusy(false);
    }
  }

  async function act(change: StudioChange, done: string, then?: () => void) {
    setBusy(true);
    try {
      await changes.flush();
      await changes.send(change);
      toast.ok(done);
      setAsking(undefined);
      then?.();
    } catch (e) {
      setAsking(undefined);
      toast.error('That was not done', e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Disclosure
      title="More options"
      summary={summary}
      open={part.open}
      onOpenChange={part.onOpenChange}
    >
      <div className="flex flex-col gap-8 pb-2">
        {own && (
          <Sub id="tools" title="Tools">
            <Rows>
              {/* Krama's own tool: given by Krama itself, so it has no remove. */}
              <li className="flex flex-col gap-0.5 p-3 md:p-4">
                <span className="text-sm">
                  {agent.lead ? 'Krama orchestration' : 'Attached files'}
                </span>
                <span className="text-[13px] text-ink3">Given by Krama, cannot be removed</span>
              </li>
              {agent.tools.map((t) => (
                <li key={t.name} className="flex items-start gap-2 p-3 md:p-4">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="measured text-sm break-all">{t.name}</span>
                    <span className="text-[13px] break-all text-ink2">
                      {t.runs === 'remote' ? 'Reaches ' : 'Runs '}
                      <span className="measured">{t.target}</span>
                    </span>
                  </div>
                  <Menu
                    label={`More for ${t.name}`}
                    items={[
                      { label: 'Edit', onSelect: () => editTool(t.name) },
                      {
                        label: 'Remove',
                        danger: true,
                        onSelect: () =>
                          remove.ask({
                            title: `Remove the tool ${t.name}?`,
                            body: `${role} can no longer use it.`,
                            change: { op: 'removeTool', agent: agent.id, name: t.name },
                            done: `${t.name} removed`,
                          }),
                      },
                    ]}
                  />
                </li>
              ))}
            </Rows>
            <Button size="sm" className="self-start" onClick={() => setDialog('pick')}>
              <Plus className="size-4" aria-hidden />
              Add a tool
            </Button>
          </Sub>
        )}
        {own && (
          <Sub id="skills" title="Skills">
            {agent.skills.length > 0 && (
              <Rows>
                {agent.skills.map((s) => (
                  <li key={s.path} className="flex items-start gap-2 p-3 md:p-4">
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="text-sm break-words">{s.name}</span>
                      <span className="measured text-xs break-all text-ink3">{s.path}</span>
                    </div>
                    <Menu
                      label={`More for ${s.name}`}
                      items={[
                        {
                          label: 'Remove',
                          danger: true,
                          onSelect: () =>
                            remove.ask({
                              title: `Remove the skill ${s.name}?`,
                              body: `${role} no longer uses it. Its files stay in the pack.`,
                              change: { op: 'removeSkill', agent: agent.id, path: s.path },
                              done: `${s.name} removed`,
                            }),
                        },
                      ]}
                    />
                  </li>
                ))}
              </Rows>
            )}
            <Button size="sm" className="self-start" onClick={() => setDialog('skill')}>
              <Plus className="size-4" aria-hidden />
              Add a skill
            </Button>
          </Sub>
        )}
        {own && (
          <Sub id="secrets" title="Secrets">
            {agent.secrets.length + missing.length > 0 && (
              <Rows>
                {missing.map((v) => (
                  <li key={v} className="flex flex-wrap items-center gap-2 p-3 md:p-4">
                    <span className="min-w-0 flex-1 text-sm break-words">
                      <span className="measured break-all">{v}</span> has no secret yet
                    </span>
                    <Button
                      size="sm"
                      className="pointer-coarse:h-11"
                      aria-label={`Give it ${v}`}
                      onClick={() => onGive(v)}
                    >
                      Give it the key
                    </Button>
                  </li>
                ))}
                {agent.secrets.map((s) => (
                  <li key={s.variable} className="flex items-start gap-2 p-3 md:p-4">
                    <span className="min-w-0 flex-1 pt-2 text-sm break-words">
                      <span className="measured break-all">{s.variable}</span> is given the secret{' '}
                      <span className="measured break-all">{s.secret}</span>
                    </span>
                    <Menu
                      label={`More for ${s.variable}`}
                      items={[
                        { label: 'Change', onSelect: () => onGive(s.variable) },
                        {
                          label: 'Remove',
                          danger: true,
                          onSelect: () =>
                            remove.ask({
                              title: `Stop giving ${s.variable} to ${role}?`,
                              body: `${role} no longer gets the secret ${s.secret}. The secret itself stays in Credentials.`,
                              change: { op: 'removeSecret', agent: agent.id, variable: s.variable },
                              done: `${s.variable} removed`,
                            }),
                        },
                      ]}
                    />
                  </li>
                ))}
              </Rows>
            )}
            <Button size="sm" className="self-start" onClick={() => onGive()}>
              <Plus className="size-4" aria-hidden />
              Give it a secret
            </Button>
          </Sub>
        )}
        {!own && (
          <Sub id="source" title="Where it comes from">
            {agent.kind === 'git' ? (
              <p className="measured m-0 text-[13px] break-all">{agent.source}</p>
            ) : (
              <div className="flex flex-col gap-1 text-[13px]">
                <span className="measured break-all">{agent.external?.agentCardUrl}</span>
                {agent.external?.auth && (
                  <span className="text-ink2">Sign-in: {agent.external.auth}</span>
                )}
              </div>
            )}
            {agent.kind === 'git' && (
              <>
                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                  <Button
                    size="sm"
                    className="w-full sm:w-auto"
                    onClick={() => {
                      setBringProblem(undefined);
                      setBringing(true);
                    }}
                  >
                    Bring it into this pack
                  </Button>
                  {!agent.home && (
                    <Button
                      size="sm"
                      className="w-full sm:w-auto"
                      disabled={!hasHome}
                      aria-describedby={hasHome ? undefined : 'studio-no-home'}
                      onClick={() => setDialog('copy')}
                    >
                      Make an editable copy
                    </Button>
                  )}
                </div>
                {!agent.home && !hasHome && (
                  <p id="studio-no-home" className="m-0 text-[13px] text-ink3">
                    An administrator sets up the{' '}
                    {admin ? <Link to="/settings/git-home">git home</Link> : 'git home'} first.
                  </p>
                )}
              </>
            )}
            <ReplaceButton {...part} label="Replace this agent…" />
          </Sub>
        )}
        {own && (
          <Sub id="independent" title="Use this agent in other packs">
            <p className="m-0 text-[13px] text-ink2">
              It gets a place of its own, outside this pack
            </p>
            <Button
              size="sm"
              className="self-start"
              disabled={!hasHome}
              aria-describedby={hasHome ? undefined : 'studio-no-home'}
              onClick={() => setDialog('independent')}
            >
              Make independent
            </Button>
            {!hasHome && (
              <p id="studio-no-home" className="m-0 text-[13px] text-ink3">
                An administrator sets up the{' '}
                {admin ? <Link to="/settings/git-home">git home</Link> : 'git home'} first.
              </p>
            )}
          </Sub>
        )}
        {agent.kind === 'git' && (
          <Sub id="independent" title="Use in other packs">
            <p className="m-0 text-[13px] text-ink2">Independent: other packs can use it.</p>
            <Disclosure quiet title="Details">
              <code className="measured block text-[13px] break-all whitespace-normal">
                {agent.source}
              </code>
            </Disclosure>
          </Sub>
        )}
        <Sub id="manage" title="Rename, lead, remove">
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => setDialog('rename')}>
              Rename
            </Button>
            {!agent.lead && (
              <Button size="sm" onClick={() => setAsking('lead')}>
                Make it the lead
              </Button>
            )}
            <Button
              variant="danger"
              size="sm"
              disabled={agent.lead}
              aria-describedby={agent.lead ? 'studio-lead-stays' : undefined}
              onClick={() => setAsking('remove')}
            >
              Remove from the team
            </Button>
          </div>
          {agent.lead && (
            <p id="studio-lead-stays" className="m-0 text-[13px] text-ink3">
              The lead cannot be removed. Make another agent the lead first.
            </p>
          )}
        </Sub>
      </div>
      {remove.dialog}
      {dialog === 'pick' && (
        <ToolPicker
          agent={agent}
          changes={changes}
          onClose={() => setDialog(undefined)}
          onNeeds={(variables) => onGive(variables[0])}
          onByHand={() => setDialog('tool')}
        />
      )}
      {dialog === 'tool' && (
        <ToolDialog
          agent={agent}
          changes={changes}
          onClose={() => setDialog(undefined)}
          onNeeds={(variables) => onGive(variables[0])}
        />
      )}
      {editing && (
        <ToolDialog
          key={editing.name}
          agent={agent}
          changes={changes}
          edit={editing}
          onClose={() => setEditing(undefined)}
          onNeeds={(variables) => onGive(variables[0])}
        />
      )}
      {dialog === 'skill' && (
        <SkillDialog agent={agent} changes={changes} onClose={() => setDialog(undefined)} />
      )}
      {dialog === 'rename' && <RenameDialog {...part} onClose={() => setDialog(undefined)} />}
      {dialog === 'independent' && (
        <MakeIndependentDialog
          agent={agent}
          changes={changes}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog === 'copy' && (
        <MakeIndependentDialog
          agent={agent}
          changes={changes}
          mode="copy"
          onClose={() => setDialog(undefined)}
        />
      )}
      <ConfirmDialog
        open={bringing}
        tone="primary"
        title={`Bring ${role} into this pack?`}
        confirmLabel="Bring it in"
        busy={busy}
        onCancel={() => !busy && setBringing(false)}
        onConfirm={() => void bringIn()}
      >
        <div className="flex flex-col gap-3">
          <p className="m-0">
            Its config and files are copied into this pack, and the pack stops naming the commit.
            The agent stays where it is, for other packs.
          </p>
          {bringProblem && <Notice tone="bad">{bringProblem}</Notice>}
        </div>
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === 'lead'}
        tone="primary"
        title={`Make ${role} the lead?`}
        confirmLabel="Make it the lead"
        busy={busy}
        onCancel={() => !busy && setAsking(undefined)}
        onConfirm={() => void act({ op: 'setLead', id: agent.id }, `${role} leads the team now`)}
      >
        <p className="m-0">
          Runs start with {role}, and it calls the others.{' '}
          {leadRole ? `${leadRole} stays on the team.` : ''}
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === 'remove'}
        title={`Remove ${role} from the team?`}
        confirmLabel="Remove from the team"
        busy={busy}
        onCancel={() => !busy && setAsking(undefined)}
        onConfirm={() =>
          void act(
            { op: 'removeAgent', id: agent.id },
            `${role} removed`,
            () => void navigate({ to: '/studio/p/$name', params: { name } }),
          )
        }
      >
        <p className="m-0">
          It is taken out of the pack and of every agent that calls it. The lead cannot be removed.
        </p>
      </ConfirmDialog>
    </Disclosure>
  );
}

// ---- the page ---------------------------------------------------------------------------------------------------------

function Problems({
  issues,
  onGive,
}: {
  issues: StudioIssue[];
  onGive: (variable: string) => void;
}) {
  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity !== 'error');
  const list = (items: StudioIssue[]) => (
    <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
      {items.map((i, n) => (
        <li key={n} className="flex flex-col items-start">
          <span className="text-ink">{i.message}</span>
          {i.target?.variable ? (
            <Button
              size="sm"
              className="mt-2 pointer-coarse:h-11"
              onClick={() => onGive(i.target!.variable!)}
            >
              Give it the key
            </Button>
          ) : (
            i.fix && <span>{i.fix}</span>
          )}
        </li>
      ))}
    </ul>
  );
  return (
    <div className="flex flex-col gap-3">
      {errors.length > 0 && (
        <Notice
          tone="bad"
          title={errors.length === 1 ? 'This needs fixing' : `${errors.length} things need fixing`}
        >
          {list(errors)}
        </Notice>
      )}
      {warnings.length > 0 && <Notice tone="warn">{list(warnings)}</Notice>}
    </div>
  );
}

/** One agent of a pack (UI-SPEC 6.1): what it does, its instructions, what it runs on, who it works with. */
export function StudioAgentPage() {
  const { name, agentId } = useParams({ from: '/studio/p/$name/agent/$agentId' });
  const hash = useRouterState({ select: (s) => s.location.hash });
  const document = useStudioDocument(name);
  const options = useStudioOptions();
  const changes = useStudioChanges(name);
  const agent = document.data ? agentOf(document.data.outline, agentId) : undefined;
  // Closed by default; open when the address points at something inside it, until the person closes it.
  const [moreChosen, setMore] = useState<boolean>();
  const more = moreChosen ?? IN_MORE.includes(hash);
  const ready = !!agent && !!options.data;
  /** Giving it a secret: for this variable, or for any (`''`). */
  const [giving, setGiving] = useState<string>();

  // A link to a part ("Open" on the Check tab) opens what holds it and takes the person there.
  useEffect(() => {
    if (!ready || !hash) return;
    const t = setTimeout(() => {
      window.document.getElementById(hash)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }, 60);
    return () => clearTimeout(t);
  }, [ready, hash]);

  const back = (
    <BackLink>
      <Link to="/studio/p/$name" params={{ name }}>
        {name}
      </Link>
    </BackLink>
  );

  const failed = document.error ?? options.error;
  if (failed)
    return (
      <Page width="narrow">
        <PageHeader title={agentId} back={back} />
        <LoadError
          error={failed}
          retry={() => {
            void document.refetch();
            void options.refetch();
          }}
        />
      </Page>
    );

  if (document.data && !agent)
    return (
      <Page width="narrow">
        <PageHeader title={agentId} back={back} />
        <Card>
          <EmptyState
            title="This agent is not in the pack"
            action={
              <LinkButton>
                <Link to="/studio/p/$name" params={{ name }}>
                  Back to the team
                </Link>
              </LinkButton>
            }
          >
            It may have been renamed or removed. The team shows who is in the pack now.
          </EmptyState>
        </Card>
      </Page>
    );

  const issues = sortIssues(
    (document.data?.issues ?? []).filter((i) => i.target?.agent === agentId),
  );
  const part: Part | undefined =
    agent && document.data && options.data
      ? { name, agent, document: document.data, options: options.data, changes }
      : undefined;

  if (!part)
    return (
      <Page width="narrow">
        <PageHeader title={agentId} back={back} sub={<RoleChip role={agentId} />} />
        <div className="flex flex-col gap-4" aria-busy="true">
          <Skeleton className="h-10 rounded-control" />
          <Skeleton className="h-64 rounded-control" />
          <Skeleton className="h-16 rounded-control" />
        </div>
      </Page>
    );

  return (
    // One page per agent: going from one to another (the browser's Back) must not carry a half-typed text over to it.
    <Page key={agentId} width="narrow">
      <div id="team" className="scroll-mt-20">
        <AgentHead {...part} back={back} startEditing={hash === 'team'} />
      </div>
      <div className="mt-6 flex flex-col gap-10">
        {issues.length > 0 && <Problems issues={issues} onGive={setGiving} />}
        <HomeNotices {...part} />
        <div id="instructions" className="scroll-mt-20">
          <Instructions {...part} />
        </div>
        <div id="runs_on" className="scroll-mt-20">
          <Section title="Runs on">
            <RunsOn {...part} />
          </Section>
        </div>
        <div id="calls" className="scroll-mt-20">
          <Section title="Who it works with">
            <WorksWith {...part} />
          </Section>
        </div>
        <div className="border-t border-line pt-4">
          <MoreOptions
            {...part}
            open={more}
            onOpenChange={setMore}
            missing={missingOf(issues)}
            onGive={(v) => setGiving(v ?? '')}
          />
        </div>
      </div>
      {giving !== undefined && (
        <SecretDialog
          key={giving}
          agent={part.agent}
          options={part.options}
          changes={changes}
          variable={giving || undefined}
          onClose={() => setGiving(undefined)}
        />
      )}
    </Page>
  );
}
