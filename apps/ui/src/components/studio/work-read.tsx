import type { StudioOutline } from '@kramahq/contract';
import { Section } from '@/components/ui/primitives';
import {
  InputList,
  ReviewModeInfo,
  StepText,
  StopList,
  Timeline,
  TimelineStep,
} from './work-parts';

/**
 * How a pack works, read without changing it: the order of the work, where the lead stops for a person, and what is
 * asked at the start. The same rows as the workspace's "How it works" tab.
 */
export function WorkRead({ outline }: { outline: StudioOutline }) {
  return (
    <div className="flex max-w-3xl flex-col gap-10">
      <Section title="Order of work">
        {outline.steps.length === 0 ? (
          <p className="m-0 text-sm text-ink3">No steps are written down.</p>
        ) : (
          <Timeline>
            {outline.steps.map((s, i) => (
              <TimelineStep
                key={s.index}
                number={i + 1}
                last={i === outline.steps.length - 1}
                asks={s.asks}
              >
                <StepText text={s.text} number={i + 1} />
              </TimelineStep>
            ))}
          </Timeline>
        )}
      </Section>
      <Section title="Where a person is asked" action={<ReviewModeInfo />}>
        <StopList outline={outline} />
      </Section>
      <Section title="Asked at the start">
        <InputList outline={outline} />
      </Section>
    </div>
  );
}
