import type { StudioOutline } from '@kramahq/contract';
import { Info } from 'lucide-react';
import { RichText } from '@/components/text';
import { Badge, Card, Notice, Section } from '@/components/ui/primitives';
import { inputTypeWords } from '@/lib/studio';

/**
 * How a pack works, read without changing it: the order of the work, where the lead stops for a person, and what is
 * asked at the start. The same words as the workspace's "How it works" tab, as plain lists.
 */
export function WorkRead({ outline }: { outline: StudioOutline }) {
  const uncertain = outline.stops.some((s) => !s.certain);
  return (
    <div className="flex flex-col gap-8">
      <Section
        title="Order of work"
        sub="The steps the lead follows. They are part of its instructions."
      >
        {outline.steps.length === 0 ? (
          <p className="m-0 text-sm text-ink3">No steps are written down.</p>
        ) : (
          <Card className="overflow-hidden">
            <ol className="m-0 flex list-none flex-col divide-y divide-line p-0">
              {outline.steps.map((s) => (
                <li key={s.index} className="flex items-start gap-3 p-3 md:p-4">
                  <span className="measured w-5 shrink-0 pt-px text-right text-sm text-ink3">
                    {s.index + 1}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <RichText text={s.text} className="text-sm break-words" />
                    {s.asks && (
                      <Badge tone="warn" className="self-start">
                        Asks a person
                      </Badge>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          </Card>
        )}
      </Section>

      <Section
        title="Where a person is asked"
        sub="The lead stops here and waits for someone to decide."
      >
        {uncertain && (
          <Notice>
            These were read from the wording of the instructions. They never name the tool that asks
            a person, so the lead may not stop.
          </Notice>
        )}
        {outline.stops.length === 0 ? (
          <p className="m-0 text-sm text-ink3">
            The lead never stops for a person, except at the end in review mode.
          </p>
        ) : (
          <Card className="overflow-hidden">
            <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
              {outline.stops.map((s) => (
                <li key={s.index} className="flex flex-col gap-1 p-3 md:p-4">
                  <RichText text={s.text} className="text-sm break-words" />
                  {(s.section || !s.standalone) && (
                    <span className="text-xs text-ink3">
                      {[s.section, s.standalone ? undefined : 'part of a step']
                        .filter(Boolean)
                        .join(', ')}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </Card>
        )}
        <p className="m-0 flex items-start gap-2 text-[13px] text-ink3">
          <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          At the end, a person approves the result when a run is started in review mode. That is
          part of Krama, not of this pack.
        </p>
      </Section>

      <Section
        title="Asked at the start"
        sub="What a person fills in when they start a run of this pack."
      >
        <Card className="overflow-hidden">
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
            <li className="flex flex-col gap-0.5 p-3 md:p-4">
              <span className="text-sm">
                A request, in their own words, and any files they attach
              </span>
              <span className="text-xs text-ink3">Always asked</span>
            </li>
            {outline.inputs.map((f) => (
              <li key={f.name} className="flex flex-col gap-1 p-3 md:p-4">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-sm">{f.label || f.name}</span>
                  {f.required && <Badge>Required</Badge>}
                </span>
                <span className="text-xs text-ink3">
                  {f.known ? inputTypeWords(f) : 'Set in the pack file'}
                </span>
                {f.help && <span className="text-[13px] text-ink2">{f.help}</span>}
              </li>
            ))}
          </ul>
        </Card>
      </Section>
    </div>
  );
}
