import { Link } from '@tanstack/react-router';
import type { Decision } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { CircleDot } from 'lucide-react';
import { useState } from 'react';
import { useMe, useResolveDecision } from '@/api/queries';
import { answerBody } from '@/lib/decision-answer';
import { cn } from '@/lib/cn';
import { Button, Card } from './ui/primitives';
import { useToast } from './ui/toast';
import { RunDeliverables } from './run-deliverables';
import { RichText } from './text';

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
    if (o.input || o.style === 'danger') setChoice(id);
    else send(id, '');
  };

  return (
    <Card className="border-warn/40 bg-warn/8 p-4" aria-label="A question for you" role="group">
      <div className="mb-1 flex items-center gap-2 font-medium">
        <CircleDot className="size-4 text-warn" aria-hidden /> {d.title}
      </div>
      {/* The whole question: it is what the person is about to approve, so none of it is clipped. */}
      <RichText text={d.question} className="text-sm break-words text-ink2" />
      {d.runId && <RunDeliverables runId={d.runId} className="mt-3" />}
      {mine ? (
        <p className="m-0 mt-3 text-sm text-ink2">
          You already answered this. It waits for the other approvers.
        </p>
      ) : (
        <div className="mt-3 flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {d.options.map((o) => (
              <Button
                key={o.id}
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
                title={o.effect}
                disabled={resolve.isPending}
                onClick={() => pick(o.id)}
                className={cn(o.id === choice && 'ring-1 ring-ink')}
              >
                {o.label}
              </Button>
            ))}
            <Link
              to="/inbox"
              search={{ id: d.id }}
              className="ml-auto text-sm text-ink underline decoration-line2 underline-offset-2"
            >
              Open in Inbox
            </Link>
          </div>
          {option && (
            <div className="flex flex-col gap-2">
              {option.input &&
                (option.input.kind === 'choice' && option.input.choices ? (
                  <select
                    aria-label={option.input.label}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    className="h-9 rounded-lg border border-line2 bg-raised px-2.5"
                  >
                    <option value="">Choose…</option>
                    {option.input.choices.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                ) : (
                  <label className="flex flex-col gap-1.5">
                    <span className="text-sm font-medium">
                      {option.input.label}
                      {option.input.required && <span className="text-bad"> *</span>}
                    </span>
                    <textarea
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      rows={2}
                      className="rounded-lg border border-line2 bg-raised p-2.5 text-sm"
                    />
                  </label>
                ))}
              <div className="flex items-center gap-3">
                <Button
                  variant={option.style === 'danger' ? 'danger' : 'primary'}
                  disabled={needsNote}
                  busy={resolve.isPending}
                  onClick={() => send(option.id, note)}
                >
                  Confirm: {option.label}
                </Button>
                {option.effect && <span className="text-xs text-ink3">{option.effect}</span>}
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
