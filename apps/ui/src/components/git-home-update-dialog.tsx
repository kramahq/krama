import { ApiError } from '@kramahq/sdk';
import type { GitHomeAgentUpdateResult } from '@kramahq/contract';
import { Check } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useUpdateGitHomeAgentUses } from '@/api/git-home';
import { GitHomeDiffView } from '@/components/git-home-diff';
import { Dialog } from '@/components/ui/overlay';
import { Button, Disclosure, Notice, Skeleton } from '@/components/ui/primitives';

const said = (e: unknown) =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Something went wrong';

export interface GitHomeUpdateDialogProps {
  /** The agent's id in the catalogue. */
  agentId: string;
  /** Only these packs. Absent: every pack made in the Studio that uses an older version. */
  uses?: { pack: string; agent: string }[];
  /** Runs before the preview and before the update, for a screen that holds changes not sent yet. */
  prepare?: () => Promise<void>;
  onClose: () => void;
}

const packs = (n: number) => (n === 1 ? '1 pack' : `${n} packs`);

/**
 * Move packs to the newest version of an agent of the git home. Step 1 says what would move and what changed in the
 * agent (nothing is written); step 2, on "Update", moves them and says which moved and which did not, and why.
 */
export function GitHomeUpdateDialog({ agentId, uses, prepare, onClose }: GitHomeUpdateDialogProps) {
  const run = useUpdateGitHomeAgentUses();
  const [preview, setPreview] = useState<GitHomeAgentUpdateResult>();
  const [result, setResult] = useState<GitHomeAgentUpdateResult>();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const asked = useRef(false);

  const body = (over: { preview?: boolean; to?: string }) => ({
    ...(uses ? { uses } : {}),
    ...over,
  });

  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    void (async () => {
      try {
        await prepare?.();
        setPreview(await run.mutateAsync({ id: agentId, body: body({ preview: true }) }));
      } catch (err) {
        setProblem(said(err));
      }
    })();
    // The preview is asked once, when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const confirm = async () => {
    if (!preview) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await prepare?.();
      // Move to the commit the preview showed, so what was read is what is done.
      setResult(await run.mutateAsync({ id: agentId, body: body({ to: preview.to }) }));
    } catch (err) {
      setProblem(said(err));
    } finally {
      setBusy(false);
    }
  };

  const skipped = (r: GitHomeAgentUpdateResult) =>
    r.skipped.length > 0 && (
      <div className="flex flex-col gap-1.5">
        <p className="m-0 text-sm font-medium text-ink">Not moved</p>
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px]">
          {r.skipped.map((s) => (
            <li key={`${s.where}:${s.pack}:${s.agent}`} className="break-words">
              <span className="text-ink">{s.pack}</span>: {s.reason}
            </li>
          ))}
        </ul>
      </div>
    );

  if (result) {
    return (
      <Dialog
        open
        onClose={onClose}
        title={result.updated.length > 0 ? 'Updated' : 'Nothing was updated'}
        footer={
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className="flex flex-col gap-4 pb-2">
          {result.updated.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <p className="m-0 flex items-center gap-2 text-sm font-medium text-ink">
                <Check className="size-4 shrink-0 text-ok" aria-hidden />
                {`${packs(result.updated.length)} moved to the newest version`}
              </p>
              <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
                {result.updated.map((u) => (
                  <li key={`${u.pack}:${u.agent}`} className="break-words">
                    <span className="text-ink">{u.pack}</span>
                  </li>
                ))}
              </ul>
              <Disclosure quiet title="Details">
                <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
                  {result.updated.map((u) => (
                    <li key={`${u.pack}:${u.agent}`} className="break-words">
                      {u.pack} ({u.agent}): <span className="measured">{u.from.slice(0, 8)}</span>{' '}
                      to <span className="measured">{u.to.slice(0, 8)}</span>
                    </li>
                  ))}
                </ul>
              </Disclosure>
            </div>
          )}
          {skipped(result)}
        </div>
      </Dialog>
    );
  }

  const movable = preview?.updated.length ?? 0;
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title="Update to the newest version"
      width="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={busy}
            disabled={!preview || movable === 0}
            onClick={() => void confirm()}
          >
            Update
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 pb-2">
        {problem && <Notice tone="bad">{problem}</Notice>}
        {!preview && !problem && (
          <div className="flex flex-col gap-2" aria-busy="true">
            <Skeleton className="h-6" />
            <Skeleton className="h-16" />
          </div>
        )}
        {preview && (
          <>
            {movable > 0 ? (
              <div className="flex flex-col gap-1.5">
                <p className="m-0 text-sm text-ink">
                  {`${packs(movable)} will move to the newest version:`}
                </p>
                <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
                  {preview.updated.map((u) => (
                    <li key={`${u.pack}:${u.agent}`} className="break-words text-ink">
                      {u.pack}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="m-0 text-sm text-ink">No pack can be moved.</p>
            )}
            {preview.diffs.length > 0 && (
              <div className="flex flex-col gap-3">
                <p className="m-0 text-sm font-medium text-ink">What changed in the agent</p>
                {preview.diffs.map((d) => (
                  <GitHomeDiffView key={`${d.from}:${d.to}`} diff={d} />
                ))}
              </div>
            )}
            {skipped(preview)}
          </>
        )}
      </div>
    </Dialog>
  );
}
