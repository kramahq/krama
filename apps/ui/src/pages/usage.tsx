import { ApiError } from '@kramahq/sdk';
import type { QuotaKey, QuotaOverrides } from '@kramahq/contract';
import { Gauge as GaugeIcon, Hourglass } from 'lucide-react';
import { useState } from 'react';
import { useMe, useOrgUsage, useSetQuotas } from '@/api/queries';
import { Button, Card, Gauge, PageHeader, Skeleton } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { formatQuota, percentOf, QUOTA_ROWS, sourceOf, type OrgUsage } from '@/lib/quotas';
import { LoadError } from './errors';
import { SandboxesCard } from './sandboxes-card';

/** What the organisation is using against its limits. Administrators only; end users meet a limit as a plain notice on the run. */
export function UsagePage() {
  const me = useMe();
  const usage = useOrgUsage(me.data?.orgId);
  const [details, setDetails] = useState(false);

  return (
    <>
      <PageHeader
        title="Usage & limits"
        sub="What your organisation is using, and the limits that apply"
      >
        {usage.data && (
          <Button onClick={() => setDetails((d) => !d)} aria-expanded={details}>
            {details ? 'Hide details' : 'Details'}
          </Button>
        )}
      </PageHeader>
      <div className="mx-auto flex max-w-4xl flex-col gap-4 px-4 pb-10 md:px-7">
        {usage.isPending && <Skeleton className="h-64 w-full" />}
        {usage.isError && <LoadError error={usage.error} retry={() => void usage.refetch()} />}
        {usage.data && (
          <>
            {usage.data.queuedRuns > 0 && (
              <div
                role="status"
                className="flex items-center gap-3 rounded-card border border-info/30 bg-info/8 p-3.5"
              >
                <Hourglass className="size-5 shrink-0 text-info" aria-hidden />
                <span>
                  {usage.data.queuedRuns === 1
                    ? '1 run is waiting'
                    : `${usage.data.queuedRuns} runs are waiting`}{' '}
                  for a free slot. They start on their own as active runs finish.
                </span>
              </div>
            )}
            <Card>
              <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
                {QUOTA_ROWS.map((row) => (
                  <QuotaRow key={row.key} usage={usage.data} row={row} showDetails={details} />
                ))}
              </ul>
            </Card>
            {details && <Details usage={usage.data} />}
            <SandboxesCard orgId={usage.data.orgId} details={details} />
            {usage.data.canEdit && (
              <LimitsForm key={usage.data.updatedAt ?? 'none'} usage={usage.data} />
            )}
          </>
        )}
      </div>
    </>
  );
}

function QuotaRow({
  usage,
  row,
  showDetails,
}: {
  usage: OrgUsage;
  row: (typeof QUOTA_ROWS)[number];
  showDetails: boolean;
}) {
  const used = usage.usage[row.key];
  const limit = usage.limits[row.key];
  const pct = percentOf(used, limit);
  return (
    <li className="flex flex-col gap-1.5 px-4 py-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
        <span className="font-medium">{row.label}</span>
        <span className="text-sm">
          <span className="font-mono">{formatQuota(row.unit, used)}</span>
          <span className="text-ink3">
            {limit === null ? ' · no limit' : ` of ${formatQuota(row.unit, limit)}`}
          </span>
        </span>
      </div>
      {limit !== null && <Gauge percent={pct} label={`${row.label} used`} />}
      {showDetails && <span className="text-xs text-ink3">{row.atLimit}</span>}
    </li>
  );
}

/** The numbers as the server holds them: where each limit comes from, and what the figures cover. */
function Details({ usage }: { usage: OrgUsage }) {
  return (
    <Card className="p-4">
      <h2 className="m-0 mb-2 text-sm font-medium">Details</h2>
      <table className="w-full text-left text-sm">
        <thead className="text-xs text-ink3">
          <tr>
            <th className="py-1 font-normal">Quota</th>
            <th className="py-1 font-normal">Limit</th>
            <th className="py-1 font-normal">Comes from</th>
          </tr>
        </thead>
        <tbody>
          {QUOTA_ROWS.map((r) => (
            <tr key={r.key} className="border-t border-line">
              <td className="py-1.5">
                <code>{r.key}</code>
              </td>
              <td className="py-1.5 font-mono">{usage.limits[r.key] ?? 'none'}</td>
              <td className="py-1.5 text-ink2">{sourceOf(usage, r.key)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="m-0 mt-3 text-xs text-ink3">
        Counted for {usage.period.day} (day) and {usage.period.month} (month), in UTC. Storage
        covers {usage.storageCovers.join(', ')} only.
        {usage.updatedAt
          ? ` Limits last changed ${new Date(usage.updatedAt).toLocaleString('en-GB')}.`
          : ''}
      </p>
    </Card>
  );
}

const draftOf = (u: OrgUsage): Record<QuotaKey, { value: string; unlimited: boolean }> =>
  Object.fromEntries(
    QUOTA_ROWS.map((r) => {
      const own = u.overrides[r.key];
      return [
        r.key,
        { value: typeof own === 'number' ? String(own) : '', unlimited: own === null },
      ];
    }),
  ) as Record<QuotaKey, { value: string; unlimited: boolean }>;

/** For platform administrators: a blank field follows the default, "no limit" lifts the limit, a number sets it. */
function LimitsForm({ usage }: { usage: OrgUsage }) {
  const toast = useToast();
  const save = useSetQuotas(usage.orgId);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(() => draftOf(usage));

  const parsed = (): QuotaOverrides | undefined => {
    const out: QuotaOverrides = {};
    for (const r of QUOTA_ROWS) {
      const d = draft[r.key];
      if (d.unlimited) out[r.key] = null;
      else if (d.value.trim() !== '') {
        const n = Number(d.value);
        if (!Number.isInteger(n) || n < 0) return undefined;
        out[r.key] = n;
      }
    }
    return out;
  };
  const limits = parsed();

  if (!open)
    return (
      <div>
        <Button onClick={() => setOpen(true)}>
          <GaugeIcon className="size-4" aria-hidden /> Change limits
        </Button>
      </div>
    );

  return (
    <Card className="p-4">
      <h2 className="m-0 mb-1 text-sm font-medium">Change limits</h2>
      <p className="m-0 mb-3 text-sm text-ink2">
        Leave a field empty to follow the default. Whole numbers; storage is in bytes and sandbox
        time in minutes.
      </p>
      <div className="flex flex-col gap-2">
        {QUOTA_ROWS.map((r) => (
          <div key={r.key} className="flex flex-wrap items-center gap-3">
            <label htmlFor={`q-${r.key}`} className="w-60 text-sm">
              {r.label}
            </label>
            <input
              id={`q-${r.key}`}
              inputMode="numeric"
              disabled={draft[r.key].unlimited}
              value={draft[r.key].value}
              placeholder={
                usage.limits[r.key] === null
                  ? 'default (no limit)'
                  : `default ${usage.limits[r.key]}`
              }
              onChange={(e) =>
                setDraft({ ...draft, [r.key]: { ...draft[r.key], value: e.target.value } })
              }
              className="w-44 rounded-md border border-line bg-panel px-2 py-1 font-mono text-sm"
            />
            <label className="flex items-center gap-1.5 text-sm text-ink2">
              <input
                type="checkbox"
                checked={draft[r.key].unlimited}
                onChange={(e) =>
                  setDraft({ ...draft, [r.key]: { ...draft[r.key], unlimited: e.target.checked } })
                }
              />
              No limit
            </label>
          </div>
        ))}
      </div>
      <div className="mt-4 flex items-center gap-2">
        <Button
          variant="primary"
          busy={save.isPending}
          disabled={!limits}
          onClick={() =>
            limits &&
            save.mutate(
              { limits },
              {
                onSuccess: () => {
                  toast.ok('Limits saved');
                  setOpen(false);
                },
                onError: (e) =>
                  toast.error(
                    'Could not save the limits',
                    e instanceof ApiError ? e.message : e.message,
                  ),
              },
            )
          }
        >
          Save limits
        </Button>
        <Button onClick={() => setOpen(false)}>Cancel</Button>
        {!limits && <span className="text-sm text-bad">Use whole numbers, zero or more.</span>}
      </div>
    </Card>
  );
}
