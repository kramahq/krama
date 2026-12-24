import { Textarea } from '@/components/ui/base/textarea';
import { Link } from '@tanstack/react-router';
import type { Run } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { CheckCircle2 } from 'lucide-react';
import { useId, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useFollowUp } from '@/api/queries';
import { Badge, Button, Card, Kbd } from '@/components/ui/primitives';
import { RichText } from '@/components/text';
import { cn } from '@/lib/cn';
import { formatMoney, relativeTime } from '@/lib/format';
import { FOLLOW_UP_STATE, followUpGate, followUpThread, type FollowUpView } from '@/lib/follow-ups';

const MAX = 20_000;

/** The key a person holds to send: Command on a Mac, Control elsewhere. */
const sendKey = (): string =>
  typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.userAgent) ? '⌘' : 'Ctrl';

const fullTime = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

/**
 * Where a person asks a finished run for a change. The same team picks it up on the same files, and the run shows as
 * running again as soon as the request is in. Nothing is shown for a run that has not completed.
 */
export function FollowUpComposer({ run, className }: { run: Run; className?: string }) {
  const gate = followUpGate(run);
  const [text, setText] = useState('');
  const send = useFollowUp();
  const id = useId();
  if (!gate.show) return null;

  if (!gate.ok)
    return (
      <div className={cn('flex flex-col gap-1.5', className)}>
        <div className="label">Anything to change?</div>
        <p className="m-0 text-sm text-ink2">
          This run has used its whole budget of {formatMoney(gate.max)}, so the team cannot take on
          more.{' '}
          <Link
            to="/runs/new"
            className="text-ink underline decoration-line2 underline-offset-4 transition-colors duration-150 hover:decoration-ink"
          >
            Start a new run
          </Link>{' '}
          to ask for a change.
        </p>
      </div>
    );

  const empty = text.trim() === '';
  const submit = () => {
    if (empty || send.isPending) return;
    send.mutate({ id: run.id, text: text.trim() }, { onSuccess: () => setText('') });
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    submit();
  };
  // Enter is a new line; Command or Control with Enter sends.
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit();
    }
  };
  const error =
    send.error && (send.error instanceof ApiError ? send.error.message : send.error.message);

  return (
    <form onSubmit={onSubmit} className={cn('flex flex-col gap-2', className)} noValidate>
      <label htmlFor={`${id}-text`} className="label">
        Anything to change?
      </label>
      <Textarea
        id={`${id}-text`}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (send.isError) send.reset();
        }}
        onKeyDown={onKey}
        rows={3}
        maxLength={MAX}
        placeholder="Ask for a change…"
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-hint${error ? ` ${id}-error` : ''}`}
        className="w-full"
      />
      {error && (
        <p id={`${id}-error`} role="alert" className="m-0 text-[13px] text-bad">
          Not sent. {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p id={`${id}-hint`} className="m-0 min-w-0 flex-1 basis-56 text-[13px] text-ink3">
          The same team works on the same files
          {gate.left
            ? `, with ${formatMoney(gate.left)} of the budget left`
            : ', within this run’s budget'}
        </p>
        <div className="ml-auto flex items-center gap-3">
          <span
            className="flex items-center gap-1 text-xs text-ink3 max-sm:hidden pointer-coarse:hidden"
            aria-hidden
          >
            <Kbd>{sendKey()}</Kbd>
            <Kbd>Enter</Kbd>
          </span>
          <Button type="submit" variant="primary" size="sm" disabled={empty} busy={send.isPending}>
            Send
          </Button>
        </div>
      </div>
    </form>
  );
}

function StateMark({ state }: { state: FollowUpView['state'] }) {
  const label = FOLLOW_UP_STATE[state];
  if (state === 'working')
    return (
      <Badge tone="info" dot>
        {label}
      </Badge>
    );
  if (state === 'waiting')
    return (
      <Badge tone="warn" dot>
        {label}
      </Badge>
    );
  if (state === 'done')
    return (
      <span className="inline-flex items-center gap-1 text-[13px] text-ink3">
        <CheckCircle2 className="size-3.5 text-ok" aria-hidden />
        {label}
      </span>
    );
  return (
    <Badge tone={state === 'failed' ? 'bad' : state === 'paused' ? 'warn' : 'neutral'}>
      {label}
    </Badge>
  );
}

/** What people asked of the run after it finished, oldest first, as their own messages. */
export function FollowUpThread({ run }: { run: Run }) {
  const thread = followUpThread(run);
  if (thread.length === 0) return null;
  return (
    <ol className="m-0 flex list-none flex-col gap-4 p-0" aria-label="Changes you asked for">
      {thread.map((f, i) => {
        const current = f.state === 'working' || f.state === 'waiting';
        return (
          <li key={`${f.phaseId}-${i}`} className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-[13px] font-medium text-ink">{f.by.name ?? f.by.id}</span>
              <time className="text-[13px] text-ink3" dateTime={f.at} title={fullTime(f.at)}>
                {relativeTime(f.at)}
              </time>
              <span className="ml-auto">
                <StateMark state={f.state} />
              </span>
            </div>
            <div
              className={cn(
                'rounded-control border px-3 py-2 text-sm break-words',
                current ? 'border-info/35 bg-info/5' : 'border-line bg-panel',
              )}
            >
              <RichText text={f.text} />
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The run as a conversation on its Overview: the changes asked for after it finished, then the place to ask for the
 * next one. Nothing for a run that has neither.
 */
export function RunConversation({ run }: { run: Run }) {
  const asked = (run.followUps?.length ?? 0) > 0;
  const open = followUpGate(run).show;
  if (!asked && !open) return null;
  return (
    <Card className="flex flex-col gap-4 p-4">
      {asked && (
        <section aria-label="Changes you asked for" className="flex flex-col gap-3">
          <div className="label">Changes you asked for</div>
          <FollowUpThread run={run} />
        </section>
      )}
      {open && <FollowUpComposer run={run} className={cn(asked && 'border-t border-line pt-4')} />}
    </Card>
  );
}
