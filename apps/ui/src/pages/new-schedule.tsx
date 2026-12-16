import { Link, useNavigate } from '@tanstack/react-router';
import { ApiError } from '@kramahq/sdk';
import { ArrowLeft } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useCapabilities, useCreateSchedule, usePacks, useSchedulePreview } from '@/api/queries';
import { ALL_PROJECTS, useProject } from '@/app/project';
import { Button, Card, PageHeader, Segmented, Skeleton } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { relativeTime } from '@/lib/format';
import { RUN_ON_DEFAULT, RunOnFields, type RunOnValue } from '@/components/run-on';
import { browserZone, formatWhen, MISSED_LABEL, TRIGGER_LABEL, waitMinutes } from '@/lib/schedule';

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

const control = 'h-9 rounded-lg border bg-raised px-2.5 text-sm';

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

function Field({
  id,
  label,
  required,
  error,
  hint,
  children,
}: {
  id: string;
  label: string;
  required?: boolean;
  error: string | undefined;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex gap-1 text-sm font-medium">
        <label htmlFor={id}>{label}</label>
        {required && (
          <span className="text-bad" aria-hidden>
            *
          </span>
        )}
      </div>
      {children}
      {hint && !error && <span className="text-xs text-ink3">{hint}</span>}
      {error && (
        <span id={`${id}-error`} className="text-xs text-bad">
          {error}
        </span>
      )}
    </div>
  );
}

const described = (id: string, error: string | undefined) => ({
  'aria-invalid': error ? true : undefined,
  'aria-describedby': error ? `${id}-error` : undefined,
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
      <p className="m-0 text-sm text-ink3">
        A webhook has no fire times. It starts a run whenever a signed request arrives; the address
        is shown once the schedule is saved.
      </p>
    );
  if (!trigger || !settled)
    return <p className="m-0 text-sm text-ink3">Fill in the fields to see the next fire times.</p>;
  const pending = key !== JSON.stringify(trigger) || q.isFetching;
  if (pending && !q.data)
    return <p className="m-0 text-sm text-ink3">Working out the next times…</p>;
  if (q.isError) {
    const first = q.error instanceof ApiError ? q.error.problem?.errors?.[0]?.message : undefined;
    return (
      <p role="alert" className="m-0 text-sm text-bad">
        {first ?? q.error.message}
      </p>
    );
  }
  const zone = settled.type === 'cron' ? String(settled.timezone) : undefined;
  const times = q.data?.fireTimes ?? [];
  if (times.length === 0) return <p className="m-0 text-sm text-ink3">It would not fire again.</p>;
  return (
    <div>
      <div className="mb-1 text-[11px] tracking-wide text-ink3 uppercase">Next fire times</div>
      <ol aria-label="Next fire times" className="m-0 flex list-none flex-col gap-0.5 p-0 text-sm">
        {times.map((t) => (
          <li key={t} className="flex gap-3">
            <span className="font-mono text-xs">{formatWhen(t, zone)}</span>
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

  // An error belongs to what was typed when it came back; typing again clears that field's.
  const touch = (key: string) =>
    setErrors((e) => (key in e || 'form' in e ? { ...e, [key]: '', form: '' } : e));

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
          toast.error(
            'Could not create the schedule',
            Object.keys(fields).length ? 'Check the fields marked in red.' : e.message,
          );
        },
      },
    );
  }

  return (
    <div className="mx-auto flex max-w-3xl flex-col">
      <div className="px-4 pt-5 md:px-7">
        <Link
          to="/schedules"
          className="inline-flex items-center gap-1.5 text-sm text-ink2 no-underline hover:text-ink"
        >
          <ArrowLeft className="size-4" aria-hidden /> Schedules
        </Link>
      </div>
      <PageHeader
        title="New schedule"
        sub="Start a run by itself, on a timer or when a webhook is called."
      />
      <form
        className="flex flex-col gap-5 px-4 pb-10 md:px-7"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        noValidate
      >
        <Field id="sch-name" label="Name" required error={errors.name}>
          <input
            id="sch-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              touch('name');
            }}
            autoFocus
            placeholder="Nightly dependency check"
            className={cn(control, errors.name ? 'border-bad' : 'border-line2')}
            {...described('sch-name', errors.name)}
          />
        </Field>

        <Field id="sch-text" label="What should the team do?" required error={errors.text}>
          <textarea
            id="sch-text"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              touch('text');
            }}
            rows={5}
            placeholder="Describe the outcome you want, in your own words. Each run starts from this."
            className={cn(
              'rounded-card border bg-raised p-3.5 text-[15px] leading-relaxed',
              errors.text ? 'border-bad' : 'border-line2',
            )}
            {...described('sch-text', errors.text)}
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="sch-pack" label="Pack" error={errors.pack}>
            {packs.isLoading ? (
              <Skeleton className="h-9" />
            ) : (
              <select
                id="sch-pack"
                value={pack?.id ?? ''}
                onChange={(e) => {
                  setPackId(e.target.value);
                  touch('pack');
                }}
                className={cn(control, errors.pack ? 'border-bad' : 'border-line2')}
                {...described('sch-pack', errors.pack)}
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
          <Field id="sch-project" label="Project" error={errors.project}>
            <select
              id="sch-project"
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
              className={cn(control, errors.project ? 'border-bad' : 'border-line2')}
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
        </div>

        <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
          <legend className="mb-1 text-sm font-medium">When it runs</legend>
          <Segmented<Kind>
            label="Trigger type"
            value={kind}
            onChange={(k) => {
              setKind(k);
              touch('trigger');
            }}
            options={offered.map((k) => ({ value: k, label: TRIGGER_LABEL[k] }))}
          />
          {kind === 'cron' && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                id="sch-cron"
                label="Cron expression"
                error={errors.expression}
                hint="Minute, hour, day of month, month, day of week. For example 0 9 * * 1-5."
              >
                <input
                  id="sch-cron"
                  value={expression}
                  onChange={(e) => {
                    setExpression(e.target.value);
                    touch('expression');
                  }}
                  spellCheck={false}
                  placeholder="0 9 * * 1-5"
                  className={cn(
                    control,
                    'font-mono',
                    errors.expression ? 'border-bad' : 'border-line2',
                  )}
                  {...described('sch-cron', errors.expression)}
                />
              </Field>
              <Field id="sch-zone" label="Time zone" error={errors.zone}>
                <input
                  id="sch-zone"
                  value={zone}
                  onChange={(e) => {
                    setZone(e.target.value);
                    touch('zone');
                  }}
                  spellCheck={false}
                  className={cn(control, 'font-mono', errors.zone ? 'border-bad' : 'border-line2')}
                  {...described('sch-zone', errors.zone)}
                />
              </Field>
            </div>
          )}
          {kind === 'interval' && (
            <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4 sm:max-w-sm">
              <Field id="sch-every" label="Every" error={errors.every}>
                <input
                  id="sch-every"
                  inputMode="numeric"
                  value={every}
                  onChange={(e) => {
                    setEvery(e.target.value);
                    touch('every');
                  }}
                  className={cn(control, errors.every ? 'border-bad' : 'border-line2')}
                  {...described('sch-every', errors.every)}
                />
              </Field>
              <Field id="sch-unit" label="Unit" error={undefined}>
                <select
                  id="sch-unit"
                  value={unit}
                  onChange={(e) => setUnit(e.target.value as Unit)}
                  className={cn(control, 'border-line2')}
                >
                  <option value="min">minutes</option>
                  <option value="hr">hours</option>
                  <option value="day">days</option>
                </select>
              </Field>
            </div>
          )}
          {kind === 'once' && (
            <div className="sm:max-w-xs">
              <Field
                id="sch-at"
                label="Run at"
                error={errors.at}
                hint="In your time zone. A schedule that runs once pauses itself afterwards."
              >
                <input
                  id="sch-at"
                  type="datetime-local"
                  value={at}
                  onChange={(e) => {
                    setAt(e.target.value);
                    touch('at');
                  }}
                  className={cn(control, errors.at ? 'border-bad' : 'border-line2')}
                  {...described('sch-at', errors.at)}
                />
              </Field>
            </div>
          )}
          {kind === 'webhook' && (
            <div className="sm:max-w-sm">
              <Field
                id="sch-secret"
                label="Secret name"
                error={errors.secret}
                hint="The name of a secret held by the server. Senders sign each request with its value."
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
                  className={cn(
                    control,
                    'font-mono',
                    errors.secret ? 'border-bad' : 'border-line2',
                  )}
                  {...described('sch-secret', errors.secret)}
                />
              </Field>
            </div>
          )}
          {errors.trigger && <p className="m-0 text-xs text-bad">{errors.trigger}</p>}
          <Card className="bg-panel p-3.5">
            <Preview trigger={trigger} kind={kind} />
          </Card>
        </fieldset>

        <RunOnFields
          value={runOn}
          onChange={(v) => {
            setRunOn(v);
            touch('target');
          }}
          error={errors.target}
          hoursError={
            errors.hours ?? (hoursOk ? undefined : 'Enter hours between 1 minute and 7 days.')
          }
        />

        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="sch-overlap" label="If the last run is still going" error={errors.overlap}>
            <select
              id="sch-overlap"
              value={overlap}
              onChange={(e) => {
                setOverlap(e.target.value as 'skip' | 'allow');
                touch('overlap');
              }}
              className={cn(control, errors.overlap ? 'border-bad' : 'border-line2')}
              {...described('sch-overlap', errors.overlap)}
            >
              {OVERLAPS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </Field>
          <Field id="sch-missed" label="If fires were missed" error={errors.missed}>
            <select
              id="sch-missed"
              value={missed}
              onChange={(e) => {
                setMissed(e.target.value as 'catch_up' | 'drop');
                touch('missed');
              }}
              className={cn(control, errors.missed ? 'border-bad' : 'border-line2')}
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

        <div className="sm:max-w-xs">
          <Field
            id="sch-budget"
            label="Budget per run (USD)"
            required
            error={
              errors.budget || (budgetOk ? undefined : 'Enter the most one run may spend, above 0.')
            }
            hint="Required. Each run pauses when the spend reported for it reaches this cap."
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
              className={cn(control, errors.budget || !budgetOk ? 'border-bad' : 'border-line2')}
              {...described(
                'sch-budget',
                errors.budget || (budgetOk ? undefined : 'Enter the most one run may spend.'),
              )}
            />
          </Field>
        </div>

        {errors.form && (
          <p role="alert" className="m-0 text-sm text-bad">
            {errors.form}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            variant="primary"
            size="lg"
            disabled={!ready}
            aria-describedby={missing.length ? 'sch-missing' : undefined}
            busy={create.isPending}
          >
            Create schedule
          </Button>
          <Link to="/schedules" className="no-underline">
            <Button variant="ghost" size="lg">
              Cancel
            </Button>
          </Link>
          {missing.length > 0 && (
            <p id="sch-missing" className="m-0 basis-full text-sm text-ink2">
              To create the schedule, add {new Intl.ListFormat('en-GB').format(missing)}.
            </p>
          )}
        </div>
      </form>
    </div>
  );
}
