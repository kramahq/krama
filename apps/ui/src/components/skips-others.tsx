import type { Decision } from '@kramahq/contract';
import { useRunDecisionHistory } from '@/api/queries';
import { isFinalApproval } from '@/lib/final-approval';

/** Said with the final approval while something else is still asked: approving ends the run, so the rest is skipped. */
export function SkipsOthers({ decision: d }: { decision: Decision }) {
  return d.runId && isFinalApproval(d) ? <Others runId={d.runId} id={d.id} /> : null;
}

function Others({ runId, id }: { runId: string; id: string }) {
  const all = useRunDecisionHistory(runId);
  const n = (all.data?.items ?? []).filter((x) => x.status === 'pending' && x.id !== id).length;
  if (n === 0) return null;
  return (
    <p className="m-0 text-sm text-ink2">
      {n === 1 ? 'Another question is' : `${n} other questions are`} still open. Completing the run
      skips {n === 1 ? 'it' : 'them'}.
    </p>
  );
}
