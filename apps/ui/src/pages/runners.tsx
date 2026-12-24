import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/base/input';
import { Checkbox } from '@/components/ui/primitives';
import { Link, useSearch } from '@tanstack/react-router';
import { ORG_ROLES, type OrgRole } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { CheckCircle2, CircleAlert, CircleDashed, Clock, Laptop, Plus, Server } from 'lucide-react';
import { useEffect, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import {
  useCreateEnrolmentToken,
  useEnrolmentTokens,
  useMe,
  useRenameRunner,
  useRevokeEnrolmentToken,
  useRevokeRunner,
  useRunners,
  useRunnerSettings,
  useUpdateRunnerSettings,
} from '@/api/queries';
import { CopyCommand } from '@/components/copy-command';
import { EmptyFigure } from '@/components/figures';
import { ConfirmDialog } from '@/components/ui/overlay';
import {
  BackLink,
  Badge,
  Button,
  Card,
  Disclosure,
  EmptyState,
  Field,
  Notice,
  Page,
  PageHeader,
  Segmented,
  Skeleton,
  LinkButton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { relativeTime } from '@/lib/format';
import { isAdmin } from '@/lib/roles';
import {
  STATE_TONE,
  deviceCodeUrl,
  detectOs,
  installCommand,
  machineNameError,
  runnerAwakeText,
  runnerDetailRows,
  runnerFallbackRows,
  runnerFallbackText,
  runnerLinkRows,
  runnerKindText,
  runnerState,
  runnerStatusText,
  serverOrigin,
  updateDetailRows,
  type RunnerOs,
  type RunnerView,
} from '@/lib/runners';
import { LoadError } from './errors';
import { RegionError, RowToggle, UpdatesSection, UpdateSummary } from './runners-updates';

// ---- Your machines -------------------------------------------------------------------

/** What this page says on a server that has no machines feature (a local `krama serve`, for one). */
function Unavailable({ detail, admin }: { detail: string; admin: boolean }) {
  return (
    <Card>
      <EmptyState icon={<Laptop aria-hidden />} title="Machines are not available on this server">
        Your agents run on the computer this server runs on, so there is nothing to connect.{' '}
        <Link to="/health">System health</Link> shows which agents it can run.
      </EmptyState>
      {admin && (
        <div className="border-t border-line px-4 py-1">
          <Disclosure title="Details for administrators">
            <p className="m-0 pb-3 text-[13px] text-ink2">
              The server says: <span className="measured">{detail}</span>
            </p>
          </Disclosure>
        </div>
      )}
    </Card>
  );
}

/** The machines attached to the organisation: yours, or everyone's for an administrator. */
export function RunnersPage() {
  const me = useMe();
  const runners = useRunners();
  const { runner: focus } = useSearch({ from: '/runners' });
  const admin = isAdmin(me.data?.roles);
  const items = runners.data?.items ?? [];
  const unavailable = runners.data?.unavailable;
  // Revoked machines stay in the list for the record, under the ones that work.
  const working = items.filter((r) => runnerState(r) !== 'revoked');
  const revoked = items.filter((r) => runnerState(r) === 'revoked');
  const row = (r: RunnerView, i: number) => (
    <div key={r.id} style={{ '--i': i } as CSSProperties}>
      <RunnerRow runner={r} meId={me.data?.id} focused={r.id === focus} admin={admin} />
    </div>
  );
  return (
    <Page>
      <PageHeader
        title="Machines"
        sub={
          admin
            ? 'Every machine attached to your organisation'
            : 'The machines your agents can run on'
        }
      >
        {runners.data && !unavailable && items.length > 0 && (
          <LinkButton variant="primary">
            <Link to="/runners/connect">
              <Plus className="size-4" aria-hidden />
              Connect a machine
            </Link>
          </LinkButton>
        )}
      </PageHeader>
      <div className="flex flex-col gap-8">
        {runners.isPending && (
          <div className="flex flex-col gap-3">
            {[0, 1, 2].map((n) => (
              <Skeleton key={n} className="h-24 rounded-card" />
            ))}
          </div>
        )}
        {runners.isError && (
          <LoadError error={runners.error} retry={() => void runners.refetch()} />
        )}
        {unavailable && <Unavailable detail={unavailable} admin={admin} />}
        {runners.data && !unavailable && items.length === 0 && (
          <Card>
            <EmptyState
              art={<EmptyFigure name="machines" />}
              title="No machines yet"
              action={
                <LinkButton variant="primary">
                  <Link to="/runners/connect">Connect a machine</Link>
                </LinkButton>
              }
            >
              Connect your machine and your agents can work on your own files and tools, with your
              approval.
            </EmptyState>
          </Card>
        )}
        {working.length > 0 && (
          <div className="stagger flex flex-col gap-3">{working.map(row)}</div>
        )}
        {revoked.length > 0 && (
          <section aria-label="Revoked machines" className="flex flex-col gap-3 opacity-70">
            <h2 className="label m-0">Revoked</h2>
            {revoked.map(row)}
          </section>
        )}
        {admin && runners.data && !unavailable && <UpdatesSection runners={items} />}
      </div>
    </Page>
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
  const [renaming, setRenaming] = useState(false);
  const revoke = useRevokeRunner();
  const toast = useToast();
  const state = runnerState(r);
  const Icon = r.kind === 'hosted' ? Server : Laptop;
  const awake = runnerAwakeText(r);
  const fallback = runnerFallbackText(r);
  // Its owner and an administrator may rename it; a revoked machine keeps the name it had.
  const canRename = state !== 'revoked' && (admin || r.ownerId === meId);

  // A machine named in the address (from "See it under Machines") is brought into view once.
  useEffect(() => {
    if (focused) document.getElementById(r.id)?.scrollIntoView?.({ block: 'center' });
  }, [focused, r.id]);

  function doRevoke() {
    revoke.mutate(r.id, {
      onSuccess: () => {
        setConfirm(false);
        toast.ok('Machine revoked', `${r.name} is disconnected`);
      },
      onError: (e) => toast.error('Could not revoke the machine', e.message),
    });
  }

  return (
    <Card
      className={cn('flex flex-col gap-3 p-4', focused && 'border-ink')}
      aria-label={`Machine ${r.name}`}
      id={r.id}
    >
      <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
        <span className="grid size-9 place-items-center rounded-control bg-hover text-ink2">
          <Icon className="size-4" aria-hidden />
        </span>
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium break-words">{r.name}</span>
            <Badge tone={STATE_TONE[state]} dot={state === 'online'}>
              {runnerStatusText(r, relativeTime)}
            </Badge>
          </div>
          <div className="flex flex-wrap gap-x-3 text-[13px] text-ink3">
            <span>{runnerKindText(r, meId)}</span>
            {r.os && <span>{r.os}</span>}
          </div>
          {fallback && <p className="m-0 text-[13px] text-ink2">{fallback}</p>}
          {awake.map((t) => (
            <p key={t} className="m-0 text-[13px] text-ink2">
              {t}
            </p>
          ))}
          {state !== 'revoked' && <UpdateSummary runner={r} />}
        </div>
        <div className="col-start-2 -ml-3 flex flex-wrap items-start gap-1 sm:col-start-3 sm:ml-0">
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={details}
            aria-label={`${details ? 'Hide details' : 'Details'}: ${r.name}`}
            onClick={() => setDetails((d) => !d)}
          >
            {details ? 'Hide details' : 'Details'}
          </Button>
          {canRename && !renaming && (
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Rename: ${r.name}`}
              onClick={() => setRenaming(true)}
            >
              Rename
            </Button>
          )}
          {state !== 'revoked' && (
            <Button
              size="sm"
              variant="ghost"
              className="text-ink2 hover:text-bad"
              aria-label={`Revoke: ${r.name}`}
              onClick={() => setConfirm(true)}
            >
              Revoke
            </Button>
          )}
        </div>
      </div>
      {renaming && <RenameForm runner={r} onDone={() => setRenaming(false)} />}
      {details && (
        <dl
          aria-label={`Details of ${r.name}`}
          className="m-0 grid animate-fade gap-x-6 gap-y-3 border-t border-line pt-3 sm:grid-cols-2 lg:grid-cols-3"
        >
          {[
            ...runnerDetailRows(r),
            ...(admin
              ? [...runnerFallbackRows(r), ...runnerLinkRows(r), ...updateDetailRows(r)]
              : []),
          ].map(([label, value]) => (
            <div key={label} className="flex min-w-0 flex-col gap-0.5">
              <dt className="text-[13px] text-ink3">{label}</dt>
              {/* An id, a version or a key is set in the measured face; a sentence or a date is not. */}
              <dd
                className={cn(
                  'm-0 text-[13px] [overflow-wrap:anywhere]',
                  !/\s/.test(value) && 'measured',
                )}
              >
                {value}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <ConfirmDialog
        open={confirm}
        title={`Revoke ${r.name}?`}
        confirmLabel="Revoke machine"
        cancelLabel="Keep it"
        busy={revoke.isPending}
        onConfirm={doRevoke}
        onCancel={() => setConfirm(false)}
      >
        It is disconnected at once, and runs on it stop waiting for it. To use it again, connect it
        again from the machine itself.
      </ConfirmDialog>
    </Card>
  );
}

/** Gives a machine a name people recognise. The name the machine gives itself never replaces it. */
function RenameForm({ runner: r, onDone }: { runner: RunnerView; onDone: () => void }) {
  const [name, setName] = useState(r.name);
  const [error, setError] = useState<string | undefined>();
  const rename = useRenameRunner();
  const toast = useToast();
  const id = `rename-${r.id}`;

  function save(e: FormEvent) {
    e.preventDefault();
    const wrong = machineNameError(name);
    if (wrong) return setError(wrong);
    if (name.trim() === r.name) return onDone();
    rename.mutate(
      { id: r.id, name: name.trim() },
      {
        onSuccess: (done) => {
          toast.ok('Machine renamed', done.name);
          onDone();
        },
        onError: (x) => setError(x.message),
      },
    );
  }

  return (
    <form
      onSubmit={save}
      aria-label={`Rename ${r.name}`}
      className="flex animate-fade flex-col gap-2 border-t border-line pt-3"
    >
      <Field label="Machine name" htmlFor={id} {...(error ? { error } : {})}>
        <Input
          id={id}
          value={name}
          maxLength={64}
          autoFocus
          onChange={(e) => {
            setName(e.target.value);
            setError(undefined);
          }}
          className="w-full sm:w-80"
          {...(error ? { 'aria-invalid': true, 'aria-describedby': `${id}-error` } : {})}
        />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" busy={rename.isPending}>
          Save name
        </Button>
        <Button type="button" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

// ---- Connect a machine ---------------------------------------------------------------

/** After this long with nothing new, the page says what usually went wrong. */
const NOTHING_YET_MS = 2 * 60_000;

function StepHeading({ n, children }: { n: number; children: ReactNode }) {
  return (
    <h2 className="m-0 flex items-center gap-3 text-base font-medium">
      <span className="measured grid size-6 shrink-0 place-items-center rounded-md bg-hover text-xs text-ink2">
        {n}
      </span>
      {children}
    </h2>
  );
}

/** One machine that turned up while the page was open, said by what it can do now. */
function FreshMachine({ runner: r }: { runner: RunnerView }) {
  const state = runnerState(r);
  const [icon, tail, box] =
    state === 'online'
      ? [
          <CheckCircle2 key="i" className="size-5 shrink-0 text-ok" aria-hidden />,
          ' is connected. Your agents can use it now',
          'border-ok/30 bg-ok/8',
        ]
      : state === 'pending'
        ? [
            <Clock key="i" className="size-5 shrink-0 text-ink2" aria-hidden />,
            ' is waiting for approval. Approve it in the browser window that opened on that machine',
            'border-line2 bg-panel',
          ]
        : state === 'fallback'
          ? [
              <CircleAlert key="i" className="size-5 shrink-0 text-ink2" aria-hidden />,
              ` is on, but its connection to Krama is blocked. ${r.fallback?.hint ?? ''}`.trimEnd(),
              'border-line2 bg-panel',
            ]
          : [
              <CircleDashed key="i" className="size-5 shrink-0 text-ink3" aria-hidden />,
              ' was added but is offline now',
              'border-line2 bg-panel',
            ];
  return (
    <li className={cn('flex items-start gap-2.5 rounded-control border p-3 text-sm', box)}>
      {icon}
      <span>
        <strong className="font-medium">{r.name}</strong>
        {tail}
      </span>
    </li>
  );
}

/** The end user's path: copy one command, run it, approve in the browser, and see the machine appear. */
export function ConnectRunnerPage() {
  const me = useMe();
  const runners = useRunners({ poll: true });
  const [os, setOs] = useState<RunnerOs>(() => detectOs());
  const origin = serverOrigin();
  const admin = isAdmin(me.data?.roles);
  const [opened] = useState(() => Date.now());

  // The machines there were when the page opened: whatever turns up after that is the one being connected. Only a
  // list fetched after the page opened counts, so a cached list from an earlier visit cannot become the baseline.
  const [baseline, setBaseline] = useState<ReadonlySet<string> | undefined>(undefined);
  if (!baseline && runners.data && !runners.isPlaceholderData && runners.dataUpdatedAt >= opened)
    setBaseline(new Set(runners.data.items.map((r) => r.id)));
  const all = runners.data?.items ?? [];
  const fresh = baseline ? all.filter((r) => !baseline.has(r.id) && r.status !== 'revoked') : [];
  const freshOnline = fresh.find((r) => runnerState(r) === 'online');
  const online = all.filter((r) => runnerState(r) === 'online');
  // The poll re-renders the page every few seconds, so this needs no timer of its own.
  // eslint-disable-next-line react-hooks/purity -- read on each poll on purpose
  const late = !!baseline && fresh.length === 0 && Date.now() - opened > NOTHING_YET_MS;

  const back = (
    <BackLink>
      <Link to="/runners">Machines</Link>
    </BackLink>
  );

  if (runners.data?.unavailable)
    return (
      <Page width="narrow">
        <PageHeader title="Connect a machine" back={back} />
        <Unavailable detail={runners.data.unavailable} admin={admin} />
      </Page>
    );

  return (
    <Page width="narrow">
      <PageHeader
        title="Connect a machine"
        sub="Let your agents work on this computer"
        back={back}
      />
      <div className="flex flex-col gap-4">
        <Card className="flex flex-col gap-3 p-4">
          <StepHeading n={1}>Run this in a terminal on the machine</StepHeading>
          <Segmented
            label="Operating system"
            value={os}
            onChange={setOs}
            options={[
              { value: 'unix', label: 'macOS / Linux' },
              { value: 'windows', label: 'Windows' },
            ]}
            className="self-start"
          />
          <CopyCommand
            label={
              os === 'windows'
                ? 'Install command for Windows'
                : 'Install command for macOS and Linux'
            }
            command={installCommand(os, origin)}
          />
          <p className="m-0 text-[13px] text-ink2">
            It opens your browser to approve this machine. Nothing runs on it until you do.
          </p>
        </Card>

        <Card className="flex flex-col gap-3 p-4" aria-live="polite">
          <StepHeading n={2}>Your machine appears here</StepHeading>
          {runners.isError && (
            <RegionError
              title="Could not check for machines"
              error={runners.error}
              retry={() => void runners.refetch()}
            />
          )}
          {fresh.length > 0 ? (
            <>
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {fresh.map((r) => (
                  <FreshMachine key={r.id} runner={r} />
                ))}
              </ul>
              {freshOnline && (
                <div className="flex flex-wrap gap-2">
                  <LinkButton variant="primary">
                    <Link to="/runs/new">Start a run</Link>
                  </LinkButton>
                  <LinkButton>
                    <Link to="/runners" search={{ runner: freshOnline.id }}>
                      See it under Machines
                    </Link>
                  </LinkButton>
                </div>
              )}
            </>
          ) : (
            <>
              <p className="m-0 flex items-center gap-2.5 text-sm text-ink2">
                <span className="size-2 shrink-0 animate-pulse rounded-full bg-info" aria-hidden />
                Waiting for a machine to connect…
              </p>
              {online.length > 0 && (
                <p className="m-0 text-[13px] text-ink3">
                  Already online: {online.map((r) => r.name).join(', ')}
                </p>
              )}
              {late && (
                <Notice title="Nothing yet?">
                  Check that the command finished without an error and that you approved the machine
                  in the browser window it opened. This page keeps checking.
                </Notice>
              )}
            </>
          )}
        </Card>

        {admin && <AdvancedConnect origin={origin} os={os} />}
      </div>
    </Page>
  );
}

/** For administrators: attaching without a browser, unattended machines, and who may approve a machine. */
function AdvancedConnect({ origin, os }: { origin: string; os: RunnerOs }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Advanced" className="mt-2 flex flex-col gap-3">
      <RowToggle open={open} onToggle={() => setOpen((o) => !o)}>
        {open ? 'Hide advanced' : 'Advanced'}
      </RowToggle>
      {open && (
        <div className="flex animate-fade flex-col gap-3">
          <Card className="flex flex-col gap-3 p-4">
            <h3 className="m-0 text-base font-medium">A machine with no browser</h3>
            <p className="m-0 text-[13px] text-ink2">
              Run the same command on it. With no browser to open, it shows a short code instead.
              Enter that code, from any device where you are signed in, at this address
            </p>
            <CopyCommand label="Device code address" command={deviceCodeUrl(origin)} />
          </Card>
          <EnrolmentCard origin={origin} os={os} />
          <SettingsCard />
        </div>
      )}
    </section>
  );
}

const roleName = (r: string): string => r.charAt(0).toUpperCase() + r.slice(1);

function SettingsCard() {
  const settings = useRunnerSettings(true);
  const update = useUpdateRunnerSettings();
  const toast = useToast();
  if (settings.isPending) return <Skeleton className="h-32 rounded-card" />;
  if (settings.isError)
    return (
      <RegionError
        title="The machine settings did not load"
        error={settings.error}
        retry={() => void settings.refetch()}
      />
    );
  const s = settings.data;
  const fail = (e: Error) => toast.error('Could not save the setting', e.message);
  const saved = () => toast.ok('Saved');
  return (
    <Card className="flex flex-col gap-4 p-4">
      <h3 className="m-0 text-base font-medium">Who can connect machines</h3>
      <Field label="Lowest role that may approve a machine" htmlFor="attach-role">
        <Select
          id="attach-role"
          value={s.attachRole}
          disabled={update.isPending}
          onChange={(e) =>
            update.mutate(
              { attachRole: e.target.value as OrgRole },
              { onSuccess: saved, onError: fail },
            )
          }
          className="w-full sm:w-72"
        >
          {ORG_ROLES.map((r) => (
            <option key={r} value={r}>
              {roleName(r)}
            </option>
          ))}
        </Select>
      </Field>
      <label className="flex items-start gap-2.5 text-sm">
        <Checkbox
          checked={s.enrolmentEnabled}
          disabled={update.isPending}
          onChange={(e) =>
            update.mutate(
              { enrolmentEnabled: e.target.checked },
              { onSuccess: saved, onError: fail },
            )
          }
        />
        <span className="flex flex-col gap-0.5">
          <span className="font-medium">Allow enrolment tokens</span>
          <span className="text-[13px] text-ink3">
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
  const revoke = useRevokeEnrolmentToken();
  const toast = useToast();
  const [label, setLabel] = useState('');
  const [ending, setEnding] = useState<{ id: string; label?: string } | undefined>();
  // The value is shown once: it is dropped as soon as the person leaves this card.
  const [made, setMade] = useState<
    { token: string; label?: string; expiresAt: string } | undefined
  >();

  if (!enabled)
    return (
      <Card className="flex flex-col gap-1 p-4">
        <h3 className="m-0 text-base font-medium">Unattended machines</h3>
        <p className="m-0 text-[13px] text-ink2">
          Enrolment tokens are off for your organisation. Turn them on below to make one.
        </p>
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

  function doRevoke() {
    if (!ending) return;
    revoke.mutate(ending.id, {
      onSuccess: () => {
        setEnding(undefined);
        toast.ok('Token revoked', 'No machine can attach with it now');
      },
      onError: (e) => toast.error('Could not revoke the token', e.message),
    });
  }

  const items = tokens.data?.items ?? [];
  return (
    <Card className="flex flex-col gap-4 p-4">
      <div className="flex flex-col gap-1">
        <h3 className="m-0 text-base font-medium">Unattended machines</h3>
        <p className="m-0 text-[13px] text-ink2">
          A one-time token lets a machine attach without anyone approving it in a browser. It works
          once and expires in about an hour.
        </p>
      </div>
      <Field label="Note" htmlFor="enrol-note" optional>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="enrol-note"
            value={label}
            maxLength={64}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Build farm, row 3"
            className="w-full sm:w-64"
          />
          <Button busy={create.isPending} onClick={make}>
            Make a token
          </Button>
        </div>
      </Field>
      {made && (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-control border border-line2 bg-panel p-3"
        >
          <p className="m-0 text-sm">
            Copy this now. It is shown only once{made.label ? ` (${made.label})` : ''}.
          </p>
          <CopyCommand label="Enrolment command" command={installCommand(os, origin, made.token)} />
        </div>
      )}
      {tokens.isError && (
        <RegionError
          title="The tokens did not load"
          error={tokens.error}
          retry={() => void tokens.refetch()}
        />
      )}
      {items.length > 0 && (
        <div className="flex flex-col">
          {/* One structure at every width: stacked rows on a phone and a tablet, columns from lg. */}
          <div
            aria-hidden
            className="hidden gap-4 pb-1.5 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_6rem_6rem]"
          >
            <span className="label">Note</span>
            <span className="label">Made</span>
            <span className="label">State</span>
            <span className="sr-only">Actions</span>
          </div>
          <ul className="m-0 flex list-none flex-col divide-y divide-line border-t border-line p-0">
            {items.map((t) => (
              <li
                key={t.id}
                className="flex flex-col gap-0.5 py-2.5 text-sm lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_6rem_6rem] lg:items-center lg:gap-4"
              >
                <span className="truncate">
                  {t.label ?? <span className="text-ink3">No note</span>}
                </span>
                <span className="text-[13px] text-ink2">
                  {relativeTime(t.createdAt)} by {t.createdByName ?? t.createdBy}
                </span>
                <span className="text-[13px] text-ink2">{TOKEN_STATE[t.state]}</span>
                <span className="-ml-3 lg:ml-0">
                  {t.state === 'unused' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-ink2 hover:text-bad"
                      aria-label={`Revoke token: ${t.label ?? 'no note'}`}
                      onClick={() =>
                        setEnding({ id: t.id, ...(t.label ? { label: t.label } : {}) })
                      }
                    >
                      Revoke
                    </Button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ConfirmDialog
        open={!!ending}
        title={ending?.label ? `Revoke the token “${ending.label}”?` : 'Revoke this token?'}
        confirmLabel="Revoke token"
        cancelLabel="Keep it"
        busy={revoke.isPending}
        onConfirm={doRevoke}
        onCancel={() => setEnding(undefined)}
      >
        No machine can attach with it after this. A machine it already attached is not affected.
      </ConfirmDialog>
    </Card>
  );
}

const TOKEN_STATE = {
  unused: 'Waiting',
  used: 'Used',
  expired: 'Expired',
  revoked: 'Revoked',
} as const;
