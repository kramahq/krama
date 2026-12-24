import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/base/input';
import { useRunners, useMe } from '@/api/queries';
import { Disclosure, Field } from '@/components/ui/primitives';
import { isAdmin } from '@/lib/roles';
import { runnerAwakeRows, runnerAwakeText, type RunnerView } from '@/lib/runners';
import {
  DEFAULT_WAIT_HOURS,
  OFFLINE_LABEL,
  RUN_ON_EXPLANATION,
  offlineHelp,
  type OfflinePolicy,
} from '@/lib/schedule';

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

const invalid = (id: string, error: string | undefined) =>
  error ? { 'aria-invalid': true, 'aria-describedby': `${id}-error` } : {};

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
    <div className="flex flex-col gap-4">
      <Field label="Run on" htmlFor="sch-run-on" error={error}>
        <Select
          id="sch-run-on"
          value={value.runnerId}
          onChange={(e) => onChange({ ...value, runnerId: e.target.value })}
          className="w-full sm:max-w-sm"
          {...invalid('sch-run-on', error)}
        >
          <option value="">Wherever Krama places it</option>
          {mine.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
              {r.connected ? '' : ' (offline now)'}
            </option>
          ))}
        </Select>
      </Field>
      {value.runnerId && (
        <>
          <div className="flex flex-col gap-1">
            <p className="m-0 text-[13px] text-ink2">{RUN_ON_EXPLANATION}</p>
            {chosen &&
              runnerAwakeText(chosen).map((t) => (
                <p key={t} className="m-0 text-[13px] text-ink3">
                  {t}
                </p>
              ))}
          </div>
          <Field
            label="If that computer is off or offline"
            htmlFor="sch-offline"
            hint={offlineHelp(value.policy, Number.isFinite(hours) ? hours : DEFAULT_WAIT_HOURS)}
          >
            <Select
              id="sch-offline"
              value={value.policy}
              onChange={(e) => onChange({ ...value, policy: e.target.value as OfflinePolicy })}
              className="w-full sm:max-w-sm"
              aria-describedby="sch-offline-hint"
            >
              {(Object.keys(OFFLINE_LABEL) as OfflinePolicy[]).map((p) => (
                <option key={p} value={p}>
                  {OFFLINE_LABEL[p]}
                </option>
              ))}
            </Select>
          </Field>
          {value.policy !== 'skip' && (
            <Field label="Wait up to (hours)" htmlFor="sch-wait-hours" error={hoursError}>
              <Input
                id="sch-wait-hours"
                inputMode="decimal"
                value={value.hours}
                onChange={(e) => onChange({ ...value, hours: e.target.value })}
                className="measured w-40"
                {...invalid('sch-wait-hours', hoursError)}
              />
            </Field>
          )}
          {isAdmin(me.data?.roles) && (
            <Disclosure title="Details for administrators">
              <div className="flex flex-col gap-3">
                <dl className="m-0 grid gap-x-6 gap-y-3 sm:grid-cols-2">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <dt className="label">Runner id</dt>
                    <dd className="measured m-0 text-[13px] break-all">{value.runnerId}</dd>
                  </div>
                  {chosen &&
                    runnerAwakeRows(chosen).map(([k, v]) => (
                      <div key={k} className="flex min-w-0 flex-col gap-0.5">
                        <dt className="label">{k}</dt>
                        <dd className="m-0 text-[13px]">{v}</dd>
                      </div>
                    ))}
                </dl>
                <p className="m-0 text-[13px] text-ink3">
                  A scheduled run only starts when the runner is connected and its policy accepts
                  unattended runs, and only agents approved on that machine run. A run held for the
                  machine is looked at every 30 seconds. A run that falls back to the cloud never
                  uses a subscription login.
                </p>
              </div>
            </Disclosure>
          )}
        </>
      )}
    </div>
  );
}
