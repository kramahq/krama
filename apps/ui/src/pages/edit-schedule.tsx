import { Link, useParams } from '@tanstack/react-router';
import type { Schedule } from '@kramahq/contract';
import { useSchedule } from '@/api/queries';
import { ScheduleForm } from '@/components/schedule-form';
import { BackLink, Page, Skeleton } from '@/components/ui/primitives';
import { LoadError } from './errors';

/** Change a schedule. The form is made again whenever the schedule's version changes, so it never edits a stale copy. */
export function EditSchedulePage() {
  const { scheduleId } = useParams({ from: '/schedules/$scheduleId/edit' });
  const query = useSchedule(scheduleId);
  const back = (
    <BackLink>
      <Link to="/schedules">Schedules</Link>
    </BackLink>
  );
  if (query.isError)
    return (
      <Page width="narrow">
        <div className="pt-6 md:pt-8">{back}</div>
        <LoadError error={query.error} retry={() => void query.refetch()} />
      </Page>
    );
  if (!query.data)
    return (
      <Page width="narrow">
        <div className="flex flex-col gap-3 pt-6 pb-5 md:pt-8">
          {back}
          <Skeleton className="h-8 w-72 max-w-full" />
          <Skeleton className="h-40" />
        </div>
      </Page>
    );
  const s = query.data as Schedule;
  return (
    <ScheduleForm
      key={`${s.id}:${s.version ?? 0}`}
      schedule={s}
      onReload={() => void query.refetch()}
    />
  );
}
