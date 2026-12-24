import { Link, useSearch } from '@tanstack/react-router';
import type { AgentCheck, AgentHealth, MachineHealth } from '@kramahq/contract';
import {
  CheckCircle2,
  CircleAlert,
  CircleDashed,
  CircleHelp,
  Laptop,
  RefreshCw,
  Server,
} from 'lucide-react';
import type { CSSProperties } from 'react';
import { useCheckMachine, useSystemHealth } from '@/api/queries';
import { CopyCommand } from '@/components/copy-command';
import {
  Badge,
  Button,
  Card,
  Disclosure,
  EmptyState,
  Page,
  PageHeader,
  Skeleton,
  LinkButton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { relativeTime } from '@/lib/format';
import { CHECK_WORD, checkedAt, healthBadge, machineSummary } from '@/lib/system-health';
import { LoadError } from './errors';

/** Which agents each machine can run, what was looked at, and what a person does about what is missing. */
export function SystemHealthPage() {
  const health = useSystemHealth();
  const { agent: focus } = useSearch({ from: '/health' });
  const machines = health.data?.machines ?? [];
  return (
    <Page>
      <PageHeader
        title="System health"
        sub="The agents each machine can run, and what to do about the ones that are not ready"
      />
      <div className="flex flex-col gap-6">
        {health.isPending && (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-80 rounded-card" />
          </div>
        )}
        {health.isError && <LoadError error={health.error} retry={() => void health.refetch()} />}
        {health.data && machines.length === 0 && (
          <Card>
            <EmptyState
              icon={<Laptop aria-hidden />}
              title="No machines to look at"
              action={
                <LinkButton variant="primary">
                  <Link to="/runners/connect">Connect a machine</Link>
                </LinkButton>
              }
            >
              Agents here run in hosted sandboxes, which bring their own tools. Connect a machine of
              yours to see what it can run.
            </EmptyState>
          </Card>
        )}
        {machines.length > 0 && (
          <div className="stagger flex flex-col gap-6">
            {machines.map((m, i) => (
              <div key={m.id} style={{ '--i': i } as CSSProperties}>
                <MachineCard machine={m} focus={focus} />
              </div>
            ))}
          </div>
        )}
      </div>
    </Page>
  );
}

function MachineCard({ machine: m, focus }: { machine: MachineHealth; focus: string | undefined }) {
  const check = useCheckMachine();
  const toast = useToast();
  const Icon = m.kind === 'server' ? Server : Laptop;
  const looked = checkedAt(m);
  const about = [
    m.kind === 'server'
      ? 'The computer Krama runs on'
      : m.mine
        ? 'Connected by you'
        : m.ownerName && `Connected by ${m.ownerName}`,
    m.os,
    m.online && looked && `checked ${relativeTime(looked)}`,
  ].filter(Boolean);
  return (
    <Card>
      <section aria-label={m.name}>
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 p-4">
          <div className="flex min-w-0 items-start gap-3">
            <span className="tile">
              <Icon className="size-[18px]" aria-hidden />
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="m-0 min-w-0 text-[17px] font-semibold tracking-[-0.01em] break-words">
                  {m.name}
                </h2>
                {!m.online && <Badge>Offline</Badge>}
              </div>
              <div className="text-[13px] text-ink2">{about.join(', ')}</div>
              {m.online && <div className="mt-1 text-sm">{machineSummary(m)}</div>}
            </div>
          </div>
          {m.canCheck && (
            <Button
              size="sm"
              busy={check.isPending}
              aria-label={`Check ${m.name} again`}
              onClick={() =>
                check.mutate(
                  { machineId: m.id },
                  { onError: (e) => toast.error('Could not check the machine', e.message) },
                )
              }
            >
              {!check.isPending && <RefreshCw className="size-3.5" aria-hidden />}
              Check again
            </Button>
          )}
        </div>
        {m.online ? (
          <ul className="m-0 flex list-none flex-col p-0">
            {m.agents.map((a) => (
              <AgentRow key={a.backend} machine={m} agent={a} focused={a.backend === focus} />
            ))}
          </ul>
        ) : (
          <p className="m-0 border-t border-line px-4 py-3 text-[13px] text-ink2">
            {m.lastSeenAt ? `Last seen ${relativeTime(m.lastSeenAt)}. ` : ''}Start Krama on it to
            see which agents it can run.
          </p>
        )}
      </section>
    </Card>
  );
}

function AgentRow({
  machine: m,
  agent: a,
  focused,
}: {
  machine: MachineHealth;
  agent: AgentHealth;
  focused: boolean;
}) {
  const install = useCheckMachine();
  const toast = useToast();
  const busy = install.isPending || a.installing;
  const badge = healthBadge({ ...a, installing: !!busy });
  const wrapper = a.checks?.find((c) => c.id === 'wrapper');
  const missing = wrapper ? wrapper.state !== 'ok' : a.state === 'first_use';
  const attention = a.state === 'needs_sign_in' || a.state === 'problem';
  return (
    <li className="flex flex-col gap-1 border-t border-line px-4 py-3" id={`${m.id}-${a.backend}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-60 flex-col">
          <span className="text-sm font-medium">{a.label}</span>
          <span className="text-[13px] break-words text-ink2">
            {busy ? 'Being installed. This takes a minute or so, once' : a.summary}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {m.canInstall && missing && !busy && (
            <Button
              size="sm"
              aria-label={`Install ${a.label} now`}
              onClick={() =>
                install.mutate(
                  { machineId: m.id, backend: a.backend, install: true },
                  { onError: (e) => toast.error(`Could not install ${a.label}`, e.message) },
                )
              }
            >
              Install now
            </Button>
          )}
          <Badge tone={badge.tone} {...(badge.live ? { dot: true } : {})}>
            {badge.label}
          </Badge>
        </div>
      </div>
      {!!a.checks?.length && (
        <Disclosure
          quiet
          title={attention ? 'What to do' : 'What was checked'}
          defaultOpen={focused && attention}
        >
          <ul className="m-0 flex list-none flex-col gap-3 pt-1 pb-1 pl-0">
            {[...a.checks]
              .sort((x, y) => Number(y.state === 'problem') - Number(x.state === 'problem'))
              .map((c) => (
                <CheckLine key={c.id} check={c} agent={a} />
              ))}
          </ul>
        </Disclosure>
      )}
    </li>
  );
}

const CHECK_ICON = {
  ok: { icon: CheckCircle2, tone: 'text-ok' },
  problem: { icon: CircleAlert, tone: 'text-accent' },
  pending: { icon: CircleDashed, tone: 'text-ink3' },
  unknown: { icon: CircleHelp, tone: 'text-ink3' },
} as const;

function CheckLine({ check: c, agent }: { check: AgentCheck; agent: AgentHealth }) {
  const { icon: Icon, tone } = CHECK_ICON[c.state];
  // What to do matters where something is wrong, and where Krama could not tell.
  const advise = c.state === 'problem' || c.state === 'unknown';
  return (
    <li className="flex items-start gap-2.5 text-[13px]">
      <Icon className={cn('mt-0.5 size-4 shrink-0', tone)} aria-hidden />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="break-words">
          <span className="font-medium">{c.label}</span>
          <span className="sr-only">, {CHECK_WORD[c.state]}</span>
          {c.detail && <span className="text-ink2">: {c.detail}</span>}
        </div>
        {advise && c.fix && <div className="text-ink2">{c.fix}</div>}
        {advise && c.command && (
          <CopyCommand command={c.command} label={`Command for ${agent.label}: ${c.label}`} />
        )}
      </div>
    </li>
  );
}
