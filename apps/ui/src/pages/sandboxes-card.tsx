import { ApiError } from '@kramahq/sdk';
import { Boxes } from 'lucide-react';
import { Table, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/base/table';
import { Select } from '@/components/ui/select';
import { useOrgSandboxes, useSetSandboxes } from '@/api/queries';
import { Button, Card, Field } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import type { OrgSandboxes } from '@/lib/quotas';

/** Why a pool is not larger, in the words of the person who manages the organisation. */
const BOUND: Record<NonNullable<OrgSandboxes['autoscaling']>['bound'], string> = {
  demand: 'what recent runs ask for',
  quota: 'the limit on active runs',
  platform: 'the most the platform keeps ready for one organisation',
  organisation: 'a cap set for this organisation',
};

const REASON: Record<NonNullable<OrgSandboxes['autoscaling']>['reason'], string> = {
  grow: 'growing',
  hold: 'holding (demand fell recently)',
  shrink: 'shrinking',
  capped: 'lowered to fit a limit',
  steady: 'steady',
};

/**
 * The sandboxes of the organisation, for administrators (ADR-0035). The first thing they read is one plain sentence and, where
 * the platform offers it, one switch. Counts, targets and capacity are behind "Details". End users never see this: their runs
 * simply start sooner. Nothing here names a run or a pod.
 */
export function SandboxesCard({ orgId, details }: { orgId: string; details: boolean }) {
  const view = useOrgSandboxes(orgId);
  const save = useSetSandboxes(orgId);
  const toast = useToast();
  const s = view.data;
  // A deployment that makes no sandboxes (a local install) has nothing to show, and an error is not worth a banner here.
  if (!s || !s.hosted) return null;

  const change = (body: { tier?: 'run' | 'dense'; sandboxClass?: string | null }, ok: string) =>
    save.mutate(body, {
      onSuccess: () => toast.ok(ok),
      onError: (e) =>
        toast.error('Could not save the change', e instanceof ApiError ? e.message : e.message),
    });

  const shared = s.effectiveTier === 'dense';
  return (
    <Card className="flex flex-col gap-4 p-4" aria-label="Sandboxes">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 flex items-center gap-2 text-base font-medium">
          <Boxes className="size-4 text-ink3" aria-hidden /> Sandboxes
        </h2>
        <p className="m-0 text-sm text-ink2">
          {shared
            ? 'Your organisation’s runs share one sandbox, so they start faster.'
            : 'Each run gets a sandbox of its own.'}
        </p>
      </div>
      {s.canChooseTier && (
        <div className="flex flex-col items-start gap-2">
          {!shared && (
            <p className="m-0 text-[13px] text-ink3">
              Your organisation’s runs would share one machine, each in its own processes and
              folder. They are less isolated from each other than separate sandboxes, and never
              share anything with another organisation. Runs already started keep their sandbox.
            </p>
          )}
          <Button
            busy={save.isPending}
            onClick={() =>
              change(
                { tier: shared ? 'run' : 'dense' },
                shared ? 'Each run now gets its own sandbox' : 'Runs now share one sandbox',
              )
            }
          >
            {shared ? 'Give each run its own sandbox' : 'Start runs faster in a shared sandbox'}
          </Button>
        </div>
      )}
      {details && (
        <SandboxDetails s={s} onClass={(c) => change({ sandboxClass: c }, 'Class saved')} />
      )}
    </Card>
  );
}

function SandboxDetails({ s, onClass }: { s: OrgSandboxes; onClass: (c: string | null) => void }) {
  const rows: [string, string][] = [
    ['Sandbox tier chosen', s.tier === 'dense' ? 'dense (shared)' : 'one per run'],
    [
      'Applies to new runs',
      s.effectiveTier === 'dense'
        ? 'dense'
        : s.tier === 'dense'
          ? 'one per run (the platform does not offer dense)'
          : 'one per run',
    ],
    ['Active sandboxes', String(s.active)],
    ['Waiting for a node', String(s.pending)],
    ['Runs waiting for a slot', String(s.queuedRuns)],
    [
      'Warm sandboxes',
      s.warm.supported ? `${s.warm.count} ready, kept at ${s.warm.target}` : 'not used here',
    ],
  ];
  if (s.autoscaling)
    rows.push([
      'Pool sizing',
      `${REASON[s.autoscaling.reason]}; wants ${s.autoscaling.wanted}, limited by ${BOUND[s.autoscaling.bound]}`,
    ]);
  if (s.dense)
    rows.push([
      'Dense sandboxes',
      `${s.dense.ready} of ${s.dense.pods} ready; ${s.dense.runs} of ${s.dense.runsPerPod * s.dense.maxPods} places used (${s.dense.runsPerPod} runs a pod, up to ${s.dense.maxPods} ${s.dense.maxPods === 1 ? 'pod' : 'pods'})`,
    ]);
  if (s.sandboxClass) rows.push(['Sandbox class', s.sandboxClass]);
  return (
    <div className="flex animate-fade flex-col gap-3 border-t border-line pt-3">
      <Table>
        <TableBody>
          {rows.map(([k, v]) => (
            <TableRow key={k} className="align-top">
              <TableHead
                scope="row"
                className="whitespace-normal w-2/5 py-2 pr-3 text-[13px] font-normal text-ink3"
              >
                {k}
              </TableHead>
              <TableCell
                className={/^\d+$/.test(v) ? 'measured py-2 text-[13px]' : 'py-2 text-[13px]'}
              >
                {v}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {s.canEditClass && (
        <Field label="Sandbox class" htmlFor="sandbox-class">
          <Select
            id="sandbox-class"
            value={s.sandboxClass ?? ''}
            onChange={(e) => onClass(e.target.value || null)}
            className="w-full sm:w-72"
          >
            <option value="">Platform default</option>
            {s.classes.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {s.updatedAt && (
        <p className="m-0 text-[13px] text-ink3">
          Last changed {new Date(s.updatedAt).toLocaleString('en-GB')}
        </p>
      )}
    </div>
  );
}
