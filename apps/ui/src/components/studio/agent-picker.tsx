import { Input } from '@/components/ui/base/input';
import type { CatalogueAgent } from '@kramahq/contract';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useCatalogueAgents } from '@/api/agent-catalogue';
import { useMe } from '@/api/queries';
import { ChoiceList } from '@/components/ui/choice-list';
import { Badge, Button, Notice, Skeleton } from '@/components/ui/primitives';
import { AGENT_ORIGIN, AGENT_RISK } from '@/lib/agent-words';
import { isAdmin } from '@/lib/roles';

const useDebounced = <T,>(value: T, ms: number): T => {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
};

/**
 * The agents allowed here, found by what they do, as one choice. Lives inside "Add an agent"; the dialog sends the
 * change. Only allowed agents are offered: the others wait for an administrator under Find an agent.
 */
export function AgentPicker({
  chosen,
  onChoose,
  error,
}: {
  chosen: CatalogueAgent | undefined;
  onChoose: (agent: CatalogueAgent) => void;
  /** What the server or the form said about the choice. */
  error?: string | undefined;
}) {
  const admin = isAdmin(useMe().data?.roles);
  const [text, setText] = useState('');
  const q = useDebounced(text.trim(), 250);
  const agents = useCatalogueAgents({
    ...(q ? { q } : {}),
    status: 'allowed',
    kind: 'independent',
  });
  // An agent that is part of a pack is never offered, whatever the API returned.
  const items = (agents.data?.items ?? []).filter((a) => a.kind === 'independent');

  return (
    <div className="flex flex-col gap-3">
      <label className="relative">
        <span className="sr-only">Describe the work</span>
        <Input
          type="search"
          value={text}
          placeholder="Describe the work"
          autoCapitalize="none"
          autoCorrect="off"
          onChange={(e) => setText(e.target.value)}
        />
      </label>

      {agents.isPending ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          <Skeleton className="h-14 rounded-control" />
          <Skeleton className="h-14 rounded-control" />
          <Skeleton className="h-14 rounded-control" />
        </div>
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
      ) : items.length > 0 ? (
        <ChoiceList
          label="Agents allowed here"
          value={chosen?.id}
          onChange={(v) => {
            const a = items.find((i) => i.id === v);
            if (a) onChoose(a);
          }}
          options={items.map((a) => ({
            value: a.id,
            title: (
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="break-words">{a.name}</span>
                <Badge tone={AGENT_RISK[a.risk].tone}>{AGENT_RISK[a.risk].label}</Badge>
                <span className="text-xs font-normal text-ink3">{AGENT_ORIGIN[a.origin]}</span>
              </span>
            ),
            help: a.purpose,
          }))}
        />
      ) : q ? (
        <p className="m-0 py-4 text-center text-sm break-words text-ink">
          No allowed agent fits &quot;{q}&quot;. Try other words, or add a new agent instead.
        </p>
      ) : (
        <Notice>
          {admin
            ? "You haven't allowed an agent yet. Allow one under "
            : 'No agent is allowed here yet. An administrator allows agents under '}
          <Link to="/agent-catalogue">Find an agent</Link>.
        </Notice>
      )}

      <p className="m-0 text-[13px] text-ink3">
        Agents that are part of another pack are not listed. Make one independent in its own pack to
        use it here.
      </p>

      {error && (
        <p role="alert" className="m-0 text-[13px] text-bad">
          {error}
        </p>
      )}
    </div>
  );
}
