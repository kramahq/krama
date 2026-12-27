import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/base/textarea';
import { Link } from '@tanstack/react-router';
import type { Decision } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { CircleDot } from 'lucide-react';
import { useState } from 'react';
import { useMe, useResolveDecision } from '@/api/queries';
import { answerBody } from '@/lib/decision-answer';
import { cn } from '@/lib/cn';
import { Button, Card, LinkButton } from './ui/primitives';
import { useToast } from './ui/toast';
import { RunDeliverables } from './run-deliverables';
import { RichText } from './text';
import { SkipsOthers } from './skips-others';
import { HandOver, SnoozeButton, SnoozedLine } from './decision-snooze';

/**
 * A question from a run, answered where you are looking at the run. It makes the same call with the same note field as the
 * Inbox; an answer that carries a note, or that says no, is confirmed first, the others are sent at once.
 */
export function DecisionCard({ decision: d }: { decision: Decision }) {
  const me = useMe();
  const resolve = useResolveDecision();
  const toast = useToast();
  const [choice, setChoice] = useState<string | undefined>(undefined);
  const [note, setNote] = useState('');
  const option = d.options.find((o) => o.id === choice);
  const mine = d.approvals?.some((a) => a.by.id === me.data?.id) ?? false;
  const needsNote = !!option?.input?.required && note.trim() === '';

  function send(optionId: string, text: string) {
    const o = d.options.find((x) => x.id === optionId);
    if (!o) return;
    resolve.mutate(
      { id: d.id, body: answerBody(d, o, text) },
      {
        onSuccess: () => toast.ok(o.label, o.effect),
        onError: (e) =>
          toast.error(
            e instanceof ApiError && e.code === 'decision_resolved'
              ? 'Someone already resolved this'
              : 'Could not save your answer',
            e.message,
          ),
      },
    );
  }

  const pick = (id: string) => {
    const o = d.options.find((x) => x.id === id)!;
    if (o.input || o.style === 'danger') {
      // A note written for one answer does not belong to another.
      if (id !== choice) setNote('');
      setChoice(id);
    } else send(id, '');
  };

  return (
    <Card
      role="group"
      aria-label="A question for you"
      className="flex flex-col gap-3 p-4 ring-2 ring-accent/45"
    >
      <div className="flex items-center gap-2 font-medium">
        <CircleDot className="size-4 shrink-0 text-accent" aria-hidden />
        {d.title}
      </div>
      {/* The whole question: it is what the person is about to approve, so none of it is clipped. */}
      <RichText text={d.question} className="text-sm break-words" />
      {/* A plain question has nothing to approve. */}
      {d.runId && d.kind !== 'input' && (
        <RunDeliverables runId={d.runId} artifactIds={d.context?.artifacts} />
      )}
      <SnoozedLine decision={d} />
      <SkipsOthers decision={d} />
      {mine ? (
        <p className="m-0 text-sm text-ink2">
          You already answered this. It waits for the other approvers.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-start gap-x-3 gap-y-3">
            {d.options.map((o) => (
              <div key={o.id} className="flex max-w-56 flex-col gap-1">
                <Button
                  variant={
                    o.id === choice
                      ? 'secondary'
                      : o.style === 'primary'
                        ? 'primary'
                        : o.style === 'danger'
                          ? 'danger'
                          : 'secondary'
                  }
                  aria-pressed={o.id === choice}
                  disabled={resolve.isPending}
                  onClick={() => pick(o.id)}
                  className={cn('self-start', o.id === choice && 'border-ink')}
                >
                  {o.label}
                </Button>
                {o.effect && <span className="text-xs text-ink2">{o.effect}</span>}
              </div>
            ))}
            <SnoozeButton decision={d} />
            <LinkButton variant="ghost">
              <Link to="/inbox" search={{ id: d.id }}>
                Open in Inbox
              </Link>
            </LinkButton>
          </div>
          {option && (
            <div className="flex flex-col gap-3 border-t border-line pt-3">
              {option.input &&
                (option.input.kind === 'choice' && option.input.choices ? (
                  <Select
                    aria-label={option.input.label}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    className="w-full sm:w-auto"
                  >
                    <option value="">Choose…</option>
                    {option.input.choices.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </Select>
                ) : (
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[13px] font-medium">
                      {option.input.label}
                      {option.input.required && <span className="text-bad"> *</span>}
                    </span>
                    <Textarea
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      rows={2}
                      className="w-full"
                    />
                  </label>
                ))}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <Button
                  variant={option.style === 'danger' ? 'danger' : 'primary'}
                  disabled={needsNote}
                  busy={resolve.isPending}
                  onClick={() => send(option.id, note)}
                >
                  Confirm: {option.label}
                </Button>
                {needsNote && option.input && (
                  <span className="text-[13px] text-ink2">
                    {`Fill in "${option.input.label}" to confirm`}
                  </span>
                )}
              </div>
            </div>
          )}
        </>
      )}
      <HandOver decision={d} />
    </Card>
  );
}
