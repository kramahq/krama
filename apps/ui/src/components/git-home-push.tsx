import { ApiError } from '@kramahq/sdk';
import type { GitHomePush } from '@kramahq/contract';
import { useState, type ReactNode } from 'react';
import { usePushGitHomeRepository } from '@/api/git-home';
import { Badge, Button, Disclosure, Notice } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';

export interface GitHomePushLineProps {
  /** The state of the repository's push, as the server gave it. */
  push: GitHomePush;
  /** The repository's name in the settings, for the retry and for words. */
  repository: string;
  /**
   * Show a button that pushes again when there is something to push. The component calls the push itself
   * (`usePushGitHomeRepository`) and shows the state it gets back.
   */
  retry?: boolean;
  /** One line (inside a dialog or a row) or a line with the reason beneath it (a page). Default `full`. */
  size?: 'compact' | 'full';
}

const said = (e: unknown) =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Something went wrong';

const tries = (n: number) => (n === 1 ? '1 try' : `${n} tries`);

/** What the app does by itself about a push that has not worked, in words. Only said while commits wait. */
const retrySentence = (retry: NonNullable<GitHomePush['retry']>): string => {
  if (retry.stopped) return `Krama stopped trying by itself after ${tries(retry.attempts)}.`;
  if (!retry.nextAt) return 'Krama will try again by itself.';
  const at = new Date(retry.nextAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `Krama will try again by itself at ${at}.`;
};

const changes = (n: number) => (n === 1 ? '1 change is' : `${n} changes are`);

/**
 * Whether what was committed to a repository of the git home reached its remote. The state is said in words, never by
 * colour alone. A push that fails is an answer and is said here; only a request that could not be made is a toast.
 */
export function GitHomePushLine({
  push: given,
  repository,
  retry,
  size = 'full',
}: GitHomePushLineProps) {
  const toast = useToast();
  const pushNow = usePushGitHomeRepository();
  // What the push answered wins over the prop until the prop changes (a new object from the server).
  const [answer, setAnswer] = useState<{ from: GitHomePush; to: GitHomePush } | null>(null);
  const [why, setWhy] = useState(false);
  const push = answer && answer.from === given ? answer.to : given;
  const compact = size === 'compact';

  const run = async () => {
    try {
      const repo = await pushNow.mutateAsync(repository);
      setAnswer({ from: given, to: repo.push });
    } catch (err) {
      toast.error('Could not push', said(err));
    }
  };

  const button = (label: string) =>
    retry ? (
      <Button size="sm" onClick={() => void run()} disabled={pushNow.isPending}>
        {pushNow.isPending ? 'Pushing…' : label}
      </Button>
    ) : null;

  let badge: { tone: 'ok' | 'warn' | 'bad'; text: string } | null = null;
  let sentence: string;
  let action: ReactNode = null;
  switch (push.state) {
    case 'empty':
      sentence = 'Nothing has been kept here yet.';
      break;
    case 'pushed':
      badge = { tone: 'ok', text: 'Pushed' };
      sentence = 'Everything is in the repository.';
      break;
    case 'committed_not_pushed':
      badge = { tone: 'warn', text: 'Not pushed yet' };
      sentence = `${changes(push.ahead)} saved on this instance and not in the repository yet.`;
      action = button('Push now');
      break;
    default:
      badge = { tone: 'bad', text: 'Push failed' };
      sentence = `${changes(push.ahead)} saved on this instance. The push did not work.`;
      action = button('Try again');
  }

  const reason = push.state === 'push_failed' ? push.reason : undefined;
  const waiting = push.state === 'committed_not_pushed' || push.state === 'push_failed';
  const retrying = waiting ? push.retry : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-2" aria-live="polite">
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {badge && <Badge tone={badge.tone}>{badge.text}</Badge>}
          <span className="min-w-0 text-[13px] break-words text-ink2">{sentence}</span>
        </div>
        {action && <div className="sm:ml-auto">{action}</div>}
      </div>
      {retrying && (
        <p className="m-0 text-[13px] break-words text-ink2">{retrySentence(retrying)}</p>
      )}
      {(reason || (compact && retrying)) &&
        (compact ? (
          <Disclosure title="Why" quiet open={why} onOpenChange={setWhy}>
            {why && (
              <div className="flex flex-col gap-1">
                {reason && <p className="m-0 text-[13px] break-words text-ink2">{reason}</p>}
                {retrying && (
                  <p className="m-0 text-[13px] break-words text-ink3">
                    {`Try ${retrying.attempts} of ${retrying.max}.`}
                  </p>
                )}
              </div>
            )}
          </Disclosure>
        ) : (
          <Notice tone="bad">
            <span className="break-words">{reason}</span>
          </Notice>
        ))}
    </div>
  );
}
