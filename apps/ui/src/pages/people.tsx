import { ApiError } from '@kramahq/sdk';
import type { OrgMember } from '@kramahq/contract';
import { Users } from 'lucide-react';
import { useState } from 'react';
import { Select } from '@/components/ui/select';
import { useMe, useMembers, useUpdateMember } from '@/api/queries';
import { Dialog } from '@/components/ui/overlay';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Notice,
  Page,
  PageHeader,
  Skeleton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { relativeTime } from '@/lib/format';
import { isAdmin, ROLE_ADDS, ROLE_LADDER, roleChange, roleWord, type RoleName } from '@/lib/roles';
import { LoadError } from './errors';

const said = (e: unknown) =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Something went wrong';

/**
 * Manage, People. For an administrator: everyone in the organisation and the role each holds. The default view is a
 * name and a role per person with one button to change it; the id, the dates and what each role may do are behind
 * "Details". Changing a role says what the person gains or loses before anything is changed.
 */
export function PeoplePage() {
  const me = useMe();
  const admin = isAdmin(me.data?.roles);
  const members = useMembers(admin);
  const [details, setDetails] = useState(false);
  const [changing, setChanging] = useState<OrgMember | undefined>();
  const items = members.data?.items ?? [];
  const admins = items.filter((m) => m.role === 'admin').length;

  return (
    <Page>
      <div className="flex w-full flex-col">
        <PageHeader title="People" sub="Who is in your organisation and what each person may do">
          {admin && members.data && items.length > 0 && (
            <Button variant="ghost" onClick={() => setDetails((d) => !d)} aria-expanded={details}>
              {details ? 'Hide details' : 'Details'}
            </Button>
          )}
        </PageHeader>

        <div className="flex flex-col gap-4">
          {me.data && !admin && (
            <Notice>
              Only an administrator can see the people of the organisation and change roles
            </Notice>
          )}
          {admin && members.isPending && (
            <Card className="flex flex-col gap-3 p-4">
              <Skeleton className="h-10" />
              <Skeleton className="h-10" />
              <Skeleton className="h-10" />
            </Card>
          )}
          {admin && members.isError && (
            <LoadError error={members.error} retry={() => void members.refetch()} />
          )}
          {admin && members.data && items.length === 0 && (
            <Card>
              <EmptyState icon={<Users aria-hidden />} title="No one has signed in yet">
                People appear here after they first sign in with your identity provider. You are not
                listed when you use the local token.
              </EmptyState>
            </Card>
          )}
          {items.length > 0 && (
            <Card className="overflow-hidden">
              <ul className="m-0 list-none divide-y divide-line p-0">
                {items.map((m) => (
                  <PersonRow
                    key={m.userId}
                    member={m}
                    details={details}
                    onChange={() => setChanging(m)}
                  />
                ))}
              </ul>
            </Card>
          )}
          {admin && details && items.length > 0 && <WhatRolesMean />}
        </div>
      </div>
      {changing && (
        <ChangeRole
          member={changing}
          onlyAdmin={changing.role === 'admin' && admins === 1}
          onClose={() => setChanging(undefined)}
        />
      )}
    </Page>
  );
}

function PersonRow({
  member: m,
  details,
  onChange,
}: {
  member: OrgMember;
  details: boolean;
  onChange: () => void;
}) {
  return (
    <li className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-48 flex-col">
          <span className="truncate font-medium">
            {m.name}
            {m.you && <span className="font-normal text-ink3"> (you)</span>}
          </span>
          {m.email && <span className="truncate text-[13px] text-ink3">{m.email}</span>}
        </div>
        <Badge tone={m.role === 'admin' ? 'info' : 'neutral'}>{roleWord(m.role)}</Badge>
        <Button size="sm" onClick={onChange} aria-label={`Change role of ${m.name}`}>
          Change role
        </Button>
      </div>
      {details && (
        <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-3 well p-3 sm:grid-cols-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <dt className="label">Person id</dt>
            <dd className="measured m-0 text-[13px] break-all">{m.userId}</dd>
          </div>
          <div className="flex min-w-0 flex-col gap-0.5">
            <dt className="label">Joined</dt>
            <dd className="m-0 text-[13px]">{relativeTime(m.createdAt)}</dd>
          </div>
          <div className="flex min-w-0 flex-col gap-0.5">
            <dt className="label">Last signed in</dt>
            <dd className="m-0 text-[13px]">
              {m.lastSignInAt ? relativeTime(m.lastSignInAt) : 'Not yet'}
            </dd>
          </div>
        </dl>
      )}
    </li>
  );
}

/** The ladder in words: each role can do what the ones before it can, and one thing more. */
function WhatRolesMean() {
  return (
    <Card className="p-4">
      <h2 className="m-0 mb-1 text-base font-medium">What each role may do</h2>
      <p className="m-0 mb-3 text-[13px] text-ink3">
        Each role can do everything the roles listed before it can, and one thing more.
      </p>
      <ol className="m-0 flex list-none flex-col gap-2 p-0">
        {ROLE_LADDER.map((r) => (
          <li key={r} className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
            <span className="w-28 shrink-0 text-sm font-medium">{roleWord(r)}</span>
            <span className="text-[13px] text-ink2">Can {ROLE_ADDS[r]}</span>
          </li>
        ))}
      </ol>
    </Card>
  );
}

/** One question, answered before the role changes: pick the role, read what the person gains or loses, confirm. */
function ChangeRole({
  member: m,
  onlyAdmin,
  onClose,
}: {
  member: OrgMember;
  onlyAdmin: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const update = useUpdateMember();
  const [role, setRole] = useState<RoleName>(m.role as RoleName);
  const { gains, loses } = roleChange(m.role, role);
  const same = role === m.role;
  const stuck = onlyAdmin && role !== 'admin';
  const selfDemote = m.you && m.role === 'admin' && role !== 'admin';

  const save = async () => {
    try {
      await update.mutateAsync({ userId: m.userId, role });
      toast.ok(`${m.name} is now ${roleWord(role).toLowerCase()}`);
      onClose();
    } catch (e) {
      toast.error('Could not change the role', said(e));
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Change the role of ${m.name}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            busy={update.isPending}
            disabled={same || stuck}
            onClick={() => void save()}
          >
            {same ? 'Change role' : `Make ${roleWord(role).toLowerCase()}`}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 pb-2">
        <Field label="Role" htmlFor="member-role">
          <Select
            id="member-role"
            value={role}
            onChange={(e) => setRole(e.target.value as RoleName)}
            className="w-full"
          >
            {ROLE_LADDER.map((r) => (
              <option key={r} value={r}>
                {roleWord(r)}
              </option>
            ))}
          </Select>
        </Field>
        <div aria-live="polite" className="flex flex-col gap-2 text-[13px]">
          {same && <p className="m-0 text-ink3">Pick a different role to see what changes</p>}
          {gains.length > 0 && (
            <div>
              <p className="m-0 font-medium text-ink">{m.name} will be able to</p>
              <ul className="m-0 list-disc pl-5">
                {gains.map((g) => (
                  <li key={g}>{g}</li>
                ))}
              </ul>
            </div>
          )}
          {loses.length > 0 && (
            <div>
              <p className="m-0 font-medium text-ink">{m.name} will no longer be able to</p>
              <ul className="m-0 list-disc pl-5">
                {loses.map((g) => (
                  <li key={g}>{g}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
        {stuck && (
          <Notice tone="warn">
            {m.you ? 'You are' : `${m.name} is`} the only administrator. Make someone else an
            administrator first.
          </Notice>
        )}
        {selfDemote && !stuck && (
          <Notice tone="warn">
            This is your own role. You will lose this page and cannot give the role back to
            yourself.
          </Notice>
        )}
      </div>
    </Dialog>
  );
}
