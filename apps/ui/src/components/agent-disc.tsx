import { agentInitials, agentName } from '@/lib/agent-name';
import { cn } from '@/lib/cn';

/** The one look of an agent wherever it is drawn small or large: a round disc with its initials, as in the Live view. */
const DISC =
  'inline-grid shrink-0 place-items-center rounded-full border-[1.5px] border-line2 bg-solid font-semibold text-ink select-none';

/**
 * An agent as a round disc with its initials. `size` is in pixels. The disc says nothing to a screen reader: the name is
 * always written beside it or carried by what it sits in.
 */
export function AgentDisc({
  name,
  size = 24,
  dashed,
  className,
}: {
  /** The agent's role or id; it is put into words before the initials are taken. */
  name: string;
  size?: number;
  /** Run by someone else, so not part of this pack. */
  dashed?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(DISC, dashed && 'border-dashed', className)}
      style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.34)) }}
    >
      {agentInitials(name)}
    </span>
  );
}

/** Several agents in a small space: the first few discs, then how many more. All the names are read out and on hover. */
export function DiscStack({
  names,
  max = 4,
  size = 24,
  className,
}: {
  names: readonly string[];
  max?: number;
  size?: number;
  className?: string;
}) {
  // "+1" would take the room of the disc it stands for.
  const shown = names.length <= max + 1 ? names : names.slice(0, max);
  const more = names.length - shown.length;
  const all = names.map(agentName).join(', ');
  return (
    <span
      role="img"
      aria-label={all}
      title={all}
      className={cn('inline-flex shrink-0 items-center', className)}
    >
      {shown.map((n, i) => (
        <AgentDisc key={`${n}-${i}`} name={n} size={size} className={cn(i > 0 && '-ml-1.5')} />
      ))}
      {more > 0 && (
        <span aria-hidden className="measured ml-1 text-xs text-ink2">
          +{more}
        </span>
      )}
    </span>
  );
}
