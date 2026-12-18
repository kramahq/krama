import type { Tool, ToolStatus } from '@kramahq/contract';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Plus, Search, Wrench } from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useMe } from '@/api/queries';
import { useTools } from '@/api/tools';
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
import { isAdmin } from '@/lib/roles';
import { ORIGIN, RISK, STATUS } from '@/lib/tool-words';

const FILTERS: readonly { value: ToolStatus | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  { value: 'allowed', label: 'Allowed' },
  { value: 'candidate', label: 'Not allowed yet' },
  { value: 'blocked', label: 'Blocked' },
];

const isStatus = (v: unknown): v is ToolStatus =>
  v === 'allowed' || v === 'candidate' || v === 'blocked';

/** The address's search, read loosely: this page owns `q` and `status`. */
function useToolSearch(): { q: string; status: ToolStatus | undefined } {
  const s = useSearch({ strict: false }) as { q?: unknown; status?: unknown };
  return {
    q: typeof s.q === 'string' ? s.q : '',
    status: isStatus(s.status) ? s.status : undefined,
  };
}

/** The words a row of the catalogue carries: what it can do, whether it is allowed, where it comes from. */
export function ToolBadges({ tool }: { tool: Tool }) {
  const risk = RISK[tool.risk];
  const status = STATUS[tool.status];
  return (
    <div className="flex flex-wrap gap-1.5">
      <Badge tone={risk.tone}>{risk.label}</Badge>
      <Badge tone={status.tone}>{status.label}</Badge>
      <Badge>{ORIGIN[tool.origin]}</Badge>
      {tool.update && <Badge tone="warn">Update to review</Badge>}
    </div>
  );
}

/**
 * Library, Tools. What the agents here may be given, found by what a person needs ("web search"), in plain words.
 * An administrator adds a tool from here; everyone else reads.
 */
export function ToolsPage() {
  const { q, status } = useToolSearch();
  const navigate = useNavigate();
  const me = useMe();
  const admin = isAdmin(me.data?.roles);
  const tools = useTools({ ...(q.trim() ? { q: q.trim() } : {}), ...(status ? { status } : {}) });
  const [text, setText] = useState(q);
  const typed = useRef(false);

  // The search lives in the address, a moment after the last key, so a link keeps it and typing does not stutter.
  useEffect(() => {
    if (!typed.current) return;
    const t = setTimeout(() => {
      void navigate({
        to: '/tools',
        search: { ...(text.trim() ? { q: text } : {}), ...(status ? { status } : {}) },
        replace: true,
      });
    }, 300);
    return () => clearTimeout(t);
  }, [text, status, navigate]);

  const setStatus = (s: ToolStatus | undefined) =>
    void navigate({
      to: '/tools',
      search: { ...(text.trim() ? { q: text } : {}), ...(s ? { status: s } : {}) },
      replace: true,
    });

  const addButton = (variant: 'primary' | 'secondary') => (
    <Link to="/tools/new" className={buttonStyle({ variant })}>
      <Plus className="size-4" aria-hidden />
      Add a tool
    </Link>
  );
  const addLink = addButton('primary');
  // The header holds the screen's one amber action; an empty state repeats it quietly.
  const addAgain = addButton('secondary');
  const items = tools.data?.items ?? [];

  return (
    <Page>
      <PageHeader title="Tools" sub="What the agents here may be given">
        {admin && addLink}
      </PageHeader>
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <label className="relative w-full lg:order-2 lg:w-80">
            <span className="sr-only">Search by what you need</span>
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
              placeholder="Search, for example web search"
              autoCapitalize="none"
              autoCorrect="off"
              className="w-full pl-9"
            />
          </label>
          <div
            role="group"
            aria-label="Show tools"
            className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none] md:mx-0 md:px-0 lg:order-1"
          >
            {FILTERS.map((f) => (
              <Chip key={f.label} active={status === f.value} onClick={() => setStatus(f.value)}>
                {f.label}
              </Chip>
            ))}
          </div>
        </div>

        {tools.isPending ? (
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
        ) : tools.isError ? (
          <Notice
            tone="bad"
            title="The tools did not load"
            action={
              <Button size="sm" onClick={() => void tools.refetch()}>
                Try again
              </Button>
            }
          >
            {tools.error instanceof Error ? tools.error.message : 'Try again in a moment.'}
          </Notice>
        ) : items.length === 0 ? (
          <Card>
            {q.trim() ? (
              <EmptyState
                icon={<Search aria-hidden />}
                title={`No tool fits "${q.trim()}"`}
                {...(admin ? { action: addAgain } : {})}
              >
                Nothing here does that yet. An administrator can add a tool.
              </EmptyState>
            ) : status ? (
              <EmptyState
                icon={<Wrench aria-hidden />}
                title={`No tool is ${STATUS[status].label.toLowerCase()}`}
                action={<Button onClick={() => setStatus(undefined)}>Show all tools</Button>}
              />
            ) : (
              <EmptyState
                icon={<Wrench aria-hidden />}
                title="No tools yet"
                {...(admin ? { action: addAgain } : {})}
              >
                {admin
                  ? 'Add a tool so the agents here can be given it.'
                  : 'An administrator can add a tool.'}
              </EmptyState>
            )}
          </Card>
        ) : (
          <Card className="overflow-hidden">
            <ul className="stagger m-0 flex list-none flex-col divide-y divide-line p-0">
              {items.map((t, i) => (
                <li key={t.id} style={{ '--i': i } as CSSProperties}>
                  <Link
                    to="/tools/$id"
                    params={{ id: t.id }}
                    className="flex min-h-14 flex-col gap-1.5 p-4 text-ink no-underline transition-colors duration-150 hover:bg-hover"
                  >
                    <span className="text-sm font-medium break-words">{t.name}</span>
                    <span className="text-[13px] break-words text-ink2">{t.purpose}</span>
                    <ToolBadges tool={t} />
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
