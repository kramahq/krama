import type { StudioOutline, StudioStop } from '@kramahq/contract';
import { Popover, PopoverTitle, PopoverTrigger } from '@ui-sdk/react/popover';
import { Info, UserRound } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { RichText } from '@/components/text';
import { Clamp } from '@/components/ui/clamp';
import { PopoverPane } from '@/components/ui/popup';
import { Badge, Card, Notice } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { inputTypeWords } from '@/lib/studio';

/*
 * How a pack works, as it is read: the same rows in the workspace (which adds a menu to each) and on the read-only page.
 */

const MARK =
  'grid size-7 shrink-0 place-items-center rounded-full border-[1.5px] bg-solid text-xs [&_svg]:size-3.5';

/** The order of work: a line down the side, with a numbered stop on it for each step. */
export function Timeline({ children }: { children: ReactNode }) {
  return (
    <Card className="overflow-hidden">
      <ol className="m-0 flex list-none flex-col p-0 py-1.5">{children}</ol>
    </Card>
  );
}

export function TimelineStep({
  number,
  last,
  asks,
  menu,
  children,
  ...rest
}: {
  number: number;
  last: boolean;
  /** The lead stops for a person in this step. */
  asks: boolean;
  menu?: ReactNode;
  children: ReactNode;
} & Omit<ComponentProps<'li'>, 'className'>) {
  return (
    <li className="relative flex items-start gap-3 px-3 py-2.5 md:gap-4 md:px-4" {...rest}>
      {/* The line joins the middle of this mark to the next one, behind both. */}
      {!last && (
        <span
          aria-hidden
          className="absolute top-6 -bottom-6 left-[1.625rem] w-px -translate-x-1/2 bg-line2 md:left-[1.875rem]"
        />
      )}
      <span className={cn(MARK, 'measured relative border-line2 text-ink2')}>{number}</span>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
        {children}
        {asks && <Badge tone="info">Asks a person</Badge>}
      </div>
      {menu}
    </li>
  );
}

/** A step as it is read. */
export function StepText({ text, number }: { text: string; number: number }) {
  return (
    <Clamp of={`step ${number}`} className="w-full pt-1">
      <RichText text={text} className="text-sm leading-5" />
    </Clamp>
  );
}

/** What a stop is called: the part of the instructions it is in, or else its own first words. */
export function stopTitle(stop: Pick<StudioStop, 'section' | 'text'>): string {
  if (stop.section?.trim()) return stop.section.trim();
  const words = stop.text
    .replace(/[`*]/g, '')
    .replace(/^\s*(?:[-+]|\d+[.)])\s+/, '')
    .trim()
    .split(/\s+/);
  return words.length <= 7 ? words.join(' ') : `${words.slice(0, 7).join(' ')}…`;
}

/** Where the lead stops for a person. */
export function StopList({
  outline,
  menu,
}: {
  outline: StudioOutline;
  menu?: (stop: StudioStop) => ReactNode;
}) {
  return (
    <>
      {outline.stops.some((s) => !s.certain) && (
        <Notice>
          These were read from the wording of the instructions. They never name the tool that asks a
          person, so the lead may not stop.
        </Notice>
      )}
      {outline.stops.length === 0 ? (
        <p className="m-0 text-sm text-ink2">
          The lead never stops for a person, except at the end in review mode.
        </p>
      ) : (
        <Card className="overflow-hidden">
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
            {outline.stops.map((s) => (
              <li key={s.index} className="flex items-start gap-3 p-3 md:gap-4 md:p-4">
                <span className={cn(MARK, 'border-accent/45 text-accent')} aria-hidden>
                  <UserRound />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5 pt-1">
                  <h3 className="m-0 text-sm font-medium break-words">{stopTitle(s)}</h3>
                  <Clamp of={stopTitle(s)}>
                    <RichText text={s.text} className="text-[13px] leading-5 text-ink2" />
                  </Clamp>
                </div>
                {menu?.(s)}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}

/** Krama's own stop at the end of a run, which is not in the pack: said when somebody asks. */
export function ReviewModeInfo() {
  return (
    <Popover>
      <PopoverTrigger
        aria-label="About the end of a run"
        title="About the end of a run"
        className="hit grid size-9 cursor-pointer place-items-center rounded-full text-ink2 outline-none transition-colors duration-150 hover:bg-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:size-11"
      >
        <Info className="size-4" aria-hidden />
      </PopoverTrigger>
      <PopoverPane align="end" className="w-72">
        <PopoverTitle className="m-0 text-sm font-semibold">At the end</PopoverTitle>
        <p className="m-0 mt-1 text-[13px] leading-5 text-ink2">
          A person approves the result when a run is started in review mode. That is part of Krama,
          not of this pack.
        </p>
      </PopoverPane>
    </Popover>
  );
}

function InputRow({
  label,
  kind,
  required,
  help,
  menu,
}: {
  label: string;
  kind: string;
  required: boolean;
  help?: string | undefined;
  menu?: ReactNode;
}) {
  return (
    <li className="flex items-center gap-2 p-3 md:gap-3 md:px-4">
      <div className="flex min-h-9 min-w-0 flex-1 flex-col justify-center gap-0.5">
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-sm font-medium break-words">{label}</span>
          <span className="min-w-0 text-[13px] break-words text-ink3">{kind}</span>
          {required && <Badge>Required</Badge>}
        </span>
        {help && (
          <Clamp lines={1} of={label}>
            <span className="text-[13px] leading-5 text-ink2">{help}</span>
          </Clamp>
        )}
      </div>
      {menu}
    </li>
  );
}

/** What a person fills in to start a run: the request, then the pack's own questions. */
export function InputList({
  outline,
  menu,
}: {
  outline: StudioOutline;
  menu?: (input: StudioOutline['inputs'][number]) => ReactNode;
}) {
  return (
    <Card className="overflow-hidden">
      <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
        <InputRow label="The request" kind="Text and files" required />
        {outline.inputs.map((f) => (
          <InputRow
            key={f.name}
            label={f.label || f.name}
            kind={f.known ? inputTypeWords(f) : 'Set in the pack file'}
            required={!!f.required}
            help={f.help}
            menu={menu?.(f)}
          />
        ))}
      </ul>
    </Card>
  );
}
