import { Link } from '@tanstack/react-router';
import type { StudioIssue, StudioOutline, StudioOutlineAgent } from '@kramahq/contract';
import { ChevronRight, CornerDownRight, Pencil, Plus } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge, Button, IconButton, Notice, RoleChip, Skeleton } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { pluralise } from '@/lib/format';
import { roleOf } from '@/lib/studio';

/*
 * The team as a tree that reads top to bottom: the lead, then under a guide line the agents it calls, each with when it
 * is called, and their own callees the same way to any depth. An agent called by several appears in full under its first
 * caller, and as a one-line reference under the others. Shared by the workspace (edit) and the read-only page.
 */

interface Node {
  id: string;
  agent: StudioOutlineAgent | undefined;
  /** How it is reached: who calls it, and when. Absent for the lead. */
  via?: { caller: string; hint: string | undefined };
  /** Shown in full elsewhere: this is a reference to it. */
  ref: boolean;
  children: Node[];
  depth: number;
}

/** The tree from the lead, and the agents it never reaches. */
export function teamTree(outline: StudioOutline): { root: Node | undefined; unreached: string[] } {
  const byId = new Map(outline.agents.map((a) => [a.id, a]));
  const seen = new Set<string>();
  const lead = outline.lead ?? outline.agents.find((a) => a.lead)?.id;
  const visit = (id: string, via: Node['via'], depth: number): Node => {
    const agent = byId.get(id);
    if (seen.has(id) || !agent)
      return { id, agent, ref: !!agent, children: [], depth, ...(via ? { via } : {}) };
    seen.add(id);
    return {
      id,
      agent,
      ref: false,
      depth,
      ...(via ? { via } : {}),
      children: agent.calls.map((c) => visit(c.agent, { caller: id, hint: c.hint }, depth + 1)),
    };
  };
  const root = lead && byId.has(lead) ? visit(lead, undefined, 0) : undefined;
  return { root, unreached: outline.agents.filter((a) => !seen.has(a.id)).map((a) => a.id) };
}

export const agentCardId = (id: string) => `studio-agent-${id}`;

/** Takes a person to the full card of an agent and marks it for a moment (it rises once; nothing loops). */
function showCard(id: string) {
  const el = document.getElementById(agentCardId(id));
  if (!el) return;
  el.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  el.classList.remove('animate-rise');
  void el.offsetWidth;
  el.classList.add('animate-rise');
  // The edge in ink for a moment: a token, set on the element so it wins over the card's own edge.
  el.style.borderColor = 'var(--ink)';
  setTimeout(() => el.style.removeProperty('border-color'), 1600);
  el.focus({ preventScroll: true });
}

export interface TeamTreeProps {
  outline: StudioOutline;
  /** Problems of the draft; an agent an error is about says "Needs fixing" (warnings do not flag it). */
  issues?: readonly StudioIssue[];
  /** `edit`: cards are links to the agent page, with pencils and add buttons. `read`: cards open details. */
  mode: 'read' | 'edit';
  /** Edit mode: the pack's name, for the links to its agents. */
  name?: string;
  /** Read mode: a card was tapped. */
  onOpenAgent?: (id: string) => void;
  /** Edit mode: change when `caller` calls `agent` (the connection dialog). */
  onEditHint?: (caller: string, agent: string) => void;
  /** Edit mode: add an agent `caller` can call (the add agent dialog). */
  onAddAgent?: (caller: string) => void;
  /** Edit mode: choose who calls an agent nobody calls (the connection dialog in "add" mode). */
  onChooseCaller?: (agent: string) => void;
}

export function TeamTree(props: TeamTreeProps) {
  const { outline, mode } = props;
  const { root, unreached } = teamTree(outline);
  return (
    <div className="flex min-w-0 flex-col gap-8">
      {root ? (
        <ol className="m-0 flex list-none flex-col gap-3 p-0">
          <Branch node={root} tree={props} />
        </ol>
      ) : (
        outline.agents.length === 0 && (
          <p className="m-0 text-sm text-ink3">This pack has no agents yet.</p>
        )
      )}
      {unreached.length > 0 && (
        <section className="flex flex-col gap-3" aria-labelledby="studio-unreached">
          <h3 id="studio-unreached" className="m-0 text-base font-medium">
            Not called by anyone
          </h3>
          <Notice tone="warn">
            These agents are in the pack but nobody calls them, so they never start.
          </Notice>
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {unreached.map((id) => {
              const agent = outline.agents.find((a) => a.id === id)!;
              return (
                <li key={id} className="flex flex-col gap-2">
                  <AgentCard agent={agent} tree={props} />
                  {mode === 'edit' && props.onChooseCaller && (
                    <Button
                      size="sm"
                      className="self-start"
                      onClick={() => props.onChooseCaller?.(id)}
                    >
                      Choose who calls it
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

/** One agent where it stands in the tree: when it is called, its card, and the agents it calls. */
function Branch({ node, tree }: { node: Node; tree: TeamTreeProps }) {
  const { outline, mode } = tree;
  const edit = mode === 'edit';
  const role = roleOf(outline, node.id);
  const nested = node.depth > 0;
  // One column on a phone stops indenting from the third level, so a card never gets narrower than it can be read.
  const deep = node.depth >= 2;
  return (
    <li
      className={cn(
        'relative flex min-w-0 flex-col gap-1.5',
        // The short tick from the guide line to this agent's call line.
        nested &&
          "before:absolute before:top-3.5 before:-left-2 before:w-2 before:border-t before:border-line before:content-[''] md:before:-left-4 md:before:w-4",
      )}
    >
      {node.via && (
        <CallLine caller={node.via.caller} agent={node.id} hint={node.via.hint} tree={tree} />
      )}
      {!node.agent ? (
        <p className="m-0 rounded-control border border-dashed border-bad/40 px-3 py-2 text-[13px] text-bad">
          <span className="measured">{node.id}</span> is called, but it is not in the team.
        </p>
      ) : node.ref ? (
        <button
          type="button"
          onClick={() => showCard(node.id)}
          className="flex min-h-11 items-center gap-2 self-start rounded-control px-2 text-left text-[13px] text-ink2 transition-colors duration-150 hover:bg-hover hover:text-ink"
        >
          <CornerDownRight className="size-3.5 shrink-0 text-ink3" aria-hidden />
          {role}, shown above
        </button>
      ) : (
        <AgentCard agent={node.agent} tree={tree} />
      )}
      {!node.ref && node.agent && (node.children.length > 0 || edit) && (
        <div className="flex flex-col gap-2">
          {node.children.length > 0 && (
            <ol
              className={cn(
                'm-0 mt-1 ml-2 flex list-none flex-col gap-4 border-l border-line p-0 pl-2 md:ml-3 md:pl-4',
                deep && 'max-md:ml-0',
              )}
            >
              {node.children.map((c, i) => (
                <Branch key={`${c.id}-${i}`} node={c} tree={tree} />
              ))}
            </ol>
          )}
          {edit && tree.onAddAgent && (node.depth === 0 || node.children.length > 0) && (
            <Button
              variant="ghost"
              size="sm"
              className={cn('hit self-start', node.children.length > 0 && 'ml-2 md:ml-3')}
              onClick={() => tree.onAddAgent?.(node.id)}
            >
              <Plus className="size-4" aria-hidden />
              Add an agent {role} can call
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

/** When the caller calls this agent: the hint of that connection, on the guide line above the card. */
function CallLine({
  caller,
  agent,
  hint,
  tree,
}: {
  caller: string;
  agent: string;
  hint: string | undefined;
  tree: TeamTreeProps;
}) {
  const edit = tree.mode === 'edit' && tree.onEditHint;
  return (
    <div className="flex min-w-0 items-baseline gap-2 pt-1">
      <span className="label shrink-0">When</span>
      <p className="m-0 line-clamp-3 min-w-0 flex-1 text-[13px] leading-5 break-words text-ink2">
        {hint?.trim() ? hint : <span className="text-ink3">No guidance yet</span>}
      </p>
      {edit && (
        <IconButton
          label={`Edit when ${roleOf(tree.outline, caller)} calls ${roleOf(tree.outline, agent)}`}
          className="-my-1.5 self-start"
          onClick={() => tree.onEditHint?.(caller, agent)}
        >
          <Pencil />
        </IconButton>
      )}
    </div>
  );
}

const cardClass =
  'group flex w-full min-w-0 items-start gap-3 rounded-card border border-line bg-raised p-3 text-left text-inherit no-underline transition-colors duration-150 hover:bg-hover md:p-4';

/** An agent: its role, what it does, and what it runs on. A bordered row, never a card inside a card. */
function AgentCard({ agent, tree }: { agent: StudioOutlineAgent; tree: TeamTreeProps }) {
  // Only an error flags the card: a warning is worth reading on the Check tab, not a reason to open the agent.
  const problems = (tree.issues ?? []).filter(
    (i) => i.severity === 'error' && i.target?.agent === agent.id,
  );
  const body: ReactNode = (
    <>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 text-sm font-medium break-words">{agent.role || agent.id}</span>
          {agent.lead && <Badge tone="warn">Lead</Badge>}
        </span>
        {agent.description && (
          <span className="line-clamp-2 text-[13px] break-words text-ink2">
            {agent.description}
          </span>
        )}
        <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-ink3">
          <RoleChip role={agent.id} />
          {agent.kind === 'external' ? (
            <Badge>Run by someone else</Badge>
          ) : (
            agent.backend && (
              <span className="min-w-0 break-words">
                {agent.backend.label}
                {agent.model && (
                  <>
                    , <span className="measured break-all">{agent.model}</span>
                  </>
                )}
              </span>
            )
          )}
          {agent.kind === 'git' && <Badge>From git</Badge>}
          {agent.tools.length > 0 && <span>{pluralise(agent.tools.length, 'tool')}</span>}
          {agent.skills.length > 0 && <span>{pluralise(agent.skills.length, 'skill')}</span>}
          {problems.length > 0 && (
            <Badge tone="bad" dot>
              Needs fixing
            </Badge>
          )}
        </span>
      </span>
      <ChevronRight
        className="mt-0.5 size-4 shrink-0 text-ink3 transition-colors duration-150 group-hover:text-ink2"
        aria-hidden
      />
    </>
  );
  if (tree.mode === 'edit' && tree.name)
    return (
      <Link
        id={agentCardId(agent.id)}
        to="/studio/p/$name/agent/$agentId"
        params={{ name: tree.name, agentId: agent.id }}
        className={cardClass}
      >
        {body}
      </Link>
    );
  return (
    <button
      id={agentCardId(agent.id)}
      type="button"
      onClick={() => tree.onOpenAgent?.(agent.id)}
      className={cardClass}
      aria-haspopup="dialog"
    >
      {body}
    </button>
  );
}

/** The tree while it loads: three cards, indented as the team would be. */
export function TeamTreeSkeleton() {
  return (
    <div className="flex flex-col gap-3" aria-hidden>
      <Skeleton className="h-24 rounded-card" />
      <div className="ml-4 flex flex-col gap-3 border-l border-line pl-4 md:ml-3">
        <Skeleton className="h-24 rounded-card" />
        <Skeleton className="h-24 rounded-card" />
      </div>
    </div>
  );
}
