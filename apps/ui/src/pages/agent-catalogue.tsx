import type { CatalogueAgent, ToolStatus } from '@kramahq/contract';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Bot, Search } from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useCatalogueAgents } from '@/api/agent-catalogue';
import {
  Badge,
  Button,
  Card,
  Chip,
  EmptyState,
  Notice,
  Page,
  PageHeader,
  Skeleton,
  buttonStyle,
} from '@/components/ui/primitives';
import { AGENT_KIND, AGENT_ORIGIN, AGENT_RISK, COST } from '@/lib/agent-words';
import { STATUS } from '@/lib/tool-words';

const FILTERS: readonly { value: ToolStatus | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  { value: 'allowed', label: 'Allowed' },
  { value: 'candidate', label: 'Not allowed yet' },
  { value: 'blocked', label: 'Blocked' },
];

type Kind = CatalogueAgent['kind'];

const KINDS: readonly { value: Kind | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  { value: 'independent', label: AGENT_KIND.independent },
  { value: 'part_of_pack', label: AGENT_KIND.part_of_pack },
];

const isKind = (v: unknown): v is Kind => v === 'independent' || v === 'part_of_pack';

const isStatus = (v: unknown): v is ToolStatus =>
  v === 'allowed' || v === 'candidate' || v === 'blocked';

/** The address's search, read loosely: this page owns `q`, `status` and `kind`. */
function useCatalogueSearch(): {
  q: string;
  status: ToolStatus | undefined;
  kind: Kind | undefined;
} {
  const s = useSearch({ strict: false }) as { q?: unknown; status?: unknown; kind?: unknown };
  return {
    q: typeof s.q === 'string' ? s.q : '',
    status: isStatus(s.status) ? s.status : undefined,
    kind: isKind(s.kind) ? s.kind : undefined,
  };
}

/** The words a row carries: what it can change, whether it is allowed, where it comes from, what it costs. */
export function CatalogueAgentBadges({ agent }: { agent: CatalogueAgent }) {
  const risk = AGENT_RISK[agent.risk];
  const status = STATUS[agent.status];
  const part = agent.kind === 'part_of_pack';
  const pack = agent.partOf?.pack;
  return (
    <div className="flex flex-wrap gap-1.5">
      {part && (
        <Badge className="max-w-full" tone="neutral">
          <span className="max-w-[14rem] truncate" title={pack}>
            Part of {pack ?? 'a pack'}
          </span>
        </Badge>
      )}
      <Badge tone={risk.tone}>{risk.label}</Badge>
      {!part && <Badge tone={status.tone}>{status.label}</Badge>}
      {!part && <Badge>{AGENT_ORIGIN[agent.origin]}</Badge>}
      {agent.cost.level !== 'unknown' && <Badge>{COST[agent.cost.level]}</Badge>}
      {agent.update && <Badge tone="warn">Update to review</Badge>}
    </div>
  );
}

/**
 * Library, Find an agent. The agents a team here may be given, found by what they do ("review a contract"), in plain
 * words. An administrator allows them from an agent's page; installing from git stays on the Agents page.
 */
export function AgentCataloguePage() {
  const { q, status, kind } = useCatalogueSearch();
  const navigate = useNavigate();
  const agents = useCatalogueAgents({
    ...(q.trim() ? { q: q.trim() } : {}),
    ...(status ? { status } : {}),
    ...(kind ? { kind } : {}),
  });
  const [text, setText] = useState(q);
  const typed = useRef(false);

  // The search lives in the address, a moment after the last key, so a link keeps it and typing does not stutter.
  useEffect(() => {
    if (!typed.current) return;
    const t = setTimeout(() => {
      void navigate({
        to: '/agent-catalogue',
        search: {
          ...(text.trim() ? { q: text } : {}),
          ...(status ? { status } : {}),
          ...(kind ? { kind } : {}),
        },
        replace: true,
      });
    }, 300);
    return () => clearTimeout(t);
  }, [text, status, kind, navigate]);

  const setFilters = (next: { status?: ToolStatus | undefined; kind?: Kind | undefined }) => {
    const s = 'status' in next ? next.status : status;
    const k = 'kind' in next ? next.kind : kind;
    void navigate({
      to: '/agent-catalogue',
      search: {
        ...(text.trim() ? { q: text } : {}),
        ...(s ? { status: s } : {}),
        ...(k ? { kind: k } : {}),
      },
      replace: true,
    });
  };
  const setStatus = (s: ToolStatus | undefined) => setFilters({ status: s });
  const setKind = (k: Kind | undefined) => setFilters({ kind: k });

  const items = agents.data?.items ?? [];

  return (
    <Page>
      <PageHeader title="Find an agent" sub="By what it does">
        <Link to="/agents" className={buttonStyle({ variant: 'ghost' })}>
          Installed agents
        </Link>
      </PageHeader>
      <div className="flex flex-col gap-4">
        <p className="m-0 text-sm text-ink2">
          Independent agents can be used by any pack. An agent that is part of a pack belongs to
          that pack only.
        </p>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <label className="relative w-full lg:order-2 lg:w-96">
            <span className="sr-only">Describe the work</span>
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink3"
              aria-hidden
            />
            <input
              type="search"
              value={text}
              onChange={(e) => {
                typed.current = true;
                setText(e.target.value);
              }}
              placeholder="For example: review a contract"
              autoCapitalize="none"
              autoCorrect="off"
              className="w-full pl-9"
            />
          </label>
          <div
            role="group"
            aria-label="Show agents"
            className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none] md:mx-0 md:px-0 lg:order-1"
          >
            {FILTERS.map((f) => (
              <Chip key={f.label} active={status === f.value} onClick={() => setStatus(f.value)}>
                {f.label}
              </Chip>
            ))}
          </div>
        </div>
        <div
          role="group"
          aria-label="Kind of agent"
          className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none] md:mx-0 md:px-0"
        >
          {KINDS.map((f) => (
            <Chip key={f.label} active={kind === f.value} onClick={() => setKind(f.value)}>
              {f.label}
            </Chip>
          ))}
        </div>

        {agents.isPending ? (
          <Card className="divide-y divide-line overflow-hidden" aria-busy>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex flex-col gap-2 p-4">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-3.5 w-full max-w-md" />
                <div className="flex gap-1.5">
                  <Skeleton className="h-5 w-20" />
                  <Skeleton className="h-5 w-16" />
                </div>
              </div>
            ))}
          </Card>
        ) : agents.isError ? (
          <Notice
            tone="bad"
            title="The agents did not load"
            action={
              <Button size="sm" onClick={() => void agents.refetch()}>
                Try again
              </Button>
            }
          >
            {agents.error instanceof Error ? agents.error.message : 'Try again in a moment.'}
          </Notice>
        ) : items.length === 0 ? (
          <Card>
            {q.trim() ? (
              <EmptyState icon={<Search aria-hidden />} title={`No agent fits "${q.trim()}"`}>
                Nothing here does that yet. Try other words, or make a new agent for it in the
                Studio.
              </EmptyState>
            ) : status || kind ? (
              <EmptyState
                icon={<Bot aria-hidden />}
                title={
                  status
                    ? `No agent is ${STATUS[status].label.toLowerCase()}`
                    : 'No agent of that kind'
                }
                action={
                  <Button onClick={() => setFilters({ status: undefined, kind: undefined })}>
                    Show all agents
                  </Button>
                }
              />
            ) : (
              <EmptyState icon={<Bot aria-hidden />} title="No agents yet">
                {agents.data?.note ?? 'An administrator can install agents under Installed agents.'}
              </EmptyState>
            )}
          </Card>
        ) : (
          <Card className="overflow-hidden">
            <ul className="stagger m-0 flex list-none flex-col divide-y divide-line p-0">
              {items.map((a, i) => (
                <li key={a.id} style={{ '--i': i } as CSSProperties}>
                  <Link
                    to="/agent-catalogue/$id"
                    params={{ id: a.id }}
                    className="flex min-h-14 flex-col gap-1.5 p-4 text-ink no-underline transition-colors duration-150 hover:bg-hover"
                  >
                    <span className="text-sm font-medium break-words">{a.name}</span>
                    <span className="text-[13px] break-words text-ink2">{a.purpose}</span>
                    <CatalogueAgentBadges agent={a} />
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>
    </Page>
  );
}
