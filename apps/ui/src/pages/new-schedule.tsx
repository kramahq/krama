import { Link, useNavigate } from '@tanstack/react-router';
import { ApiError } from '@kramahq/sdk';
import { useEffect, useMemo, useState } from 'react';
import { useCapabilities, useCreateSchedule, usePacks, useSchedulePreview } from '@/api/queries';
import { ALL_PROJECTS, useProject } from '@/app/project';
import { RUN_ON_DEFAULT, RunOnFields, type RunOnValue } from '@/components/run-on';
import {
  BackLink,
  Button,
  Card,
  Chip,
  Disclosure,
  Field,
  Page,
  PageHeader,
  Segmented,
  Skeleton,
  buttonStyle,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { relativeTime } from '@/lib/format';
import {
  browserZone,
  cronInWords,
  formatWhen,
  MISSED_LABEL,
  TRIGGER_LABEL,
  waitMinutes,
} from '@/lib/schedule';

type Kind = 'cron' | 'interval' | 'once' | 'webhook';
const KINDS: readonly Kind[] = ['cron', 'interval', 'once', 'webhook'];
const UNITS = { min: 60, hr: 3600, day: 86_400 } as const;
type Unit = keyof typeof UNITS;

// The server accepts these two today; "queue" and "cancel_previous" are in the contract but refused.
const OVERLAPS: { value: 'skip' | 'allow'; label: string }[] = [
  { value: 'skip', label: 'Skip it while the last run is still going' },
  { value: 'allow', label: 'Start another run anyway' },
];
const MISSED: ('catch_up' | 'drop')[] = ['catch_up', 'drop'];

/** The usual shapes, so most people never type cron. Nothing is filled in until one is picked. */
const CRON_PRESETS: { label: string; expression: string }[] = [
  { label: 'Weekdays at 9:00', expression: '0 9 * * 1-5' },
  { label: 'Every day at 9:00', expression: '0 9 * * *' },
  { label: 'Mondays at 9:00', expression: '0 9 * * 1' },
  { label: 'Every hour', expression: '0 * * * *' },
];

const CRON_HINT = 'Minute, hour, day of month, month, day of week. For example 0 9 * * 1-5.';

// The fields that live under "More options": an error in one of them opens it.
const MORE_KEYS = ['project', 'overlap', 'missed', 'target', 'hours'];

/** Where an error the server reports for a field (`trigger.expression`) belongs on this form. */
function formKey(field: string): string {
  if (field === 'trigger.expression') return 'expression';
  if (field === 'trigger.timezone') return 'zone';
  if (field === 'trigger.everySeconds') return 'every';
  if (field === 'trigger.at') return 'at';
  if (field === 'trigger.secretRef') return 'secret';
  if (field === 'trigger' || field.startsWith('trigger.')) return 'trigger';
  if (field === 'pack' || field.startsWith('pack.')) return 'pack';
  if (field === 'input' || field.startsWith('input.')) return 'text';
  if (field === 'budget' || field.startsWith('budget.')) return 'budget';
  if (field === 'policies.overlap') return 'overlap';
  if (field === 'policies.missedFire') return 'missed';
  if (field === 'target' || field.startsWith('target.')) return 'target';
  if (field === 'offline.waitMinutes') return 'hours';
  if (field.startsWith('offline')) return 'target';
  if (field === 'projectId') return 'project';
  if (field === 'name') return 'name';
  return 'form';
}

function problemMap(e: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (e instanceof ApiError)
    for (const { field, message } of e.problem?.errors ?? []) {
      const key = formKey(field);
      out[key] = out[key] ? `${out[key]} ${message}` : message;
    }
  return out;
}

const useDebounced = <T,>(value: T, ms: number): T => {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
};

/** The wiring a control needs so a screen reader reads its error, or its hint when there is no error. */
const described = (id: string, error: string | undefined, hint?: boolean) => ({
  'aria-invalid': error ? true : undefined,
  'aria-describedby': error ? `${id}-error` : hint ? `${id}-hint` : undefined,
});

function Preview({ trigger, kind }: { trigger: Record<string, unknown> | undefined; kind: Kind }) {
  // Asked a moment after the last keystroke, so typing a cron expression does not send a request per letter.
  const key = useDebounced(trigger ? JSON.stringify(trigger) : '', 450);
  const settled = useMemo(
    () => (key ? (JSON.parse(key) as Record<string, unknown>) : undefined),
    [key],
  );
  const q = useSchedulePreview(kind === 'webhook' ? undefined : settled);

  if (kind === 'webhook')
    return (
      <p className="m-0 text-[13px] text-ink2">
        A webhook has no fire times. It starts a run whenever a signed request arrives; the address
        is shown once the schedule is saved.
      </p>
    );
  if (!trigger || !settled)
    return (
      <p className="m-0 text-[13px] text-ink3">Fill in the fields to see the next fire times</p>
    );
  const pending = key !== JSON.stringify(trigger) || q.isFetching;
  if (pending && !q.data)
    return <p className="m-0 text-[13px] text-ink3">Working out the next times…</p>;
  if (q.isError) {
    const first = q.error instanceof ApiError ? q.error.problem?.errors?.[0]?.message : undefined;
    return (
      <p role="alert" className="m-0 text-[13px] text-bad">
        {first ?? q.error.message}
      </p>
    );
  }
  const zone = settled.type === 'cron' ? String(settled.timezone) : undefined;
  const times = q.data?.fireTimes ?? [];
  if (times.length === 0)
    return <p className="m-0 text-[13px] text-ink3">It would not fire again</p>;
  return (
    <div className="flex flex-col gap-2">
      <div className="label">Next fire times</div>
      <ol aria-label="Next fire times" className="m-0 flex list-none flex-col gap-1 p-0">
        {times.map((t) => (
          <li key={t} className="flex flex-wrap items-baseline gap-x-3">
            <span className="measured text-[13px] text-ink">{formatWhen(t, zone)}</span>
            <span className="text-xs text-ink3">{relativeTime(t)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function NewSchedulePage() {
  const navigate = useNavigate();
  const toast = useToast();
  const packs = usePacks();
  const caps = useCapabilities();
  const create = useCreateSchedule();
  const { selected, projects } = useProject();

  const installed = useMemo(
    () =>
      (packs.data?.items ?? []).filter(
        (p) => p.status === 'installed' || p.status === 'update_available',
      ),
    [packs.data],
  );
  // What this server can start by itself. While that is loading, offer all four, as the menu does.
  const offered = useMemo(() => {
    const t = caps.data?.features.schedules.triggers;
    return t ? KINDS.filter((k) => t.includes(k)) : KINDS;
  }, [caps.data]);

  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [packId, setPackId] = useState<string | undefined>(undefined);
  const [chosenProject, setProjectId] = useState<string | undefined>(undefined);
  const [chosenKind, setKind] = useState<Kind>('cron');
  const [expression, setExpression] = useState('');
  const [zone, setZone] = useState(browserZone());
  const [every, setEvery] = useState('15');
  const [unit, setUnit] = useState<Unit>('min');
  const [at, setAt] = useState('');
  const [secret, setSecret] = useState('');
  const [overlap, setOverlap] = useState<'skip' | 'allow'>('skip');
  const [missed, setMissed] = useState<'catch_up' | 'drop'>('catch_up');
  const [runOn, setRunOn] = useState<RunOnValue>(RUN_ON_DEFAULT);
  // A real value, not a placeholder: what is shown is what is sent.
  const [budget, setBudget] = useState('5');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [more, setMore] = useState(false);

  const kind = offered.includes(chosenKind) ? chosenKind : (offered[0] ?? 'cron');
  const projectId = chosenProject ?? (selected === ALL_PROJECTS ? '' : selected);
  const pack = installed.find((p) => p.id === (packId ?? installed[0]?.id));

  const trigger = useMemo((): Record<string, unknown> | undefined => {
    switch (kind) {
      case 'cron':
        return expression.trim() && zone.trim()
          ? { type: 'cron', expression: expression.trim(), timezone: zone.trim() }
          : undefined;
      case 'interval': {
        const n = Number(every);
        return Number.isInteger(n) && n > 0
          ? { type: 'interval', everySeconds: n * UNITS[unit] }
          : undefined;
      }
      case 'once': {
        const d = new Date(at);
        return at && !Number.isNaN(d.getTime()) ? { type: 'once', at: d.toISOString() } : undefined;
      }
      case 'webhook':
        // The address is worked out by the server from the schedule's id; what is sent here is ignored.
        return secret.trim() ? { type: 'webhook', url: '', secretRef: secret.trim() } : undefined;
    }
  }, [kind, expression, zone, every, unit, at, secret]);

  const minutes = waitMinutes(runOn.hours);
  const hoursOk = !runOn.runnerId || runOn.policy === 'skip' || minutes !== undefined;
  const cap = Number(budget);
  const budgetOk = budget.trim() !== '' && Number.isFinite(cap) && cap > 0;
  const ready =
    name.trim() !== '' &&
    text.trim() !== '' &&
    !!pack &&
    !!trigger &&
    budgetOk &&
    hoursOk &&
    !create.isPending;

  // Why Create is off, in the order of the form, so a disabled button is never a puzzle.
  const missing = [
    name.trim() === '' && 'a name',
    text.trim() === '' && 'what the team should do',
    !pack && !packs.isLoading && 'a pack',
    !trigger && 'when it runs',
    !hoursOk && 'how long to wait for the machine',
    !budgetOk && 'a budget per run above 0',
  ].filter((m): m is string => !!m);

  const words = kind === 'cron' ? cronInWords(expression) : undefined;
  const projectName = projects.find((p) => p.id === projectId)?.name;
  const moreSummary = [
    overlap === 'skip'
      ? 'Skips a run while the last is going'
      : 'Starts another run while the last is going',
    runOn.runnerId ? 'runs on your computer' : 'runs wherever Krama places it',
    projectName && `in ${projectName}`,
  ]
    .filter(Boolean)
    .join(', ');

  // An error belongs to what was typed when it came back; typing again clears that field's.
  const touch = (key: string) =>
    setErrors((e) => (key in e || 'form' in e ? { ...e, [key]: '', form: '' } : e));

  const budgetError =
    errors.budget || (budgetOk ? undefined : 'Enter the most one run may spend, above 0.');
  const hoursError =
    errors.hours || (hoursOk ? undefined : 'Enter hours between 1 minute and 7 days.');

  function submit() {
    if (!ready || !pack || !trigger) return;
    setErrors({});
    create.mutate(
      {
        name: name.trim(),
        pack: { id: pack.id, pin: 'latest' },
        ...(projectId ? { projectId } : {}),
        trigger,
        input: { text: text.trim() },
        policies: { overlap, missedFire: missed, maxConcurrent: 1 },
        budget: { perRun: { amount: cap, currency: 'USD' } },
        ...(runOn.runnerId
          ? {
              target: { type: 'runner' as const, runnerId: runOn.runnerId },
              offline: {
                policy: runOn.policy,
                ...(runOn.policy !== 'skip' && minutes ? { waitMinutes: minutes } : {}),
              },
            }
          : {}),
      },
      {
        onSuccess: (s) => {
          toast.ok('Schedule created', s.name);
          void navigate({ to: '/schedules/$scheduleId', params: { scheduleId: s.id } });
        },
        onError: (e) => {
          const fields = problemMap(e);
          setErrors(fields);
          if (MORE_KEYS.some((k) => fields[k])) setMore(true);
          toast.error(
            'Could not create the schedule',
            Object.keys(fields).length ? 'Check the fields marked in red.' : e.message,
          );
        },
      },
    );
  }

  return (
    <Page width="narrow">
      <PageHeader
        title="New schedule"
        sub="Start a run by itself, on a timer or when a webhook is called"
        back={
          <BackLink>
            <Link to="/schedules">Schedules</Link>
          </BackLink>
        }
      />
      <form
        className="flex flex-col gap-6"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        noValidate
      >
        <Field label="Name" htmlFor="sch-name" error={errors.name || undefined}>
          <input
            id="sch-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              touch('name');
            }}
            autoFocus
            placeholder="Nightly dependency check"
            className="w-full"
            {...described('sch-name', errors.name)}
          />
        </Field>

        <Field label="What should the team do?" htmlFor="sch-text" error={errors.text || undefined}>
          <textarea
            id="sch-text"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              touch('text');
            }}
            rows={5}
            placeholder="Describe the outcome you want, in your own words. Each run starts from this."
            className="w-full"
            {...described('sch-text', errors.text)}
          />
        </Field>

        <Field
          label="Pack"
          htmlFor="sch-pack"
          error={errors.pack || undefined}
          hint="The team that does the work"
        >
          {packs.isLoading ? (
            <Skeleton className="h-9 sm:max-w-sm" />
          ) : (
            <select
              id="sch-pack"
              value={pack?.id ?? ''}
              onChange={(e) => {
                setPackId(e.target.value);
                touch('pack');
              }}
              className="w-full sm:max-w-sm"
              {...described('sch-pack', errors.pack, true)}
            >
              {installed.length === 0 && <option value="">No packs are installed</option>}
              {installed.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} {p.version}
                </option>
              ))}
            </select>
          )}
        </Field>

        <fieldset className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
          <legend className="mb-3 p-0 text-base font-medium">When it runs</legend>
          <Segmented<Kind>
            label="Trigger type"
            value={kind}
            onChange={(k) => {
              setKind(k);
              touch('trigger');
            }}
            options={offered.map((k) => ({ value: k, label: TRIGGER_LABEL[k] }))}
            className="self-start"
          />
          {kind === 'cron' && (
            <>
              <div className="scroll-thin -mx-4 flex gap-2 overflow-x-auto px-4 sm:mx-0 sm:flex-wrap sm:px-0">
                {CRON_PRESETS.map((p) => (
                  <Chip
                    key={p.expression}
                    active={expression.trim() === p.expression}
                    onClick={() => {
                      setExpression(p.expression);
                      touch('expression');
                    }}
                  >
                    {p.label}
                  </Chip>
                ))}
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label="Cron expression"
                  htmlFor="sch-cron"
                  error={errors.expression || undefined}
                  hint={words ? `In words: ${words}` : CRON_HINT}
                >
                  <input
                    id="sch-cron"
                    value={expression}
                    onChange={(e) => {
                      setExpression(e.target.value);
                      touch('expression');
                    }}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="0 9 * * 1-5"
                    className="measured w-full"
                    {...described('sch-cron', errors.expression, true)}
                  />
                </Field>
                <Field label="Time zone" htmlFor="sch-zone" error={errors.zone || undefined}>
                  <input
                    id="sch-zone"
                    value={zone}
                    onChange={(e) => {
                      setZone(e.target.value);
                      touch('zone');
                    }}
                    spellCheck={false}
                    className="measured w-full"
                    {...described('sch-zone', errors.zone)}
                  />
                </Field>
              </div>
            </>
          )}
          {kind === 'interval' && (
            <div className="grid grid-cols-2 gap-4 sm:max-w-sm">
              <Field label="Every" htmlFor="sch-every" error={errors.every || undefined}>
                <input
                  id="sch-every"
                  inputMode="numeric"
                  value={every}
                  onChange={(e) => {
                    setEvery(e.target.value);
                    touch('every');
                  }}
                  className="measured w-full"
                  {...described('sch-every', errors.every)}
                />
              </Field>
              <Field label="Unit" htmlFor="sch-unit">
                <select
                  id="sch-unit"
                  value={unit}
                  onChange={(e) => setUnit(e.target.value as Unit)}
                  className="w-full"
                >
                  <option value="min">minutes</option>
                  <option value="hr">hours</option>
                  <option value="day">days</option>
                </select>
              </Field>
            </div>
          )}
          {kind === 'once' && (
            <Field
              label="Run at"
              htmlFor="sch-at"
              error={errors.at || undefined}
              hint="In your time zone. A schedule that runs once pauses itself afterwards"
              className="sm:max-w-xs"
            >
              <input
                id="sch-at"
                type="datetime-local"
                value={at}
                onChange={(e) => {
                  setAt(e.target.value);
                  touch('at');
                }}
                className="w-full"
                {...described('sch-at', errors.at, true)}
              />
            </Field>
          )}
          {kind === 'webhook' && (
            <Field
              label="Secret name"
              htmlFor="sch-secret"
              error={errors.secret || undefined}
              hint="The name of a secret held by the server. Senders sign each request with its value"
              className="sm:max-w-sm"
            >
              <input
                id="sch-secret"
                value={secret}
                onChange={(e) => {
                  setSecret(e.target.value);
                  touch('secret');
                }}
                spellCheck={false}
                placeholder="github-webhook"
                className="measured w-full"
                {...described('sch-secret', errors.secret, true)}
              />
            </Field>
          )}
          {errors.trigger && <p className="m-0 text-[13px] text-bad">{errors.trigger}</p>}
          <Card className="bg-panel p-4">
            <Preview trigger={trigger} kind={kind} />
          </Card>
        </fieldset>

        <Field
          label="Budget per run (USD)"
          htmlFor="sch-budget"
          error={budgetError}
          hint="Each run pauses when the spend reported for it reaches this cap"
        >
          <input
            id="sch-budget"
            inputMode="decimal"
            value={budget}
            onChange={(e) => {
              setBudget(e.target.value);
              touch('budget');
            }}
            required
            className="measured w-40"
            {...described('sch-budget', budgetError, true)}
          />
        </Field>

        <div className="border-t border-line pt-2">
          <Disclosure title="More options" summary={moreSummary} open={more} onOpenChange={setMore}>
            <div className="flex flex-col gap-6 pb-2">
              <Field label="Project" htmlFor="sch-project" error={errors.project || undefined}>
                <select
                  id="sch-project"
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  className="w-full sm:max-w-sm"
                  {...described('sch-project', errors.project)}
                >
                  <option value="">No project</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label="If the last run is still going"
                  htmlFor="sch-overlap"
                  error={errors.overlap || undefined}
                >
                  <select
                    id="sch-overlap"
                    value={overlap}
                    onChange={(e) => {
                      setOverlap(e.target.value as 'skip' | 'allow');
                      touch('overlap');
                    }}
                    className="w-full"
                    {...described('sch-overlap', errors.overlap)}
                  >
                    {OVERLAPS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field
                  label="If fires were missed"
                  htmlFor="sch-missed"
                  error={errors.missed || undefined}
                >
                  <select
                    id="sch-missed"
                    value={missed}
                    onChange={(e) => {
                      setMissed(e.target.value as 'catch_up' | 'drop');
                      touch('missed');
                    }}
                    className="w-full"
                    {...described('sch-missed', errors.missed)}
                  >
                    {MISSED.map((m) => (
                      <option key={m} value={m}>
                        {MISSED_LABEL[m]}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <RunOnFields
                value={runOn}
                onChange={(v) => {
                  setRunOn(v);
                  touch('target');
                }}
                error={errors.target || undefined}
                hoursError={hoursError || undefined}
              />
            </div>
          </Disclosure>
        </div>

        {errors.form && (
          <p role="alert" className="m-0 text-sm text-bad">
            {errors.form}
          </p>
        )}
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
          <Button
            type="submit"
            variant="primary"
            size="lg"
            disabled={!ready}
            aria-describedby={missing.length ? 'sch-missing' : undefined}
            busy={create.isPending}
            className="w-full sm:w-auto"
          >
            Create schedule
          </Button>
          <Link to="/schedules" className={buttonStyle({ variant: 'ghost', size: 'lg' })}>
            Cancel
          </Link>
          {missing.length > 0 && (
            <p id="sch-missing" className="m-0 text-[13px] text-ink2 sm:basis-full">
              To create the schedule, add {new Intl.ListFormat('en-GB').format(missing)}.
            </p>
          )}
        </div>
      </form>
    </Page>
  );
}
