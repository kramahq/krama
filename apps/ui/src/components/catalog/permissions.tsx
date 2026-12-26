import type { PermissionRequest } from '@kramahq/contract';
import { ChevronDown } from 'lucide-react';
import { useId, useState } from 'react';
import { DiscStack } from '@/components/agent-disc';
import { Badge, Card, Checkbox, Fact } from '@/components/ui/primitives';
import { groupAccess, type AccessGroup } from '@/lib/access';
import { agentName } from '@/lib/agent-name';
import { cn } from '@/lib/cn';

const SECTIONS = [
  ['Tools', ['mcp_server', 'tool']],
  ['Settings', ['workspace']],
  ['Keys', ['secret_ref']],
  ['Shared memory', ['memory_scope']],
  ['Scripts', ['script_execution']],
  ['Hosts and sources', ['network']],
] as const;

const RISK: Record<PermissionRequest['risk'], string> = {
  high: 'High risk',
  medium: 'Medium risk',
  low: 'Low risk',
};

/** Who asks when it is not an agent of a team: there is nobody to draw. */
const NOBODY = ['source', 'pack', 'agent'];

/**
 * What a pack or an agent asks to use. The same thing asked by several agents is one row, the riskiest first; a row opens
 * to show the raw setting and each agent. With `onChange` every row is ticked by a person to allow it, for all of its
 * agents or, opened, for one; what is given back is always the ids of the requests. Without, the list is read-only.
 */
export function Permissions({
  permissions,
  granted = [],
  onChange,
  inset,
  names,
}: {
  permissions: PermissionRequest[];
  granted?: string[];
  onChange?: (ids: string[]) => void;
  /** Inside another card (the review): a bordered list instead of a card, so a card never sits in a card. */
  inset?: boolean;
  /** What the agents are called in the picture beside this list, by id. */
  names?: ReadonlyMap<string, string>;
}) {
  const groups = groupAccess(permissions);
  const nameOf = (id: string) => names?.get(id) ?? agentName(id);
  if (groups.length === 0) return <p className="m-0 text-sm text-ink3">Asks for no permissions</p>;
  const list = (rows: AccessGroup[]) => (
    <Card
      className={cn(
        'flex flex-col divide-y divide-line overflow-hidden',
        inset && 'rounded-control bg-transparent',
      )}
    >
      {rows.map((g) => (
        <Row key={g.key} group={g} granted={granted} onChange={onChange} nameOf={nameOf} />
      ))}
    </Card>
  );
  if (groups.length <= 3) return list(groups);
  return (
    <div className="flex flex-col gap-4">
      {SECTIONS.map(([title, kinds]) => {
        const rows = groups.filter((g) => (kinds as readonly string[]).includes(g.kind));
        return (
          rows.length > 0 && (
            <section key={title} className="flex flex-col gap-2">
              <h3 className="label m-0">{title}</h3>
              {list(rows)}
            </section>
          )
        );
      })}
    </div>
  );
}

function Row({
  group,
  granted,
  onChange,
  nameOf,
}: {
  group: AccessGroup;
  granted: string[];
  onChange: ((ids: string[]) => void) | undefined;
  nameOf: (id: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { requests, title, source } = group;
  const agents = requests.filter((r) => !NOBODY.includes(r.requestedBy));
  const ids = requests.map((r) => r.id);
  const on = ids.filter((i) => granted.includes(i)).length;
  const set = (which: string[], allow: boolean) =>
    onChange?.([...granted.filter((g) => !which.includes(g)), ...(allow ? which : [])]);
  // A reason all of them share is said once; a reason of one agent stands beside that agent.
  const reasons = new Set(requests.map((r) => r.reason ?? ''));
  const reason = reasons.size === 1 ? requests[0]!.reason : undefined;
  const several = requests.length > 1;
  return (
    <div data-permission={group.kind}>
      <div className="flex items-stretch">
        {onChange && (
          <label className="flex cursor-pointer items-center pr-1 pl-3 transition-colors duration-150 hover:bg-hover pointer-coarse:pl-4">
            <Checkbox
              checked={on === ids.length ? true : on > 0 ? 'mixed' : false}
              onChange={(e) => set(ids, e.target.checked)}
              aria-label={`Allow: ${title}${several ? `, for ${requests.length} agents` : ''}`}
            />
          </label>
        )}
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => setOpen(!open)}
          className="flex min-h-12 min-w-0 flex-1 items-center gap-3 border-0 bg-transparent px-3 py-2.5 text-left text-ink transition-colors duration-150 hover:bg-hover"
        >
          {/* On a phone the discs go under a title that needs the room. */}
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
                  {title}
                </span>
                {group.risk === 'high' && <Badge tone="warn">{RISK.high}</Badge>}
              </span>
              {source && (
                <span className="text-[13px] [overflow-wrap:anywhere] text-ink2">
                  <span className="measured text-xs">{group.raw}</span>
                  <br />
                  {reason}
                </span>
              )}
            </span>
            {agents.length > 0 && <DiscStack names={agents.map((a) => nameOf(a.requestedBy))} />}
          </span>
          <ChevronDown
            className={cn(
              'size-4 shrink-0 text-ink3 transition-transform duration-200 ease-out',
              !open && '-rotate-90',
            )}
            aria-hidden
          />
        </button>
      </div>
      {open && (
        <div
          id={id}
          className={cn(
            'flex animate-fade flex-col gap-3 px-3 pt-1 pb-4',
            onChange && 'pl-12 pointer-coarse:pl-13',
          )}
        >
          <dl className="m-0 flex flex-col gap-3">
            <Fact label="As it is written" wrap>
              <span className="measured text-xs">{group.raw}</span>
            </Fact>
            {reason && !source && (
              <Fact label="Reason" wrap>
                <span className="text-[13px] [overflow-wrap:anywhere] [word-break:normal]">
                  {reason}
                </span>
              </Fact>
            )}
            {group.risk !== 'high' && <Fact label="Risk">{RISK[group.risk]}</Fact>}
          </dl>
          {agents.length > 0 && (
            <ul aria-label="Asked by" className="m-0 flex list-none flex-col gap-1 p-0">
              {agents.map((r) => {
                const name = nameOf(r.requestedBy);
                const body = (
                  <span className="flex min-w-0 flex-col">
                    <span className="text-[13px]">
                      {several ? name : `Asked by ${name}`}
                      {name.toLowerCase() !== r.requestedBy && (
                        <span className="measured ml-2 text-xs text-ink3">{r.requestedBy}</span>
                      )}
                    </span>
                    {!reason && r.reason && (
                      <span className="text-[13px] [overflow-wrap:anywhere] text-ink2">
                        {r.reason}
                      </span>
                    )}
                  </span>
                );
                return (
                  <li key={r.id}>
                    {onChange && several ? (
                      <label className="flex min-h-8 cursor-pointer items-center gap-3 pointer-coarse:min-h-11">
                        <Checkbox
                          checked={granted.includes(r.id)}
                          onChange={(e) => set([r.id], e.target.checked)}
                          aria-label={`Allow for ${name}: ${title}`}
                        />
                        {body}
                      </label>
                    ) : (
                      body
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
