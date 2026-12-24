import { Link } from '@tanstack/react-router';
import type { Schedule } from '@kramahq/contract';
import { Pencil, Pause, Play, Rocket, Trash2 } from 'lucide-react';
import { useMe, useScheduleAction } from '@/api/queries';
import { Badge, Button, Notice, LinkButton } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { hideForUndo, releaseHidden } from '@/lib/pending-removals';
import { canOperate } from '@/lib/roles';
import { formatWhen, waitingText } from '@/lib/schedule';
import { SCHEDULE_STATUS } from '@/lib/status';

export function ScheduleStatusBadge({ status }: { status: Schedule['status'] }) {
  const s = SCHEDULE_STATUS[status];
  return (
    <Badge tone={s.tone} dot={status === 'active'}>
      {s.label}
    </Badge>
  );
}

/** A fire held until its computer is back: the sentence, and when it gives up. Nothing for a schedule that is not waiting. */
export function WaitingNote({ schedule: s }: { schedule: Schedule }) {
  if (!s.waiting) return null;
  return <Notice>{waitingText(s.waiting, formatWhen)}</Notice>;
}

/** What a person has to do about a schedule an agent made. It is confirmed in the Inbox, not here. */
export function ProposedNote() {
  return (
    <Notice
      tone="warn"
      action={
        <LinkButton size="sm">
          <Link to="/inbox">Open the Inbox</Link>
        </LinkButton>
      }
    >
      Waiting for your confirmation in the Inbox.
    </Notice>
  );
}

/** The line a row shows after "Run now" worked, with the way to the run it started. */
export function StartedNote({ runId }: { runId: string }) {
  return (
    <span className="flex flex-wrap items-center gap-x-2 text-[13px] text-ink2">
      <span>Started just now</span>
      <Link to="/runs/$runId" params={{ runId }} className="text-ink underline">
        Open the run
      </Link>
    </span>
  );
}

/**
 * Pause or resume, run now, delete (after a question). What is offered follows what the server accepts: a proposed
 * schedule can be neither paused, resumed nor fired, only deleted. Only someone who may change schedules sees any of it.
 */
export function ScheduleActions({
  schedule: s,
  onDeleted,
  onStarted,
  edit,
}: {
  schedule: Schedule;
  /** Show "Edit", the way to the form that changes the schedule. */
  edit?: boolean;
  onDeleted?: () => void;
  /** Called with the id of the run "Run now" started, when the server says which. */
  onStarted?: (runId: string) => void;
}) {
  const toast = useToast();
  const me = useMe();
  const pause = useScheduleAction('pause');
  const resume = useScheduleAction('resume');
  const fire = useScheduleAction('fire');
  const remove = useScheduleAction('delete');
  const proposed = s.status === 'proposed';

  if (!canOperate(me.data?.roles)) return null;

  async function go<T>(
    act: { mutateAsync: (id: string) => Promise<T> },
    failed: string,
    done: (result: T) => void,
  ) {
    try {
      done(await act.mutateAsync(s.id));
    } catch (e) {
      toast.error(failed, e instanceof Error ? e.message : undefined);
    }
  }

  /**
   * Deleting is one click. The schedule leaves the lists at once and the delete is sent when the time for "Undo" is up,
   * so closing the tab inside that time keeps the schedule. Runs it already started carry on either way.
   */
  function deleteWithUndo() {
    hideForUndo('schedule', s.id);
    onDeleted?.();
    toast.undoable({
      title: 'Schedule deleted',
      detail: s.name,
      undo: () => releaseHidden('schedule', s.id),
      commit: async () => {
        try {
          await remove.mutateAsync(s.id);
        } catch (e) {
          toast.error('Could not delete the schedule', e instanceof Error ? e.message : undefined);
        } finally {
          releaseHidden('schedule', s.id);
        }
      },
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-1">
      {edit && (
        <LinkButton size="sm" variant="ghost">
          <Link
            to="/schedules/$scheduleId/edit"
            params={{ scheduleId: s.id }}
            aria-label={`Edit: ${s.name}`}
          >
            <Pencil className="size-3.5" aria-hidden /> Edit
          </Link>
        </LinkButton>
      )}
      {s.status === 'active' && (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Pause: ${s.name}`}
          busy={pause.isPending}
          onClick={() =>
            void go(pause, 'Could not pause the schedule', () =>
              toast.undoable({
                title: 'Schedule paused',
                detail: s.name,
                undo: () => resume.mutateAsync(s.id),
              }),
            )
          }
        >
          {!pause.isPending && <Pause className="size-3.5" aria-hidden />} Pause
        </Button>
      )}
      {!proposed && s.status !== 'active' && (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Resume: ${s.name}`}
          busy={resume.isPending}
          onClick={() =>
            void go(resume, 'Could not resume the schedule', () =>
              toast.ok('Schedule resumed', s.name),
            )
          }
        >
          {!resume.isPending && <Play className="size-3.5" aria-hidden />} Resume
        </Button>
      )}
      {!proposed && (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Run now: ${s.name}`}
          busy={fire.isPending}
          onClick={() =>
            void go(fire, 'Could not start a run', (run) => {
              toast.ok('Run started', `A run of “${s.name}” is under way`);
              const id = (run as { id?: unknown } | undefined)?.id;
              if (typeof id === 'string') onStarted?.(id);
            })
          }
        >
          {!fire.isPending && <Rocket className="size-3.5" aria-hidden />} Run now
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        className="text-ink2 hover:text-bad"
        aria-label={`Delete: ${s.name}`}
        onClick={deleteWithUndo}
      >
        <Trash2 className="size-3.5" aria-hidden /> Delete
      </Button>
    </div>
  );
}
