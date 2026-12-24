import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/components/ui/base/table';
import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/base/input';
import { ApiError } from '@kramahq/sdk';
import { ChevronDown } from 'lucide-react';
import { useState } from 'react';
import {
  useRunnerRollout,
  useRunnerSettings,
  useUpdateRunnerRollout,
  useUpdateRunnerSettings,
} from '@/api/queries';
import { Badge, Button, Card, Field, Notice, Skeleton } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { cliWarnings, updateLine, updateTone, type RunnerView } from '@/lib/runners';

/** What everybody sees on a machine: its version, one sentence about updates, and any provider tool that is too old. */
export function UpdateSummary({ runner: r }: { runner: RunnerView }) {
  const line = updateLine(r);
  const warnings = cliWarnings(r);
  if (!line && !warnings.length) return null;
  return (
    <div className="flex flex-col gap-1">
      {line && (
        <div className="flex flex-wrap items-center gap-2">
          {r.version && <span className="measured text-[13px] text-ink2">Version {r.version}</span>}
          <Badge tone={updateTone(r.update)}>{line}</Badge>
        </div>
      )}
      {warnings.map((w) => (
        <p key={w} role="alert" className="m-0 text-[13px] text-warn">
          {w}
        </p>
      ))}
    </div>
  );
}

/**
 * A row that opens a part of the page an administrator needs and most people do not. It looks like a `Disclosure`
 * row, but what it holds is only rendered once it is open: the parts fetch settings only an administrator may read.
 */
export function RowToggle({
  open,
  onToggle,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="-mx-2 flex min-h-10 items-center gap-2 self-start rounded-control px-2 text-left transition-colors duration-150 hover:bg-hover"
    >
      <ChevronDown
        className={cn(
          'size-4 shrink-0 text-ink3 transition-transform duration-200 ease-out',
          !open && '-rotate-90',
        )}
        aria-hidden
      />
      <span className="text-sm font-medium">{children}</span>
    </button>
  );
}

/** A part of the page that did not load, with the way to try again. */
export function RegionError({
  title,
  error,
  retry,
}: {
  title: string;
  error: unknown;
  retry: () => void;
}) {
  return (
    <Notice
      tone="bad"
      title={title}
      action={
        <Button size="sm" onClick={retry}>
          Try again
        </Button>
      }
    >
      {error instanceof Error ? error.message : undefined}
    </Notice>
  );
}

export const VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z][0-9A-Za-z.-]{0,31})?$/;

type Policy = 'auto' | 'approve' | 'pinned';
type Settings = NonNullable<ReturnType<typeof useRunnerSettings>['data']>;

/** Administrators: how the organisation's machines update, and the approval of a version. */
export function UpdatesSettingsCard({ runners }: { runners: RunnerView[] }) {
  const settings = useRunnerSettings(true);
  if (settings.isPending) return <Skeleton className="h-40" />;
  if (settings.isError)
    return (
      <RegionError
        title="The update settings did not load"
        error={settings.error}
        retry={() => void settings.refetch()}
      />
    );
  return <UpdatesForm s={settings.data} runners={runners} />;
}

function UpdatesForm({ s, runners }: { s: Settings; runners: RunnerView[] }) {
  const rollout = useRunnerRollout(true);
  const update = useUpdateRunnerSettings();
  const toast = useToast();
  const [pin, setPin] = useState(s.pinnedVersion ?? '');
  const [pinLeft, setPinLeft] = useState(false);
  // "Keep on one version" was chosen but no version is saved yet: show the version field at once, whatever the
  // server said to the policy on its own (it refuses a pinned policy without a version).
  const [pinning, setPinning] = useState(false);
  const fail = (e: Error) => toast.error('Could not save the setting', e.message);
  const saved = () => toast.ok('Saved');

  const policy: Policy | undefined = pinning ? 'pinned' : s.updatePolicy;
  const version = pin.trim();
  const versionOk = VERSION.test(version);
  const alreadyKept = s.updatePolicy === 'pinned' && version === s.pinnedVersion;
  const waiting = runners.find((r) => r.update?.state === 'awaiting_approval');
  const candidate = waiting?.update?.target ?? rollout.data?.recommended[s.channel];
  const canApprove = policy === 'approve' && !!candidate && candidate !== s.approvedVersion;

  function choose(next: Policy) {
    if (next === 'pinned') {
      setPinning(true);
      update.mutate(
        { updatePolicy: 'pinned' },
        {
          onSuccess: saved,
          onError: (e) => {
            // With no version held, the server refuses; the version field under the choice already says what it needs.
            const needsVersion =
              !s.pinnedVersion &&
              e instanceof ApiError &&
              e.status !== 0 &&
              /version/i.test(e.message);
            if (!needsVersion) fail(e);
          },
        },
      );
      return;
    }
    setPinning(false);
    update.mutate({ updatePolicy: next }, { onSuccess: saved, onError: fail });
  }

  function keep() {
    update.mutate(
      { updatePolicy: 'pinned', pinnedVersion: version },
      {
        onSuccess: () => {
          setPinning(false);
          toast.ok(`Machines stay on ${version}`);
        },
        onError: fail,
      },
    );
  }

  return (
    <Card className="flex flex-col gap-4 p-4" aria-label="Updates">
      <h3 className="m-0 text-base font-medium">Updates</h3>
      <Field label="How machines update" htmlFor="update-policy">
        <Select
          id="update-policy"
          value={policy}
          disabled={update.isPending}
          onChange={(e) => choose(e.target.value as Policy)}
          className="w-full sm:w-72"
        >
          <option value="auto">By themselves</option>
          <option value="approve">After an administrator approves</option>
          <option value="pinned">Keep on one version</option>
        </Select>
      </Field>
      {policy === 'pinned' && (
        <div className="flex flex-col gap-2">
          <Field
            label="Version to keep"
            htmlFor="update-pin"
            hint="For example 1.4.0. Machines stay on it until you change it"
            error={
              pinLeft && version !== '' && !versionOk ? 'A version looks like 1.4.0' : undefined
            }
          >
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="update-pin"
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                onBlur={() => setPinLeft(true)}
                placeholder="1.4.0"
                className="measured w-40"
              />
              <Button
                variant="primary"
                size="sm"
                busy={update.isPending}
                disabled={!versionOk || alreadyKept}
                onClick={keep}
              >
                Keep on this version
              </Button>
            </div>
          </Field>
          {alreadyKept && (
            <p className="m-0 text-[13px] text-ink3">Machines are kept on this version now</p>
          )}
        </div>
      )}
      <Field label="Channel" htmlFor="update-channel">
        <Select
          id="update-channel"
          value={s.channel}
          disabled={update.isPending}
          onChange={(e) =>
            update.mutate(
              { channel: e.target.value as 'stable' | 'beta' },
              { onSuccess: saved, onError: fail },
            )
          }
          className="w-full sm:w-72"
        >
          <option value="stable">Stable</option>
          <option value="beta">Beta</option>
        </Select>
      </Field>
      {policy === 'approve' && (
        <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
          <span className="text-sm text-ink2">
            {s.approvedVersion ? (
              <>
                Approved: <span className="measured">{s.approvedVersion}</span>
              </>
            ) : (
              'Nothing approved yet'
            )}
          </span>
          {canApprove && (
            <Button
              variant="primary"
              size="sm"
              busy={update.isPending}
              onClick={() =>
                update.mutate({ approvedVersion: candidate }, { onSuccess: saved, onError: fail })
              }
            >
              Approve {candidate}
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

type VersionKey = 'minimum' | 'stable' | 'beta';

/** The deployment's rollout: editable for a platform administrator, read-only for anyone else who may see it. */
export function RolloutCard() {
  const rollout = useRunnerRollout(true);
  const update = useUpdateRunnerRollout();
  const toast = useToast();
  const [percent, setPercent] = useState<string | undefined>();
  const [bad, setBad] = useState<Partial<Record<VersionKey, boolean>>>({});
  const [percentLeft, setPercentLeft] = useState(false);
  if (rollout.isPending) return <Skeleton className="h-48" />;
  if (rollout.isError)
    return (
      <RegionError
        title="The rollout did not load"
        error={rollout.error}
        retry={() => void rollout.refetch()}
      />
    );
  const r = rollout.data;
  const fail = (e: Error) => toast.error('Could not change the rollout', e.message);
  const saved = () => toast.ok('Saved');
  const edit = r.canEdit;
  const shown = percent ?? String(r.percentage);
  const percentOk = /^\d+$/.test(shown) && Number(shown) <= 100;
  const ver = (label: string, value: string | undefined, key: VersionKey) => (
    <Field
      label={label}
      htmlFor={`rollout-${key}`}
      error={bad[key] ? 'A version looks like 1.4.0' : undefined}
    >
      <Input
        id={`rollout-${key}`}
        defaultValue={value ?? ''}
        readOnly={!edit}
        placeholder="None"
        onBlur={(e) => {
          const v = e.target.value.trim();
          if (!edit) return;
          const wrong = v !== '' && !VERSION.test(v);
          setBad((b) => ({ ...b, [key]: wrong }));
          if (wrong || v === (value ?? '')) return;
          const val = v || null;
          update.mutate(key === 'minimum' ? { minimum: val } : { recommended: { [key]: val } }, {
            onSuccess: saved,
            onError: fail,
          });
        }}
        className="measured w-full"
      />
    </Field>
  );
  return (
    <Card className="flex flex-col gap-4 p-4" aria-label="Rollout">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="m-0 text-base font-medium">Rollout</h3>
          {r.stopped && <Badge tone="warn">Stopped</Badge>}
        </div>
        {!edit && (
          <p className="m-0 text-[13px] text-ink3">Only a platform administrator can change this</p>
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        {ver('Minimum version', r.minimum, 'minimum')}
        {ver('Recommended (stable)', r.recommended.stable, 'stable')}
        {ver('Recommended (beta)', r.recommended.beta, 'beta')}
      </div>
      <Field
        label="Percentage of machines"
        htmlFor="rollout-percent"
        hint={edit ? 'How many machines get the recommended version now' : undefined}
        error={edit && percentLeft && !percentOk ? 'Use a whole number from 0 to 100' : undefined}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="rollout-percent"
            type="number"
            min={0}
            max={100}
            value={shown}
            readOnly={!edit}
            onChange={(e) => setPercent(e.target.value)}
            onBlur={() => setPercentLeft(true)}
            className="measured w-24"
          />
          {edit && (
            <>
              <Button
                busy={update.isPending}
                disabled={!percentOk || Number(shown) === r.percentage}
                onClick={() =>
                  update.mutate(
                    { percentage: Number(shown) },
                    {
                      onError: fail,
                      onSuccess: () => {
                        setPercent(undefined);
                        saved();
                      },
                    },
                  )
                }
              >
                Set percentage
              </Button>
              <Button
                variant={r.stopped ? 'primary' : 'secondary'}
                busy={update.isPending}
                onClick={() =>
                  update.mutate(
                    { stopped: !r.stopped },
                    {
                      onError: fail,
                      onSuccess: () => toast.ok(r.stopped ? 'Rollout resumed' : 'Rollout stopped'),
                    },
                  )
                }
              >
                {r.stopped ? 'Resume rollout' : 'Stop rollout'}
              </Button>
            </>
          )}
        </div>
      </Field>
      {r.versions.length > 0 && (
        <Table aria-label="Machines by version">
          <TableHeader>
            <TableRow>
              <TableHead className="whitespace-normal label py-1.5 font-medium">Version</TableHead>
              <TableHead className="whitespace-normal label py-1.5 text-right font-medium">
                Machines
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {r.versions.map((v) => (
              <TableRow key={v.version}>
                <TableCell className="whitespace-normal measured py-2">{v.version}</TableCell>
                <TableCell className="whitespace-normal measured py-2 text-right">
                  {v.count}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  );
}

/** The two administrator sections, under the machines list. Rendered only once opened. */
export function UpdatesSection({ runners }: { runners: RunnerView[] }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Updates and rollout" className="flex flex-col gap-3">
      <RowToggle open={open} onToggle={() => setOpen((o) => !o)}>
        {open ? 'Hide updates' : 'Updates and rollout'}
      </RowToggle>
      {open && (
        <div className="flex animate-fade flex-col gap-3">
          <UpdatesSettingsCard runners={runners} />
          <RolloutCard />
        </div>
      )}
    </section>
  );
}
