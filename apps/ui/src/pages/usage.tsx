import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/components/ui/base/table';
import { Input } from '@/components/ui/base/input';
import { Checkbox } from '@/components/ui/primitives';
import { ApiError } from '@kramahq/sdk';
import type { QuotaKey, QuotaOverrides } from '@kramahq/contract';
import { Gauge as GaugeIcon } from 'lucide-react';
import { useState } from 'react';
import { useMe, useOrgUsage, useSetQuotas } from '@/api/queries';
import {
  Badge,
  Button,
  Card,
  Gauge,
  Notice,
  Page,
  PageHeader,
  Skeleton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import {
  fieldToLimit,
  formatQuota,
  limitToField,
  percentOf,
  QUOTA_ROWS,
  sourceOf,
  type OrgUsage,
} from '@/lib/quotas';
import { LoadError } from './errors';
import { SandboxesCard } from './sandboxes-card';

/** What the organisation is using against its limits. Administrators only; end users meet a limit as a plain notice on the run. */
export function UsagePage() {
  const me = useMe();
  const usage = useOrgUsage(me.data?.orgId);
  const [details, setDetails] = useState(false);
  const queued = usage.data?.queuedRuns ?? 0;

  return (
    <Page>
      {/* The details table needs more than a narrow page, and the rest reads better than full width. */}
      <div className="flex w-full flex-col">
        <PageHeader
          title="Usage & limits"
          sub="What your organisation is using, and the limits that apply"
        >
          {usage.data && (
            <Button
              variant="ghost"
              className="-mx-3"
              onClick={() => setDetails((d) => !d)}
              aria-expanded={details}
            >
              {details ? 'Hide details' : 'Details'}
            </Button>
          )}
        </PageHeader>
        <div className="flex flex-col gap-4">
          {usage.isPending && (
            <Card className="flex flex-col divide-y divide-line">
              {QUOTA_ROWS.map((r) => (
                <div key={r.key} className="flex flex-col gap-2.5 p-4">
                  <Skeleton className="h-5 w-48" />
                  <Skeleton className="h-1.5" />
                </div>
              ))}
            </Card>
          )}
          {usage.isError && <LoadError error={usage.error} retry={() => void usage.refetch()} />}
          {usage.data && (
            <>
              {queued > 0 && (
                <Notice>
                  {`${queued === 1 ? '1 run is waiting' : `${queued} runs are waiting`} for a free slot. They start on their own as active runs finish.`}
                </Notice>
              )}
              <Card>
                <ul className="m-0 list-none divide-y divide-line p-0">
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
      </div>
    </Page>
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
  const full = limit !== null && used >= limit;
  return (
    <li className="flex flex-col gap-2 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{row.label}</span>
          {full && <Badge tone="warn">At the limit</Badge>}
        </span>
        <span className="flex items-baseline gap-1.5 text-sm">
          <span className="measured">{formatQuota(row.unit, used)}</span>
          <span className="text-ink3">
            {limit === null ? 'no limit' : `of ${formatQuota(row.unit, limit)}`}
          </span>
        </span>
      </div>
      {limit !== null && (
        // At the limit is a state to act on, not a failure: amber, not red.
        <Gauge
          percent={pct}
          label={`${row.label} used`}
          {...(full ? { tone: 'warn' as const } : {})}
        />
      )}
      {(full || showDetails) && <p className="m-0 text-[13px] text-ink2">{row.atLimit}</p>}
    </li>
  );
}

/** The numbers as the server holds them: where each limit comes from, and what the figures cover. */
function Details({ usage }: { usage: OrgUsage }) {
  return (
    <Card className="flex animate-fade flex-col gap-3 p-4">
      <h2 className="m-0 text-base font-medium">Details</h2>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="whitespace-normal label py-1.5 pr-3 font-medium">Quota</TableHead>
            <TableHead className="whitespace-normal label py-1.5 pr-3 font-medium">Limit</TableHead>
            <TableHead className="whitespace-normal label py-1.5 font-medium">Comes from</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {QUOTA_ROWS.map((r) => (
            <TableRow key={r.key} className="align-top">
              <TableCell className="whitespace-normal measured py-2 pr-3 text-[13px] break-all">
                {r.key}
              </TableCell>
              <TableCell className="whitespace-normal measured py-2 pr-3 text-[13px]">
                {usage.limits[r.key] ?? 'none'}
              </TableCell>
              <TableCell className="whitespace-normal py-2 text-[13px] text-ink2">
                {sourceOf(usage, r.key)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="m-0 text-[13px] text-ink3">
        Counted for {usage.period.day} (day) and {usage.period.month} (month), in UTC. Storage
        covers {usage.storageCovers.join(', ')} only.
        {usage.updatedAt
          ? ` Limits last changed ${new Date(usage.updatedAt).toLocaleString('en-GB')}.`
          : ''}
      </p>
    </Card>
  );
}

type Draft = Record<QuotaKey, { value: string; unlimited: boolean }>;

const draftOf = (u: OrgUsage): Draft =>
  Object.fromEntries(
    QUOTA_ROWS.map((r) => {
      const own = u.overrides[r.key];
      return [
        r.key,
        {
          value: typeof own === 'number' ? limitToField(r.unit, own) : '',
          unlimited: own === null,
        },
      ];
    }),
  ) as Draft;

/** For platform administrators: a blank field follows the default, "no limit" lifts the limit, a number sets it. */
function LimitsForm({ usage }: { usage: OrgUsage }) {
  const toast = useToast();
  const save = useSetQuotas(usage.orgId);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(() => draftOf(usage));
  const [left, setLeft] = useState<Partial<Record<QuotaKey, boolean>>>({});
  const [tried, setTried] = useState(false);

  const wrong = (key: QuotaKey, unit: (typeof QUOTA_ROWS)[number]['unit']) =>
    !draft[key].unlimited && fieldToLimit(unit, draft[key].value) === 'invalid';

  const parsed = (): QuotaOverrides | undefined => {
    const out: QuotaOverrides = {};
    for (const r of QUOTA_ROWS) {
      const d = draft[r.key];
      if (d.unlimited) {
        out[r.key] = null;
        continue;
      }
      const n = fieldToLimit(r.unit, d.value);
      if (n === 'invalid') return undefined;
      if (n !== 'empty') out[r.key] = n;
    }
    return out;
  };

  function cancel() {
    setDraft(draftOf(usage));
    setLeft({});
    setTried(false);
    setOpen(false);
  }

  function submit() {
    const limits = parsed();
    setTried(true);
    if (!limits) return;
    save.mutate(
      { limits },
      {
        onSuccess: () => {
          toast.ok('Limits saved');
          setOpen(false);
        },
        onError: (e) =>
          toast.error('Could not save the limits', e instanceof ApiError ? e.message : e.message),
      },
    );
  }

  if (!open)
    return (
      <div>
        <Button onClick={() => setOpen(true)}>
          <GaugeIcon className="size-4" aria-hidden /> Change limits
        </Button>
      </div>
    );

  return (
    <Card className="flex animate-fade flex-col gap-4 p-4">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-base font-medium">Change limits</h2>
        <p className="m-0 text-[13px] text-ink2">Leave a field empty to follow the default</p>
      </div>
      <div className="flex flex-col gap-4 sm:max-w-md">
        {QUOTA_ROWS.map((r) => {
          const id = `q-${r.key}`;
          const limit = usage.limits[r.key];
          const showError = (left[r.key] || tried) && wrong(r.key, r.unit);
          return (
            // Label, field and unit on the left, "No limit" on the right; the input sits directly in this row.
            <div
              key={r.key}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-x-4 gap-y-1"
            >
              <label htmlFor={id} className="col-span-2 text-[13px] font-medium">
                {r.label}
              </label>
              <span className="flex min-w-0 items-center gap-2">
                <Input
                  id={id}
                  inputMode={r.unit === 'bytes' ? 'decimal' : 'numeric'}
                  disabled={draft[r.key].unlimited}
                  value={draft[r.key].value}
                  aria-invalid={showError || undefined}
                  aria-describedby={showError ? `${id}-error` : undefined}
                  placeholder={limit === null ? 'No limit' : limitToField(r.unit, limit)}
                  onChange={(e) =>
                    setDraft({ ...draft, [r.key]: { ...draft[r.key], value: e.target.value } })
                  }
                  onBlur={() => setLeft((l) => ({ ...l, [r.key]: true }))}
                  className="measured w-40 min-w-0"
                />
                <span className="text-[13px] text-ink3">{r.unitWord}</span>
              </span>
              <label className="flex h-9 items-center gap-2 text-sm text-ink2 pointer-coarse:h-11">
                <Checkbox
                  checked={draft[r.key].unlimited}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      [r.key]: { ...draft[r.key], unlimited: e.target.checked },
                    })
                  }
                />
                No limit
              </label>
              {showError && (
                <p id={`${id}-error`} className="col-span-2 m-0 text-[13px] text-bad">
                  {r.unit === 'bytes'
                    ? 'Use a number, zero or more'
                    : 'Use whole numbers, zero or more'}
                </p>
              )}
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
        <Button variant="primary" busy={save.isPending} onClick={submit}>
          Save limits
        </Button>
        <Button variant="ghost" onClick={cancel}>
          Cancel
        </Button>
      </div>
    </Card>
  );
}
