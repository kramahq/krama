import type { GitHomeDiff } from '@kramahq/contract';
import { Disclosure } from '@/components/ui/primitives';

const STATUS: Record<GitHomeDiff['files'][number]['status'], string> = {
  added: 'new',
  modified: 'changed',
  deleted: 'removed',
  renamed: 'renamed',
  other: 'changed',
};

/**
 * What changed in an agent's directory: the files in words, and the exact change (the patch) one tap away, in a box of
 * its own that scrolls so a long change never widens the page.
 */
export function GitHomeDiffView({ diff, label }: { diff: GitHomeDiff; label?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {label && <p className="m-0 text-sm font-medium break-words text-ink">{label}</p>}
      {diff.files.length === 0 ? (
        <p className="m-0 text-[13px] text-ink2">No file changes.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
          {diff.files.map((f) => (
            <li key={f.path} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="measured min-w-0 break-all text-ink">{f.path}</span>
              <span className="text-ink3">{STATUS[f.status]}</span>
            </li>
          ))}
        </ul>
      )}
      {diff.patch && (
        <Disclosure title="Show the exact change" quiet>
          <div className="flex flex-col gap-1.5">
            <pre className="scroll-thin measured m-0 max-h-72 max-w-full overflow-auto rounded-control border border-line bg-panel p-3 text-xs whitespace-pre text-ink">
              {diff.patch}
            </pre>
            {diff.truncated && (
              <p className="m-0 text-[13px] text-ink3">
                The change is long. Only the start is shown.
              </p>
            )}
          </div>
        </Disclosure>
      )}
    </div>
  );
}
