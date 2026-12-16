import { Link } from '@tanstack/react-router';
import type { Schedule } from '@kramahq/contract';
import { Inbox, Pause, Play, Rocket, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useScheduleAction } from '@/api/queries';
import { Badge, Button } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { formatWhen, waitingText } from '@/lib/schedule';
import { SCHEDULE_STATUS } from '@/lib/status';

export function ScheduleStatusBadge({ status }: { status: Schedule['status'] }) {
  const s = SCHEDULE_STATUS[status];
  return (
    <Badge tone={s.tone} dot>
      {s.label}
    </Badge>
  );
}

/** A fire held until its computer is back: the sentence, and when it gives up. Nothing for a schedule that is not waiting. */
export function WaitingNote({ schedule: s }: { schedule: Schedule }) {
  if (!s.waiting) return null;
  return (
    <p role="status" className="m-0 text-sm text-ink2">
      {waitingText(s.waiting, formatWhen)}
    </p>
  );
}

/** What a person has to do about a schedule an agent made. It is confirmed in the Inbox, not here. */
export function ProposedNote() {
  return (
    <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink2">
      <Inbox className="size-4 shrink-0 text-warn" aria-hidden />
      <span>Waiting for your confirmation in the Inbox.</span>
      <Link to="/inbox" className="text-ink underline">
        Open the Inbox
      </Link>
    </p>
  );
}

/**
 * Pause or resume, run now, delete (with a second step). What is offered follows what the server accepts: a proposed
 * schedule can be neither paused, resumed nor fired, only deleted.
 */
export function ScheduleActions({
  schedule: s,
  onDeleted,
}: {
  schedule: Schedule;
  onDeleted?: () => void;
}) {
  const toast = useToast();
  const pause = useScheduleAction('pause');
  const resume = useScheduleAction('resume');
  const fire = useScheduleAction('fire');
  const remove = useScheduleAction('delete');
  const [confirm, setConfirm] = useState(false);
  const proposed = s.status === 'proposed';

  async function go(
    act: { mutateAsync: (id: string) => Promise<unknown> },
    failed: string,
    done: () => void,
  ) {
    try {
      await act.mutateAsync(s.id);
      done();
    } catch (e) {
      toast.error(failed, e instanceof Error ? e.message : undefined);
    }
  }

  if (confirm)
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-ink2">
          Delete “{s.name}”? Runs it already started carry on.
        </span>
        <Button
          variant="danger"
          size="sm"
          busy={remove.isPending}
          onClick={() =>
            void go(remove, 'Could not delete the schedule', () => {
              setConfirm(false);
              toast.ok('Schedule deleted', s.name);
              onDeleted?.();
            })
          }
        >
          Delete schedule
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={remove.isPending}
          onClick={() => setConfirm(false)}
        >
          Keep it
        </Button>
      </div>
    );

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {s.status === 'active' && (
        <Button
          size="sm"
          aria-label={`Pause: ${s.name}`}
          busy={pause.isPending}
          onClick={() =>
            void go(pause, 'Could not pause the schedule', () =>
              toast.ok('Schedule paused', s.name),
            )
          }
        >
          <Pause className="size-3.5" aria-hidden /> Pause
        </Button>
      )}
      {!proposed && s.status !== 'active' && (
        <Button
          size="sm"
          aria-label={`Resume: ${s.name}`}
          busy={resume.isPending}
          onClick={() =>
            void go(resume, 'Could not resume the schedule', () =>
              toast.ok('Schedule resumed', s.name),
            )
          }
        >
          <Play className="size-3.5" aria-hidden /> Resume
        </Button>
      )}
      {!proposed && (
        <Button
          size="sm"
          aria-label={`Run now: ${s.name}`}
          busy={fire.isPending}
          onClick={() =>
            void go(fire, 'Could not start a run', () =>
              toast.ok('Run started', `A run of “${s.name}” is under way. Find it under Runs.`),
            )
          }
        >
          <Rocket className="size-3.5" aria-hidden /> Run now
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Delete: ${s.name}`}
        onClick={() => setConfirm(true)}
      >
        <Trash2 className="size-3.5" aria-hidden /> Delete
      </Button>
    </div>
  );
}
