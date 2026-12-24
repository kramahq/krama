import { Input } from '@/components/ui/base/input';
import { Textarea } from '@/components/ui/base/textarea';
import type { Decision } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { Clock } from 'lucide-react';
import { useState } from 'react';
import { useDeferDecision, useReassignDecision } from '@/api/queries';
import { cn } from '@/lib/cn';
import { isSnoozed, shortLocal, snoozePresets } from '@/lib/snooze';
import {
  GlassDropdownMenu,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuTrigger,
} from './liquid-glass/glass-dropdown-menu';
import { Button, Disclosure, Field } from './ui/primitives';
import { useToast } from './ui/toast';

const split = (text: string): string[] =>
  text
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean);

/** A quiet line for a decision that is snoozed. It can still be answered. */
export function SnoozedLine({
  decision: d,
  className,
}: {
  decision: Decision;
  className?: string;
}) {
  if (!isSnoozed(d) || d.status !== 'pending') return null;
  return (
    <p className={cn('m-0 flex items-center gap-1.5 text-[13px] text-ink2', className)}>
      <Clock className="size-3.5 shrink-0" aria-hidden />
      Snoozed until {shortLocal(d.deferredUntil!)}
    </p>
  );
}

/** "Snooze" with the times it can go to. Nothing at all unless this decision can be snoozed. */
export function SnoozeButton({
  decision: d,
  size,
  side,
}: {
  decision: Decision;
  size?: 'sm' | 'md' | 'lg';
  side?: 'bottom' | 'top';
}) {
  const defer = useDeferDecision();
  const toast = useToast();
  if (!d.links?.defer || d.status !== 'pending') return null;
  const presets = snoozePresets(new Date(), d.deadline);
  if (presets.length === 0) return null;

  function pick(until: Date) {
    defer.mutate(
      { id: d.id, until: until.toISOString() },
      {
        onSuccess: () => toast.ok(`Snoozed until ${shortLocal(until.toISOString())}`),
        onError: (e) =>
          toast.error(
            'Could not snooze this',
            e instanceof ApiError ? e.message : 'Try again in a moment',
          ),
      },
    );
  }

  return (
    <GlassDropdownMenu modal={false}>
      <GlassDropdownMenuTrigger
        disabled={defer.isPending}
        className={
          size === 'lg'
            ? 'h-12!'
            : size === 'sm'
              ? 'h-8! px-4! text-[13px]!'
              : 'pointer-coarse:h-11!'
        }
      >
        <Clock className="size-4" aria-hidden /> Snooze
      </GlassDropdownMenuTrigger>
      <GlassDropdownMenuContent align="start" side={side} className="min-w-56">
        {presets.map((p) => (
          <GlassDropdownMenuItem
            key={p.id}
            onSelect={() => pick(p.until)}
            className="justify-between gap-4 pointer-coarse:h-11!"
          >
            {p.label}
            <span className="text-xs font-normal opacity-60">
              {shortLocal(p.until.toISOString())}
            </span>
          </GlassDropdownMenuItem>
        ))}
      </GlassDropdownMenuContent>
    </GlassDropdownMenu>
  );
}

/** The second level of a decision: who it is with now, and handing it to someone else. */
export function HandOver({ decision: d }: { decision: Decision }) {
  const reassign = useReassignDecision();
  const toast = useToast();
  const [users, setUsers] = useState('');
  const [roles, setRoles] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | undefined>();
  if (!d.links?.reassign || d.status !== 'pending') return null;

  const people = split(users);
  const groups = split(roles);
  const empty = people.length + groups.length === 0;
  const now = [
    ...(d.assignees?.users ?? []),
    ...(d.assignees?.roles ?? []).map((r) => `the ${r} role`),
  ];

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(undefined);
    reassign.mutate(
      {
        id: d.id,
        body: {
          ...(people.length ? { users: people } : {}),
          ...(groups.length ? { roles: groups } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      },
      {
        onSuccess: () => {
          toast.ok('Handed over');
          setUsers('');
          setRoles('');
          setNote('');
        },
        onError: (err) =>
          setError(
            err instanceof ApiError && err.status === 403
              ? 'Only someone this decision is assigned to, or an operator, can hand it on'
              : err.message,
          ),
      },
    );
  }

  return (
    <Disclosure quiet title="More options" className="border-t border-line pt-2">
      <form
        onSubmit={submit}
        className="flex flex-col gap-3 pt-2"
        aria-label="Hand to someone else"
      >
        <div className="text-sm font-medium">Hand to someone else</div>
        <p className="m-0 text-[13px] text-ink2">
          {now.length
            ? `With ${now.join(', ')} now`
            : 'Anyone who can answer decisions can answer this now'}
        </p>
        <Field
          label="People"
          htmlFor={`${d.id}-users`}
          hint="User ids, separated by commas"
          optional
        >
          <Input
            id={`${d.id}-users`}
            value={users}
            onChange={(e) => setUsers(e.target.value)}
            className="w-full"
          />
        </Field>
        <Field label="Roles" htmlFor={`${d.id}-roles`} hint="Separated by commas" optional>
          <Input
            id={`${d.id}-roles`}
            value={roles}
            onChange={(e) => setRoles(e.target.value)}
            className="w-full"
          />
        </Field>
        <Field label="Note" htmlFor={`${d.id}-note`} optional>
          <Textarea
            id={`${d.id}-note`}
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="w-full"
          />
        </Field>
        {error && (
          <p role="alert" className="m-0 text-[13px] text-bad">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button type="submit" variant="secondary" disabled={empty} busy={reassign.isPending}>
            Hand over
          </Button>
          {empty && <span className="text-[13px] text-ink2">Name at least one person or role</span>}
        </div>
      </form>
    </Disclosure>
  );
}
