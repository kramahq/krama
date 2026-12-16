import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { ORG_ROLES, type OrgRole } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { CheckCircle2, Laptop, Plus, Server } from 'lucide-react';
import { useState } from 'react';
import {
  useCreateEnrolmentToken,
  useEnrolmentTokens,
  useMe,
  useRevokeRunner,
  useRunners,
  useRunnerSettings,
  useUpdateRunnerSettings,
} from '@/api/queries';
import { CopyCommand } from '@/components/copy-command';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  PageHeader,
  Segmented,
  Skeleton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { relativeTime } from '@/lib/format';
import {
  STATE_TONE,
  deviceCodeUrl,
  detectOs,
  installCommand,
  isAdmin,
  runnerAwakeText,
  runnerDetailRows,
  runnerKindText,
  runnerState,
  runnerStatusText,
  serverOrigin,
  updateDetailRows,
  type RunnerOs,
  type RunnerView,
} from '@/lib/runners';
import { LoadError } from './errors';
import { UpdatesSection, UpdateSummary } from './runners-updates';

// ---- Your machines -------------------------------------------------------------------

/** What this page says on a server that has no machines feature (a local `krama serve`, for one). */
function Unavailable({ detail, admin }: { detail: string; admin: boolean }) {
  return (
    <Card>
      <EmptyState
        icon={<Laptop className="size-8" aria-hidden />}
        title="Machines are not available on this server"
      >
        Your agents run on the computer this server runs on, so there is nothing to connect. Runs
        work as they are.
        {admin && (
          <details className="mt-3 text-left text-xs text-ink3">
            <summary className="cursor-pointer text-center">Details for administrators</summary>
            <p className="m-0 mt-2">The server says: {detail}</p>
          </details>
        )}
      </EmptyState>
    </Card>
  );
}

/** The machines attached to the organisation: yours, or everyone's for an administrator. */
export function RunnersPage() {
  const me = useMe();
  const runners = useRunners();
  const { runner: focus } = useSearch({ from: '/runners' });
  const admin = isAdmin(me.data);
  const items = runners.data?.items ?? [];
  const unavailable = runners.data?.unavailable;
  // Revoked machines stay in the list for the record, after the ones that work.
  const sorted = [...items].sort(
    (a, b) => Number(runnerState(a) === 'revoked') - Number(runnerState(b) === 'revoked'),
  );
  return (
    <>
      <PageHeader
        title="Machines"
        sub={
          admin
            ? 'Every machine attached to your organisation'
            : 'The machines your agents can run on'
        }
      >
        {runners.data && !unavailable && (
          <Link to="/runners/connect" className="no-underline">
            <Button variant="primary">
              <Plus className="size-4" aria-hidden /> Connect a machine
            </Button>
          </Link>
        )}
      </PageHeader>
      <div className="mx-auto flex max-w-4xl flex-col gap-3 px-4 pb-10 md:px-7">
        {runners.isPending && <Skeleton className="h-32 w-full" />}
        {runners.isError && (
          <LoadError error={runners.error} retry={() => void runners.refetch()} />
        )}
        {unavailable && <Unavailable detail={unavailable} admin={admin} />}
        {runners.data && !unavailable && items.length === 0 && (
          <Card>
            <EmptyState
              icon={<Laptop className="size-8" aria-hidden />}
              title="No machines yet"
              action={
                <Link to="/runners/connect" className="no-underline">
                  <Button variant="primary">Connect a machine</Button>
                </Link>
              }
            >
              Connect your laptop and your agents can work on your own files and tools, with your
              approval.
            </EmptyState>
          </Card>
        )}
        {sorted.map((r) => (
          <RunnerRow
            key={r.id}
            runner={r}
            meId={me.data?.id}
            focused={r.id === focus}
            admin={admin}
          />
        ))}
        {admin && runners.data && !unavailable && <UpdatesSection runners={items} />}
      </div>
    </>
  );
}

function RunnerRow({
  runner: r,
  meId,
  focused,
  admin,
}: {
  runner: RunnerView;
  meId: string | undefined;
  focused: boolean;
  admin: boolean;
}) {
  const [details, setDetails] = useState(focused);
  const [confirm, setConfirm] = useState(false);
  const revoke = useRevokeRunner();
  const toast = useToast();
  const state = runnerState(r);
  const Icon = r.kind === 'hosted' ? Server : Laptop;

  function doRevoke() {
    revoke.mutate(r.id, {
      onSuccess: () => {
        setConfirm(false);
        toast.ok('Machine revoked', `${r.name} is disconnected.`);
      },
      onError: (e) => toast.error('Could not revoke the machine', e.message),
    });
  }

  return (
    <Card
      className={focused ? 'border-ink p-4 ring-1 ring-ink' : 'p-4'}
      aria-label={`Machine ${r.name}`}
      id={r.id}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Icon className="size-5 shrink-0 text-ink3" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[15px] font-medium">{r.name}</span>
            <Badge tone={STATE_TONE[state]} dot>
              {runnerStatusText(r, relativeTime)}
            </Badge>
          </div>
          <div className="text-sm text-ink2">
            {runnerKindText(r, meId)}
            {r.os ? ` · ${r.os}` : ''}
          </div>
          {runnerAwakeText(r).map((t) => (
            <div key={t} className="text-xs text-ink3">
              {t}
            </div>
          ))}
          {state !== 'revoked' && <UpdateSummary runner={r} />}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={details}
            aria-label={`${details ? 'Hide details' : 'Details'}: ${r.name}`}
            onClick={() => setDetails((d) => !d)}
          >
            {details ? 'Hide details' : 'Details'}
          </Button>
          {state !== 'revoked' && !confirm && (
            <Button
              size="sm"
              variant="danger"
              aria-label={`Revoke: ${r.name}`}
              onClick={() => setConfirm(true)}
            >
              Revoke
            </Button>
          )}
        </div>
      </div>
      {confirm && (
        <div
          role="alertdialog"
          aria-label={`Revoke ${r.name}`}
          className="mt-3 flex flex-col gap-2 rounded-lg border border-bad/30 bg-bad/8 p-3"
        >
          <p className="m-0 text-sm">
            Revoke <strong>{r.name}</strong>? It is disconnected at once, and runs on it stop
            waiting for it. To use it again, connect it again from the machine itself.
          </p>
          <div className="flex gap-2">
            <Button variant="danger" size="sm" busy={revoke.isPending} onClick={doRevoke}>
              Revoke machine
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={revoke.isPending}
              onClick={() => setConfirm(false)}
            >
              Keep it
            </Button>
          </div>
        </div>
      )}
      {details && (
        <dl
          aria-label={`Details of ${r.name}`}
          className="m-0 mt-3 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 border-t border-line pt-3 text-sm"
        >
          {[...runnerDetailRows(r), ...(admin ? updateDetailRows(r) : [])].map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-ink3">{label}</dt>
              <dd className="m-0 break-all text-ink2">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </Card>
  );
}

// ---- Connect a machine ---------------------------------------------------------------

/** The end user's path: copy one command, run it, approve in the browser, and see the machine appear. */
export function ConnectRunnerPage() {
  const me = useMe();
  const navigate = useNavigate();
  const runners = useRunners({ poll: true });
  const [os, setOs] = useState<RunnerOs>(() => detectOs());
  const origin = serverOrigin();
  const admin = isAdmin(me.data);

  // The machines there were when the page opened: whatever turns up after that is the one being connected.
  const [baseline, setBaseline] = useState<ReadonlySet<string> | undefined>(undefined);
  const first = runners.data;
  if (first && !baseline) setBaseline(new Set(first.items.map((r) => r.id)));
  const fresh = (runners.data?.items ?? []).filter(
    (r) => baseline && !baseline.has(r.id) && r.status !== 'revoked',
  );
  const online = (runners.data?.items ?? []).filter((r) => runnerState(r) === 'online');

  if (runners.data?.unavailable)
    return (
      <>
        <PageHeader title="Connect a machine" />
        <div className="mx-auto max-w-3xl px-4 pb-10 md:px-7">
          <Unavailable detail={runners.data.unavailable} admin={admin} />
        </div>
      </>
    );

  return (
    <>
      <PageHeader title="Connect a machine" sub="Let your agents work on this computer">
        <Button variant="ghost" onClick={() => void navigate({ to: '/runners' })}>
          All machines
        </Button>
      </PageHeader>
      <div className="mx-auto flex max-w-3xl flex-col gap-5 px-4 pb-10 md:px-7">
        <Card className="flex flex-col gap-3 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="m-0 text-base font-medium">1. Run this in a terminal on the machine</h2>
            <Segmented
              label="Operating system"
              value={os}
              onChange={setOs}
              options={[
                { value: 'unix', label: 'macOS / Linux' },
                { value: 'windows', label: 'Windows' },
              ]}
            />
          </div>
          <CopyCommand
            label={
              os === 'windows'
                ? 'Install command for Windows'
                : 'Install command for macOS and Linux'
            }
            command={installCommand(os, origin)}
          />
          <p className="m-0 text-sm text-ink2">
            It opens your browser to approve this machine. Nothing runs on it until you do.
          </p>
        </Card>

        <Card className="flex flex-col gap-3 p-5" aria-live="polite">
          <h2 className="m-0 text-base font-medium">2. Your machine appears here</h2>
          {runners.isError && (
            <LoadError error={runners.error} retry={() => void runners.refetch()} />
          )}
          {fresh.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {fresh.map((r) => (
                <li
                  key={r.id}
                  className="flex items-center gap-2.5 rounded-lg border border-ok/30 bg-ok/8 p-3"
                >
                  <CheckCircle2 className="size-5 shrink-0 text-ok" aria-hidden />
                  <span>
                    <strong>{r.name}</strong> is connected{r.os ? ` (${r.os})` : ''}. Your agents
                    can use it now.
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="m-0 flex items-center gap-2 text-sm text-ink2">
              <span className="size-2 animate-pulse rounded-full bg-info" aria-hidden />
              Waiting for a machine to connect…
            </p>
          )}
          {online.length > 0 && fresh.length === 0 && (
            <p className="m-0 text-sm text-ink3">
              Already online: {online.map((r) => r.name).join(', ')}
            </p>
          )}
        </Card>

        {admin && <AdvancedConnect origin={origin} os={os} />}
      </div>
    </>
  );
}

/** For administrators: attaching without a browser, unattended machines, and who may approve a machine. */
function AdvancedConnect({ origin, os }: { origin: string; os: RunnerOs }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Advanced" className="flex flex-col gap-3">
      <div>
        <Button aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? 'Hide advanced' : 'Advanced'}
        </Button>
      </div>
      {open && (
        <>
          <Card className="flex flex-col gap-2 p-5">
            <h3 className="m-0 text-sm font-medium">A machine with no browser</h3>
            <p className="m-0 text-sm text-ink2">
              Run the same command on it. With no browser to open, it shows a short code instead.
              Enter that code, from any device where you are signed in, at:
            </p>
            <CopyCommand label="Device code address" command={deviceCodeUrl(origin)} />
          </Card>
          <EnrolmentCard origin={origin} os={os} />
          <SettingsCard />
        </>
      )}
    </section>
  );
}

function SettingsCard() {
  const settings = useRunnerSettings(true);
  const update = useUpdateRunnerSettings();
  const toast = useToast();
  if (settings.isPending) return <Skeleton className="h-24" />;
  if (settings.isError)
    return <LoadError error={settings.error} retry={() => void settings.refetch()} />;
  const s = settings.data!;
  const fail = (e: Error) => toast.error('Could not save the setting', e.message);
  return (
    <Card className="flex flex-col gap-3 p-5">
      <h3 className="m-0 text-sm font-medium">Who can connect machines</h3>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        <span>Lowest role that may approve a machine</span>
        <select
          aria-label="Lowest role that may approve a machine"
          value={s.attachRole}
          disabled={update.isPending}
          onChange={(e) =>
            update.mutate({ attachRole: e.target.value as OrgRole }, { onError: fail })
          }
          className="h-9 rounded-lg border border-line2 bg-raised px-2.5 text-sm"
        >
          {ORG_ROLES.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={s.enrolmentEnabled}
          disabled={update.isPending}
          onChange={(e) => update.mutate({ enrolmentEnabled: e.target.checked }, { onError: fail })}
          className="mt-1 accent-[var(--ink)]"
        />
        <span>
          Allow enrolment tokens
          <span className="block text-xs text-ink3">
            One-time tokens for machines nobody sits at (build machines, fleets). Off by default.
          </span>
        </span>
      </label>
    </Card>
  );
}

function EnrolmentCard({ origin, os }: { origin: string; os: RunnerOs }) {
  const settings = useRunnerSettings(true);
  const enabled = settings.data?.enrolmentEnabled === true;
  const tokens = useEnrolmentTokens(enabled);
  const create = useCreateEnrolmentToken();
  const toast = useToast();
  const [label, setLabel] = useState('');
  // The value is shown once: it is dropped as soon as the person leaves this card.
  const [made, setMade] = useState<
    { token: string; label?: string; expiresAt: string } | undefined
  >();

  if (!enabled)
    return (
      <Card className="p-5 text-sm text-ink2">
        <h3 className="m-0 mb-1 text-sm font-medium text-ink">Unattended machines</h3>
        Enrolment tokens are off for your organisation. Turn them on below to make one.
      </Card>
    );

  function make() {
    create.mutate(label.trim() || undefined, {
      onSuccess: (t) => {
        setMade({ token: t.token, ...(t.label ? { label: t.label } : {}), expiresAt: t.expiresAt });
        setLabel('');
      },
      onError: (e) =>
        toast.error(
          'Could not make a token',
          e instanceof ApiError ? e.message : 'Try again in a moment.',
        ),
    });
  }

  return (
    <Card className="flex flex-col gap-3 p-5">
      <h3 className="m-0 text-sm font-medium">Unattended machines</h3>
      <p className="m-0 text-sm text-ink2">
        A one-time token lets a machine attach without anyone approving it in a browser. It works
        once and expires in about an hour.
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-sm">
          Note (optional)
          <input
            value={label}
            maxLength={64}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="build farm, row 3"
            className="h-9 rounded-lg border border-line2 bg-raised px-2.5 text-sm"
          />
        </label>
        <Button busy={create.isPending} onClick={make}>
          Make a token
        </Button>
      </div>
      {made && (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-lg border border-warn/30 bg-warn/8 p-3"
        >
          <p className="m-0 text-sm">
            Copy this now. It is shown only once{made.label ? ` (${made.label})` : ''}.
          </p>
          <CopyCommand label="Enrolment command" command={installCommand(os, origin, made.token)} />
        </div>
      )}
      {tokens.data && tokens.data.items.length > 0 && (
        <table className="w-full text-left text-sm">
          <thead className="text-xs text-ink3">
            <tr>
              <th className="py-1 font-normal">Note</th>
              <th className="py-1 font-normal">Made</th>
              <th className="py-1 font-normal">State</th>
            </tr>
          </thead>
          <tbody>
            {tokens.data.items.map((t) => (
              <tr key={t.id} className="border-t border-line">
                <td className="py-1.5">{t.label ?? <span className="text-ink3">No note</span>}</td>
                <td className="py-1.5 text-ink2">
                  {relativeTime(t.createdAt)} by {t.createdByName ?? t.createdBy}
                </td>
                <td className="py-1.5">
                  {t.state === 'used' ? 'Used' : t.state === 'expired' ? 'Expired' : 'Waiting'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
