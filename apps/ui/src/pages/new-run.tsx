import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import type { DelegationMode, Pack } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { Sparkles } from 'lucide-react';
import { useId, useMemo, useState, type ClipboardEvent, type FormEvent } from 'react';
import { useCapabilities, useCreateRun, usePacks } from '@/api/queries';
import { ALL_PROJECTS, useProject } from '@/app/project';
import { TeamPanel } from '@/components/team-panel';
import { PackInputs } from '@/components/pack-inputs';
import { AttachFiles } from '@/components/attach-files';
import { AgentReadiness, ReadinessWarning, useReadiness } from '@/components/agent-readiness';
import { EmptyFigure } from '@/components/figures';
import { RunTarget } from '@/components/run-target';
import {
  Badge,
  Button,
  Card,
  Disclosure,
  EmptyState,
  Field,
  Notice,
  Page,
  PageHeader,
  Segmented,
  Skeleton,
  buttonStyle,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { formatSpend } from '@/lib/format';
import { useAttachments } from '@/lib/use-attachments';
import { inputModel, readInputs, type InputDraft } from '@/lib/pack-inputs';
import { INITIAL_TARGET, placementRequest, type RunTargetState } from '@/lib/placement';

/** History only: what runs of this pack have cost, as the providers reported it. No history, nothing is shown. */
function typical(p: Pack): string | undefined {
  const s = p.stats;
  if (!s || s.runs === 0 || s.avgCost === null || s.avgCost === undefined) return undefined;
  return `${formatSpend(s.avgCost)} per run, across ${s.runs} ${s.runs === 1 ? 'run' : 'runs'}`;
}

// A choice that is a whole card: the card is the target, and the chosen one has an ink edge.
const radioCard =
  'flex cursor-pointer items-start gap-3 rounded-control border border-line2 bg-raised p-3 transition-colors duration-150 hover:bg-hover has-[:checked]:border-ink has-[:checked]:bg-hover';

export function NewRunPage() {
  const id = useId();
  const navigate = useNavigate();
  const toast = useToast();
  const search = useSearch({ from: '/runs/new' });
  const packs = usePacks();
  const create = useCreateRun();
  const caps = useCapabilities();
  // Absent on a server that predates attachments: then there is nothing to show.
  const attach = caps.data?.features.attachments;
  const files = useAttachments(attach?.enabled ? attach : undefined);
  const [attachError, setAttachError] = useState<string | undefined>(undefined);
  const { selected, projects } = useProject();

  const installed = useMemo(
    () =>
      (packs.data?.items ?? []).filter(
        (p) => p.status === 'installed' || p.status === 'update_available',
      ),
    [packs.data],
  );

  const [text, setText] = useState('');
  const [packId, setPackId] = useState<string | undefined>(undefined);
  // Until you pick one here, the project is the one chosen in the sidebar.
  const [chosenProject, setProjectId] = useState<string | undefined>(undefined);
  const projectId = chosenProject ?? (selected === ALL_PROJECTS ? '' : selected);
  const project = projects.find((p) => p.id === projectId);
  const suggestedId =
    installed.find((p) => p.id === project?.defaultPackId)?.id ?? installed[0]?.id;
  // A link from a pack ("Start a run with this pack") names it in the address; it wins over the suggestion.
  const linkedId = installed.find((p) => p.id === search.pack)?.id;
  const [mode, setMode] = useState<'review' | 'autopilot'>('review');
  const [budget, setBudget] = useState<string>('');
  const [budgetLeft, setBudgetLeft] = useState(false);
  const [delegation, setDelegation] = useState<DelegationMode>('native');
  const [drafts, setDrafts] = useState<Record<string, InputDraft>>({});
  const [target, setTarget] = useState<RunTargetState>(INITIAL_TARGET);

  // Until you choose, the pack is the one the link named, or else the suggestion: the project's default.
  const chosenId = packId ?? linkedId ?? suggestedId;
  const pack = installed.find((p) => p.id === chosenId);
  const agentsReady = useReadiness(pack, target);
  const graph = !!pack?.orchestrator && !!pack.agents;
  const effectiveDelegation = graph ? 'native' : delegation;
  const inputKey = pack ? `${pack.id}@${pack.version}` : '';
  const model = useMemo(() => inputModel(pack?.inputsSchema ?? {}), [pack?.inputsSchema]);
  const draft = drafts[inputKey] ?? {};
  const inputs = readInputs(model, draft);

  const cap = Number(budget);
  const budgetOk = budget === '' || (Number.isFinite(cap) && cap > 0);
  const ready =
    text.trim().length > 0 &&
    !!pack &&
    pack.engine.compatible &&
    budgetOk &&
    inputs.errors.length === 0 &&
    !files.uploading;

  // One line beside Start: why it cannot start yet, or what happens when it does. The first reason wins.
  const why =
    text.trim().length === 0
      ? 'Say what the team should do to start'
      : !pack
        ? 'Choose a pack to start'
        : !pack.engine.compatible
          ? 'This pack cannot run on this server version'
          : inputs.errors.length > 0
            ? 'Fill in the pack inputs marked required'
            : !budgetOk
              ? 'The budget cap must be an amount above 0'
              : files.uploading
                ? 'Waiting for the files to finish uploading.'
                : 'Starts in planning. You can pause or stop at any time';

  const summary = [
    mode === 'review' ? 'Review' : 'Autopilot',
    budget !== '' && budgetOk ? `$${budget} cap` : 'pack default budget',
    project?.name ?? 'no project',
  ].join(', ');

  function start() {
    if (!pack || !ready || create.isPending) return;
    setAttachError(undefined);
    create.mutate(
      {
        packId: pack.id,
        input: {
          text: text.trim(),
          // Only finished uploads: a failed row is left behind.
          ...(attach?.enabled && files.ids.length ? { attachments: files.ids as never } : {}),
          ...(Object.keys(inputs.params).length ? { params: inputs.params } : {}),
        },
        mode,
        orchestrator: { delegation: effectiveDelegation },
        ...(placementRequest(target) ? { placement: placementRequest(target)! } : {}),
        ...(projectId ? { projectId: projectId as never } : {}),
        ...(budget !== '' ? { budget: { max: cap } } : {}),
      },
      {
        onSuccess: (run) => {
          // At its limit of active runs the organisation queues this one; say so in plain words, then show the run.
          if (run.status === 'queued')
            toast.show({
              tone: 'info',
              title: 'Your run is queued',
              detail: run.statusReason,
            });
          void navigate({ to: '/runs/$runId', params: { runId: run.id } });
        },
        onError: (e) => {
          // The server's word on the files goes next to them, not in a toast.
          const bad =
            e instanceof ApiError &&
            e.status === 422 &&
            e.problem?.errors?.find((x) => x.field.startsWith('input.attachments'));
          if (bad) setAttachError(bad.message);
          else if (e instanceof ApiError && e.status === 409)
            toast.error('This run cannot be placed', e.message);
          else if (e instanceof ApiError && e.problem?.code === 'quota_exceeded')
            toast.error('Your organisation is at a limit', e.message);
          else toast.error('Could not start the run', e.message);
        },
      },
    );
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    setBudgetLeft(true);
    start();
  }

  // A pasted image or file is attached; pasted text stays text.
  function paste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (!attach?.enabled) return;
    const data = e.clipboardData;
    const pasted = Array.from(data.files ?? []);
    if (pasted.length === 0 || data.getData('text/plain')) return;
    e.preventDefault();
    files.add(pasted);
  }

  const suggestion = !packId && !linkedId && suggestedId && (
    <span className="inline-flex items-center gap-1 font-normal text-ink3">
      <Sparkles className="size-3" aria-hidden /> suggested
      {project && project.defaultPackId === suggestedId
        ? ` as the default for ${project.name}`
        : project?.defaultPackId
          ? ', the project default is not installed'
          : ', the first installed pack'}
    </span>
  );

  return (
    <Page>
      <PageHeader
        title="New run"
        sub="Say what you want done. A team of agents plans it, and you stay in the loop"
      />
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] lg:items-start">
        <form onSubmit={submit} className="flex min-w-0 flex-col gap-6" noValidate>
          <Field label="What should the team do?" htmlFor={`${id}-text`}>
            <textarea
              id={`${id}-text`}
              autoFocus
              value={text}
              onChange={(e) => setText(e.target.value)}
              onPaste={paste}
              rows={5}
              placeholder="Describe the outcome you want, in your own words. Link a ticket or paste the details if there are any."
              className="w-full"
            />
          </Field>

          {attach?.enabled && (
            <AttachFiles
              rows={files.rows}
              notices={files.notices}
              serverError={attachError}
              maxBytes={attach.maxBytes}
              onAdd={(f) => {
                setAttachError(undefined);
                files.add(f);
              }}
              onRemove={files.remove}
              onRetry={files.retry}
            />
          )}

          <fieldset className="m-0 flex min-w-0 flex-col border-0 p-0">
            <legend className="label mb-2 flex flex-wrap items-center gap-x-2 p-0">
              Pack
              {suggestion}
            </legend>
            {packs.isLoading ? (
              <div className="grid gap-2 sm:grid-cols-2">
                <Skeleton className="h-20" />
                <Skeleton className="h-20" />
              </div>
            ) : installed.length === 0 ? (
              <Card>
                <EmptyState
                  art={<EmptyFigure name="packs" />}
                  title="No packs are installed yet"
                  action={
                    <Link to="/packs" className={buttonStyle()}>
                      Go to packs
                    </Link>
                  }
                >
                  A pack is the team that does the work. Install one to start a run
                </EmptyState>
              </Card>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {installed.map((p) => (
                  <label key={p.id} className={radioCard}>
                    <input
                      type="radio"
                      name="pack"
                      checked={p.id === chosenId}
                      onChange={() => setPackId(p.id)}
                      className="mt-1"
                    />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-medium">{p.name}</span>
                        <span className="measured text-[13px] text-ink3">{p.version}</span>
                      </span>
                      {p.description && (
                        <span className="line-clamp-2 text-[13px] text-ink2">{p.description}</span>
                      )}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </fieldset>

          {/* A pack that declares no inputs needs only the request text: no empty JSON box. */}
          {pack && Object.keys(pack.inputsSchema ?? {}).length > 0 && (
            <PackInputs
              model={model}
              draft={draft}
              errors={inputs.errors}
              onChange={(next) => setDrafts((current) => ({ ...current, [inputKey]: next }))}
            />
          )}
          {pack && !pack.engine.compatible && (
            <Notice tone="bad">
              This pack requires a different engine version. Update the pack or server before
              starting.
            </Notice>
          )}

          <Disclosure title="More options" summary={summary}>
            <div className="flex flex-col gap-5">
              <Field label="Project" htmlFor={`${id}-project`}>
                <select
                  id={`${id}-project`}
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  className="w-full sm:w-72"
                >
                  <option value="">No project</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>

              <div className="flex flex-col items-start gap-1.5">
                <span className="label">Mode</span>
                <Segmented
                  label="Mode"
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: 'review', label: 'Review' },
                    { value: 'autopilot', label: 'Autopilot' },
                  ]}
                />
                <p className="m-0 text-[13px] text-ink2">
                  {mode === 'review'
                    ? pack?.methodology
                      ? 'Review pauses for the pack’s required reviews and decisions requested by agents.'
                      : 'Review asks a person for one final approval before the run completes, and pauses for decisions requested by agents.'
                    : 'Autopilot skips optional reviews. Required decisions still pause the run.'}
                </p>
              </div>

              <Field
                label="Budget cap (USD)"
                htmlFor={`${id}-budget`}
                hint="Leave empty to use the pack's default"
                error={budgetLeft && !budgetOk ? 'Enter an amount above 0' : undefined}
              >
                <input
                  id={`${id}-budget`}
                  inputMode="decimal"
                  value={budget}
                  onChange={(e) => setBudget(e.target.value)}
                  onBlur={() => setBudgetLeft(true)}
                  placeholder="Pack default"
                  aria-invalid={budgetLeft && !budgetOk}
                  className="measured w-40"
                />
              </Field>

              <RunTarget pack={pack} value={target} onChange={setTarget} />

              <div className="flex flex-col items-start gap-1.5">
                <span className="label">Delegation</span>
                {graph ? (
                  <p className="m-0 text-sm text-ink2">Native agent calls, required by this pack</p>
                ) : (
                  <Segmented
                    label="Delegation"
                    value={delegation}
                    onChange={setDelegation}
                    options={[
                      { value: 'native', label: 'Native agent calls' },
                      { value: 'krama', label: 'Krama relay' },
                    ]}
                  />
                )}
                <p className="m-0 text-[13px] text-ink2">
                  {effectiveDelegation === 'native'
                    ? 'Agents call their assigned teammates directly. Budget limits act on reported usage; a call may already be in progress.'
                    : 'The orchestrator asks Krama to dispatch its worker calls. Krama checks the budget before dispatch.'}
                </p>
              </div>
            </div>
          </Disclosure>

          <ReadinessWarning items={agentsReady} />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              disabled={!ready}
              busy={create.isPending}
              className="max-sm:w-full"
            >
              Start run
            </Button>
            <span className="text-[13px] text-ink2">{why}</span>
          </div>
        </form>

        {pack && (
          <aside className="flex min-w-0 flex-col gap-4 lg:sticky lg:top-6">
            <TeamPanel pack={pack} />
            <Card className="flex flex-col gap-2 p-4">
              <div className="label">Typical for this pack</div>
              {typical(pack) ? (
                <div className="text-sm">{typical(pack)}</div>
              ) : (
                <div className="text-sm text-ink3">No history yet, so nothing to compare with.</div>
              )}
              <div className="text-[13px] text-ink3">
                From past runs only. Cost is shown when the provider reports it
              </div>
              {pack.tags.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {pack.tags.map((t) => (
                    <Badge key={t}>{t}</Badge>
                  ))}
                </div>
              )}
            </Card>
            <AgentReadiness items={agentsReady} />
          </aside>
        )}
      </div>
    </Page>
  );
}
