import { useState } from 'react';
import {
  useRunnerRollout,
  useRunnerSettings,
  useUpdateRunnerRollout,
  useUpdateRunnerSettings,
} from '@/api/queries';
import { Badge, Button, Card, Skeleton } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { cliWarnings, updateLine, updateTone, type RunnerView } from '@/lib/runners';
import { LoadError } from './errors';

/** What everybody sees on a machine: its version, one sentence about updates, and any provider tool that is too old. */
export function UpdateSummary({ runner: r }: { runner: RunnerView }) {
  const line = updateLine(r);
  const warnings = cliWarnings(r);
  if (!line && !warnings.length) return null;
  return (
    <div className="mt-1 flex flex-col gap-1 text-sm">
      {line && (
        <div className="flex flex-wrap items-center gap-2 text-ink2">
          {r.version && <span>Version {r.version}</span>}
          <Badge tone={updateTone(r.update)}>{line}</Badge>
        </div>
      )}
      {warnings.map((w) => (
        <p key={w} role="alert" className="m-0 text-warn">
          {w}
        </p>
      ))}
    </div>
  );
}

const VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z][0-9A-Za-z.-]{0,31})?$/;
const field = 'h-9 rounded-lg border border-line2 bg-raised px-2.5 text-sm';

/** Administrators: how the organisation's machines update, and the approval of a version. */
export function UpdatesSettingsCard({ runners }: { runners: RunnerView[] }) {
  const settings = useRunnerSettings(true);
  const rollout = useRunnerRollout(true);
  const update = useUpdateRunnerSettings();
  const toast = useToast();
  const [pin, setPin] = useState('');
  if (settings.isPending) return <Skeleton className="h-24" />;
  if (settings.isError)
    return <LoadError error={settings.error} retry={() => void settings.refetch()} />;
  const s = settings.data;
  const fail = (e: Error) => toast.error('Could not save the setting', e.message);
  const waiting = runners.find((r) => r.update?.state === 'awaiting_approval');
  const candidate = waiting?.update?.target ?? rollout.data?.recommended[s.channel];
  const canApprove = s.updatePolicy === 'approve' && !!candidate && candidate !== s.approvedVersion;
  return (
    <Card className="flex flex-col gap-3 p-5" aria-label="Updates">
      <h3 className="m-0 text-sm font-medium">Updates</h3>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        <span>How machines update</span>
        <select
          aria-label="How machines update"
          value={s.updatePolicy}
          disabled={update.isPending}
          onChange={(e) =>
            update.mutate(
              {
                updatePolicy: e.target.value as 'auto' | 'approve' | 'pinned',
                ...(e.target.value === 'pinned' && !s.pinnedVersion && VERSION.test(pin)
                  ? { pinnedVersion: pin }
                  : {}),
              },
              { onError: fail },
            )
          }
          className={field}
        >
          <option value="auto">By themselves</option>
          <option value="approve">After an administrator approves</option>
          <option value="pinned">Keep on one version</option>
        </select>
      </label>
      {s.updatePolicy === 'pinned' && (
        <div className="flex flex-wrap items-end gap-2 text-sm">
          <label className="flex flex-col gap-1">
            Version to keep
            <input
              aria-label="Version to keep"
              defaultValue={s.pinnedVersion ?? ''}
              onChange={(e) => setPin(e.target.value)}
              placeholder="1.4.0"
              className={field}
            />
          </label>
          <Button
            disabled={!VERSION.test(pin) || update.isPending}
            onClick={() => update.mutate({ pinnedVersion: pin }, { onError: fail })}
          >
            Keep on this version
          </Button>
        </div>
      )}
      <label className="flex flex-wrap items-center gap-2 text-sm">
        <span>Channel</span>
        <select
          aria-label="Channel"
          value={s.channel}
          disabled={update.isPending}
          onChange={(e) =>
            update.mutate({ channel: e.target.value as 'stable' | 'beta' }, { onError: fail })
          }
          className={field}
        >
          <option value="stable">Stable</option>
          <option value="beta">Beta</option>
        </select>
      </label>
      {s.updatePolicy === 'approve' && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-ink2">
          {s.approvedVersion ? `Approved: ${s.approvedVersion}.` : 'Nothing approved yet.'}
          {canApprove && (
            <Button
              variant="primary"
              size="sm"
              busy={update.isPending}
              onClick={() => update.mutate({ approvedVersion: candidate }, { onError: fail })}
            >
              Approve {candidate}
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

/** The deployment's rollout: editable for a platform administrator, read-only for anyone else who may see it. */
export function RolloutCard() {
  const rollout = useRunnerRollout(true);
  const update = useUpdateRunnerRollout();
  const toast = useToast();
  const [percent, setPercent] = useState<string | undefined>();
  if (rollout.isPending) return <Skeleton className="h-24" />;
  if (rollout.isError)
    return <LoadError error={rollout.error} retry={() => void rollout.refetch()} />;
  const r = rollout.data;
  const fail = (e: Error) => toast.error('Could not change the rollout', e.message);
  const edit = r.canEdit;
  const shown = percent ?? String(r.percentage);
  const ver = (label: string, value: string | undefined, key: 'minimum' | 'stable' | 'beta') => (
    <label className="flex flex-col gap-1 text-sm">
      {label}
      <input
        aria-label={label}
        defaultValue={value ?? ''}
        readOnly={!edit}
        placeholder="none"
        onBlur={(e) => {
          const v = e.target.value.trim();
          if (!edit || v === (value ?? '')) return;
          if (v && !VERSION.test(v))
            return toast.error('Not a version', 'A version looks like 1.4.0');
          const val = v || null;
          update.mutate(key === 'minimum' ? { minimum: val } : { recommended: { [key]: val } }, {
            onError: fail,
          });
        }}
        className={`${field} w-32`}
      />
    </label>
  );
  return (
    <Card className="flex flex-col gap-3 p-5" aria-label="Rollout">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-sm font-medium">Rollout</h3>
        {r.stopped && <Badge tone="warn">Stopped</Badge>}
        {!edit && (
          <span className="text-xs text-ink3">Only a platform administrator can change this.</span>
        )}
      </div>
      <div className="flex flex-wrap gap-3">
        {ver('Minimum version', r.minimum, 'minimum')}
        {ver('Recommended (stable)', r.recommended.stable, 'stable')}
        {ver('Recommended (beta)', r.recommended.beta, 'beta')}
      </div>
      <div className="flex flex-wrap items-end gap-2 text-sm">
        <label className="flex flex-col gap-1">
          Percentage of machines
          <input
            type="number"
            min={0}
            max={100}
            aria-label="Percentage of machines"
            value={shown}
            readOnly={!edit}
            onChange={(e) => setPercent(e.target.value)}
            className={`${field} w-24`}
          />
        </label>
        {edit && (
          <>
            <Button
              busy={update.isPending}
              disabled={
                !/^\d+$/.test(shown) || Number(shown) > 100 || Number(shown) === r.percentage
              }
              onClick={() =>
                update.mutate(
                  { percentage: Number(shown) },
                  { onError: fail, onSuccess: () => setPercent(undefined) },
                )
              }
            >
              Set percentage
            </Button>
            <Button
              variant={r.stopped ? 'primary' : 'danger'}
              busy={update.isPending}
              onClick={() => update.mutate({ stopped: !r.stopped }, { onError: fail })}
            >
              {r.stopped ? 'Resume rollout' : 'Stop rollout'}
            </Button>
          </>
        )}
      </div>
      {r.versions.length > 0 && (
        <table className="w-full text-left text-sm" aria-label="Machines by version">
          <thead className="text-xs text-ink3">
            <tr>
              <th className="py-1 font-normal">Version</th>
              <th className="py-1 font-normal">Machines</th>
            </tr>
          </thead>
          <tbody>
            {r.versions.map((v) => (
              <tr key={v.version} className="border-t border-line">
                <td className="py-1.5">{v.version}</td>
                <td className="py-1.5">{v.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

/** The two administrator sections, shown under the machines list. */
export function UpdatesSection({ runners }: { runners: RunnerView[] }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Updates and rollout" className="flex flex-col gap-3">
      <div>
        <Button aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? 'Hide updates' : 'Updates and rollout'}
        </Button>
      </div>
      {open && (
        <>
          <UpdatesSettingsCard runners={runners} />
          <RolloutCard />
        </>
      )}
    </section>
  );
}
