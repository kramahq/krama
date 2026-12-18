import type { StudioIssue, StudioOutline } from '@kramahq/contract';
import { CircleAlert, CircleCheck, TriangleAlert } from 'lucide-react';
import { Button, Card, Disclosure } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { PART_WORDS, roleOf, sortIssues } from '@/lib/studio';

/** Where a problem is, in words: "Writer, instructions", "the pack". */
export function issuePlace(issue: StudioIssue, outline: StudioOutline): string | undefined {
  const t = issue.target;
  if (!t) return undefined;
  const part = PART_WORDS[t.part];
  return t.agent
    ? `${roleOf(outline, t.agent)}, ${part}`
    : part.charAt(0).toUpperCase() + part.slice(1);
}

/**
 * What is wrong with a draft, errors first: the message, where it is, what to do, and the way to it. The code and the
 * path (what a program or an agent reads) are one step away, under "Details".
 */
export function IssueList({
  issues,
  outline,
  onOpen,
  empty = 'Nothing is wrong with this pack.',
  className,
}: {
  issues: readonly StudioIssue[];
  outline: StudioOutline;
  /** Takes the person to the place to fix it. Without it, no "Open" button. */
  onOpen?: (issue: StudioIssue) => void;
  empty?: string;
  className?: string;
}) {
  if (issues.length === 0)
    return (
      <Card className={cn('flex items-center gap-3 p-4', className)}>
        <CircleCheck className="size-4 shrink-0 text-ok" aria-hidden />
        <span className="text-sm">{empty}</span>
      </Card>
    );
  return (
    <Card className={cn('overflow-hidden', className)}>
      <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
        {sortIssues(issues).map((issue, i) => {
          const place = issuePlace(issue, outline);
          const bad = issue.severity === 'error';
          return (
            <li key={`${issue.code}-${issue.path}-${i}`} className="flex flex-col gap-2 p-3 md:p-4">
              <div className="flex items-start gap-3">
                {bad ? (
                  <CircleAlert className="mt-0.5 size-4 shrink-0 text-bad" aria-label="Error" />
                ) : (
                  <TriangleAlert
                    className="mt-0.5 size-4 shrink-0 text-warn"
                    aria-label="Warning"
                  />
                )}
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="text-sm break-words">{issue.message}</span>
                  {place && <span className="text-xs text-ink3">{place}</span>}
                  {issue.fix && (
                    <span className="text-[13px] break-words text-ink2">{issue.fix}</span>
                  )}
                </div>
                {onOpen && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="pointer-coarse:h-11"
                    onClick={() => onOpen(issue)}
                  >
                    Open
                  </Button>
                )}
              </div>
              <div className="pl-7">
                <Disclosure title="Details" quiet>
                  <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                    <dt className="text-ink3">Code</dt>
                    <dd className="measured m-0 break-all">{issue.code}</dd>
                    <dt className="text-ink3">Path</dt>
                    <dd className="measured m-0 break-all">{issue.path}</dd>
                  </dl>
                </Disclosure>
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
