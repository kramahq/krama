import { useRunners, useMe } from '@/api/queries';
import { cn } from '@/lib/cn';
import { isAdmin, runnerAwakeRows, runnerAwakeText, type RunnerView } from '@/lib/runners';
import {
  DEFAULT_WAIT_HOURS,
  OFFLINE_LABEL,
  RUN_ON_EXPLANATION,
  offlineHelp,
  type OfflinePolicy,
} from '@/lib/schedule';

const control = 'h-9 rounded-lg border border-line2 bg-raised px-2.5 text-sm';

export interface RunOnValue {
  /** The runner id, or '' for wherever Krama places it. */
  runnerId: string;
  policy: OfflinePolicy;
  /** Hours, as typed. */
  hours: string;
}

export const RUN_ON_DEFAULT: RunOnValue = {
  runnerId: '',
  policy: 'wait',
  hours: String(DEFAULT_WAIT_HOURS),
};

/**
 * "Run on" for a new schedule: wherever Krama places it, or one of your own computers. Picking a computer shows what that
 * means in plain words and what to do when it is away; administrators also get the exact policy under "Details".
 */
export function RunOnFields({
  value,
  onChange,
  error,
  hoursError,
}: {
  value: RunOnValue;
  onChange: (v: RunOnValue) => void;
  error?: string | undefined;
  hoursError?: string | undefined;
}) {
  const runners = useRunners();
  const me = useMe();
  const mine = (runners.data?.items ?? []).filter(
    (r) => r.kind === 'client' && r.status === 'active' && (!me.data || r.ownerId === me.data.id),
  );
  const chosen: RunnerView | undefined = mine.find((r) => r.id === value.runnerId);
  const hours = Number(value.hours);

  return (
    <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
      <legend className="mb-1 text-sm font-medium">Run on</legend>
      <select
        aria-label="Run on"
        value={value.runnerId}
        onChange={(e) => onChange({ ...value, runnerId: e.target.value })}
        className={cn(control, 'sm:max-w-sm', error && 'border-bad')}
      >
        <option value="">Wherever Krama places it</option>
        {mine.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
            {r.connected ? '' : ' (offline now)'}
          </option>
        ))}
      </select>
      {error && <span className="text-xs text-bad">{error}</span>}
      {value.runnerId && (
        <>
          <p className="m-0 text-sm text-ink2">{RUN_ON_EXPLANATION}</p>
          {chosen &&
            runnerAwakeText(chosen).map((t) => (
              <p key={t} className="m-0 text-xs text-ink3">
                {t}
              </p>
            ))}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="sch-offline" className="text-sm font-medium">
              If that computer is off or offline
            </label>
            <select
              id="sch-offline"
              value={value.policy}
              onChange={(e) => onChange({ ...value, policy: e.target.value as OfflinePolicy })}
              className={cn(control, 'sm:max-w-sm')}
            >
              {(Object.keys(OFFLINE_LABEL) as OfflinePolicy[]).map((p) => (
                <option key={p} value={p}>
                  {OFFLINE_LABEL[p]}
                </option>
              ))}
            </select>
            <span className="text-xs text-ink3">
              {offlineHelp(value.policy, Number.isFinite(hours) ? hours : DEFAULT_WAIT_HOURS)}
            </span>
          </div>
          {value.policy !== 'skip' && (
            <div className="flex flex-col gap-1.5 sm:max-w-[10rem]">
              <label htmlFor="sch-wait-hours" className="text-sm font-medium">
                Wait up to (hours)
              </label>
              <input
                id="sch-wait-hours"
                inputMode="decimal"
                value={value.hours}
                onChange={(e) => onChange({ ...value, hours: e.target.value })}
                className={cn(control, hoursError && 'border-bad')}
              />
              {hoursError && <span className="text-xs text-bad">{hoursError}</span>}
            </div>
          )}
          {isAdmin(me.data) && (
            <details className="text-sm text-ink2">
              <summary className="cursor-pointer text-ink3">Details for administrators</summary>
              <dl className="m-0 mt-2 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1">
                <dt className="text-ink3">Runner id</dt>
                <dd className="m-0 break-all">{value.runnerId}</dd>
                {chosen &&
                  runnerAwakeRows(chosen).flatMap(([k, v]) => [
                    <dt key={`${k}-k`} className="text-ink3">
                      {k}
                    </dt>,
                    <dd key={`${k}-v`} className="m-0">
                      {v}
                    </dd>,
                  ])}
              </dl>
              <p className="mt-2 mb-0 text-xs text-ink3">
                A scheduled run only starts when the runner is connected and its policy accepts
                unattended runs, and only agents approved on that machine run. A run held for the
                machine is looked at every 30 seconds. A run that falls back to the cloud never uses
                a subscription login.
              </p>
            </details>
          )}
        </>
      )}
    </fieldset>
  );
}
