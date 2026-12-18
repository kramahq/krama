import type { StudioOutline } from '@kramahq/contract';
import { Card, Fact } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { pluralise } from '@/lib/format';
import { capitalise, roleOf, runsOnWords } from '@/lib/studio';

/** The sentence that opens "At a glance": who leads, and how many it leads. */
export function glanceSentence(outline: StudioOutline): string {
  const lead = outline.lead ?? outline.agents.find((a) => a.lead)?.id;
  if (!lead) return `A team of ${outline.agents.length}, with no lead yet.`;
  const role = capitalise(roleOf(outline, lead));
  const others = outline.agents.length - 1;
  return others > 0
    ? `${role} leads a team of ${others}.`
    : `${role} works alone, with nobody to call yet.`;
}

/**
 * The team in four facts: how many agents, what they run on, where a person is asked, what is asked at the start. On a
 * phone it is one compact block (the sentence and three facts in two columns); at `lg` it is the sticky side panel.
 */
export function AtAGlance({
  outline,
  onShowStops,
  className,
}: {
  outline: StudioOutline;
  /** Switches to the place the stops are listed (the "How it works" tab). */
  onShowStops?: () => void;
  className?: string;
}) {
  const stops = outline.stops.length;
  const inputs = outline.inputs.length;
  const runsOn = runsOnWords(outline);
  return (
    <Card className={cn('flex flex-col gap-3 p-4', className)}>
      <h2 className="label m-0">At a glance</h2>
      <p className="m-0 text-sm">{glanceSentence(outline)}</p>
      <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-3 lg:grid-cols-1">
        {/* The sentence already says how many: on a phone and a tablet the count is left out. */}
        <div className="max-lg:hidden">
          <Fact label="Agents">
            <span className="measured">{outline.agents.length}</span>
          </Fact>
        </div>
        <Fact label="Runs on" wrap>
          <span className="[word-break:normal]">{runsOn || 'Not set'}</span>
        </Fact>
        <Fact label="A person is asked" wrap>
          {stops > 0 ? (
            onShowStops ? (
              <button
                type="button"
                onClick={onShowStops}
                className="-mx-1 rounded px-1 text-left text-ink underline decoration-line2 underline-offset-2 transition-colors duration-150 hover:decoration-ink"
              >
                at {pluralise(stops, 'point')}
              </button>
            ) : (
              <>at {pluralise(stops, 'point')}</>
            )
          ) : (
            <span className="text-ink2 [word-break:normal]">
              never, except to approve the result in review mode
            </span>
          )}
        </Fact>
        <Fact label="Asked at the start" wrap>
          <span className="[word-break:normal]">
            {inputs > 0
              ? `a request, and ${inputs} more ${inputs === 1 ? 'thing' : 'things'}`
              : 'a request'}
          </span>
        </Fact>
      </dl>
    </Card>
  );
}
