import {
  ArrowLeft,
  Check,
  ChevronDown,
  CircleAlert,
  Info,
  Loader2,
  Minus,
  TriangleAlert,
} from 'lucide-react';
import {
  Children,
  cloneElement,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentProps,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from 'react';
import { Checkbox as CheckboxParts, RadioGroup, Tabs as TabParts } from 'radix-ui';
import { GlassButton, GlassLayer, GlassLens, GlassTabs } from '@/components/liquid-glass';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/cn';
import type { Tone } from '@/lib/status';

/*
 * The parts every screen is built from: Liquid Glass (components/liquid-glass, kept exactly as it ships) under the
 * app's own names and props. Screens import from here and never from the kit, so the look can change in one place.
 * Controls are the kit's own glass; panes (lists, cards, the sidebar) are the frosted `.panel` of styles.css, which costs
 * the browser far less and can be as large as a screen.
 */

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

/** The main action, as tinted glass. The glass makes the colour a little brighter or darker; white stays readable on it. */
const SOLID = 'bg-accent text-accent-ink';
const TOUCH: Record<ButtonSize, string> = {
  sm: 'pointer-coarse:h-10!',
  md: 'pointer-coarse:h-11!',
  lg: '',
};
const PLAIN_SIZE: Record<ButtonSize, string> = {
  sm: 'h-8 gap-1.5 px-3 text-[13px] [&_svg]:size-3.5',
  md: 'h-10 gap-2 px-4 text-sm [&_svg]:size-4',
  lg: 'h-12 gap-2 px-5 text-[15px] [&_svg]:size-[18px]',
};
const PLAIN =
  'inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full font-semibold whitespace-nowrap no-underline outline-none transition-[background-color,scale] duration-150 select-none hover:bg-current/10 active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:pointer-events-none aria-disabled:opacity-40 motion-reduce:active:scale-100 [&_svg]:shrink-0';

const isGlass = (v: ButtonVariant) => v === 'primary' || v === 'secondary';
const plain = (v: ButtonVariant, s: ButtonSize, className?: string) =>
  cn(
    PLAIN,
    PLAIN_SIZE[s],
    TOUCH[s],
    v === 'danger' &&
      'bg-neutral-900/7 text-bad hover:bg-neutral-900/12 dark:bg-white/10 dark:hover:bg-white/15',
    className,
  );
const glass = (v: ButtonVariant, s: ButtonSize, className?: string) =>
  cn(TOUCH[s], 'no-underline', v === 'primary' && SOLID, className);

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: ButtonVariant | undefined;
  size?: ButtonSize | undefined;
  busy?: boolean;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  busy,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  const spinner = busy && <Loader2 className="size-4 animate-spin" aria-hidden />;
  const state = { type, disabled: disabled || busy, 'aria-busy': busy || undefined };
  if (!isGlass(variant))
    return (
      <button {...state} className={plain(variant, size, className)} {...rest}>
        {spinner}
        {children}
      </button>
    );
  return (
    <GlassButton
      material={variant === 'primary' ? 'tinted' : 'clear'}
      size={size}
      className={glass(variant, size, className)}
      {...state}
      {...(rest as object)}
    >
      {spinner}
      {children}
    </GlassButton>
  );
}

/**
 * A link that looks like a button. Wraps the link itself, so its address stays typed:
 * `<LinkButton variant="primary"><Link to="/runs/new">New run</Link></LinkButton>`.
 */
export function LinkButton({
  variant,
  size,
  className,
  children,
}: {
  variant?: ButtonVariant | null | undefined;
  size?: ButtonSize | null | undefined;
  className?: string | undefined;
  children: ReactElement;
}) {
  const v = variant ?? 'secondary';
  const s = size ?? 'md';
  if (!isGlass(v))
    return cloneElement(children as ReactElement<{ className?: string }>, {
      className: plain(v, s, className),
    });
  return (
    <GlassButton
      asChild
      material={v === 'primary' ? 'tinted' : 'clear'}
      size={s}
      className={glass(v, s, className)}
    >
      {children}
    </GlassButton>
  );
}

/** A button that is only an icon. `label` is what it does; it is the name a screen reader says and the tooltip. */
export function IconButton({
  label,
  className,
  children,
  variant = 'ghost',
  ...rest
}: Omit<ComponentProps<'button'>, 'aria-label'> & {
  label: string;
  variant?: 'ghost' | 'secondary';
}) {
  return (
    <Button
      aria-label={label}
      title={label}
      variant={variant}
      className={cn('size-9! px-0! pointer-coarse:size-11!', className)}
      {...rest}
    >
      {children}
    </Button>
  );
}

const TONE: Record<Tone, string> = {
  neutral: 'bg-current/8 text-ink2',
  you: 'bg-accent text-accent-ink',
  ok: 'bg-ok/12 text-ok',
  warn: 'bg-[#ffcc00]/28 text-ink',
  bad: 'bg-bad/12 text-bad',
  info: 'bg-info/12 text-info',
};
const PILL =
  'inline-flex w-fit shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap [&_svg]:size-3 [&_svg]:shrink-0';

/** A small state label. The tone is the state; the words carry the meaning, never the colour alone. */
export function Badge({
  tone = 'neutral',
  children,
  className,
  dot,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
  /** A filled mark before the words, for a state that is happening now (running, live). */
  dot?: boolean;
}) {
  return (
    <span className={cn(PILL, TONE[tone], className)}>
      {dot && <span className="size-1.5 rounded-full bg-current" aria-hidden />}
      {children}
    </span>
  );
}

/** A role or an agent, by the id the pack gave it. One quiet chip everywhere: an agent is not a colour. */
export function RoleChip({ role, className }: { role: string; className?: string }) {
  return <span className={cn(PILL, 'measured font-medium', TONE.neutral, className)}>{role}</span>;
}

/** A panel. Never put a Card inside a Card: divide the inside with a hairline instead. */
export function Card({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('panel', className)} {...rest} />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('skeleton rounded-lg bg-current/14', className)} aria-hidden />;
}

/**
 * What a region says when it has nothing to show: what would be here, and the one thing to do about it.
 * `art` is a drawing for the first-use case; `icon` is the small mark for the plain one.
 */
export function EmptyState({
  icon,
  art,
  title,
  children,
  action,
  className,
}: {
  icon?: ReactNode;
  art?: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center gap-2 px-6 py-12 text-center', className)}>
      {art ? (
        <div className="mb-2 text-ink3">{art}</div>
      ) : (
        icon && <div className="tile mb-1 size-12! rounded-[15px]! [&_svg]:size-5">{icon}</div>
      )}
      <h3 className="m-0 text-base font-medium">{title}</h3>
      {children && <p className="m-0 max-w-md text-ink2">{children}</p>}
      {action && (
        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">{action}</div>
      )}
    </div>
  );
}

const PAGE_WIDTH = {
  /** Lists, tables and anything with columns. */
  wide: 'max-w-[80rem]',
  /** A form or a page that is read top to bottom. */
  narrow: 'max-w-[46rem]',
  /** A screen that manages its own panes (the Inbox, a run). */
  full: 'max-w-none',
} as const;

/**
 * The one container every screen sits in: the same side padding and the same cap at every width, so the header and
 * the body of a page always share an edge.
 */
export function Page({
  width = 'wide',
  className,
  children,
}: {
  width?: keyof typeof PAGE_WIDTH;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        'mx-auto flex w-full flex-col px-4 pb-32 md:px-6 md:pb-12 lg:px-8',
        PAGE_WIDTH[width],
        className,
      )}
    >
      {children}
    </div>
  );
}

/** The way back to the list a page belongs to. Wraps the link itself: `<BackLink><Link to="/runs">Runs</Link></BackLink>`. */
export function BackLink({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5 text-[13px] text-ink2 [&_a]:rounded [&_a]:no-underline [&_a]:transition-colors [&_a]:hover:text-ink pointer-coarse:[&_a]:inline-flex pointer-coarse:[&_a]:min-h-11 pointer-coarse:[&_a]:items-center">
      <ArrowLeft className="size-3.5 text-ink3" aria-hidden />
      {children}
    </div>
  );
}

/** The top of a page: where you are, one line about it, and its actions. Sits inside a `Page`. */
export function PageHeader({
  title,
  sub,
  back,
  children,
  className,
}: {
  title: string;
  sub?: ReactNode;
  /** A `BackLink`, on a page that is one level under a list. */
  back?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col gap-3 pt-5 pb-5 md:pt-4', className)}>
      {back}
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="m-0 text-[32px] leading-10 font-bold tracking-[-0.035em]">{title}</h1>
          {sub && <div className="text-ink2">{sub}</div>}
        </div>
        {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
      </div>
    </div>
  );
}

/** A titled part of a page, with room for one action beside the title. */
export function Section({
  title,
  sub,
  action,
  children,
  className,
}: {
  title: string;
  sub?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('flex flex-col gap-3', className)}>
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="m-0 text-[20px] font-semibold tracking-[-0.02em]">{title}</h2>
          {sub && <div className="text-[13px] text-ink2">{sub}</div>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** A row of options wider than its place is swiped sideways: this keeps the chosen one in sight. */
function useSwipe(value: string | undefined, count: number) {
  const row = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const show = () => {
      const el = row.current;
      const on = el?.querySelector(
        '[aria-checked="true"], [aria-selected="true"], [aria-pressed="true"]',
      );
      if (!el || !on || el.scrollWidth <= el.clientWidth) return;
      const a = el.getBoundingClientRect();
      const b = on.getBoundingClientRect();
      // Only this row moves, never the page.
      el.scrollLeft += b.left + b.width / 2 - (a.left + a.width / 2);
    };
    show();
    // The pills are wider once the font is there.
    if (document.fonts?.status === 'loading') void document.fonts.ready.then(show);
    // `count`: the row is often filled after it is first shown.
  }, [value, count]);
  return row;
}

// The lens grows past its track while it travels: the padding is its room. The row only ever moves sideways: the kit's
// glass is a little taller than its control, and would let it slide up and down.
const SWIPE =
  '-m-2 max-w-[calc(100%+1rem)] overflow-x-auto overflow-y-hidden overscroll-x-contain p-2 [scrollbar-width:none]';

/** A row of separate pills. On a phone it reaches both edges of the screen and is swiped. */
const PILLS =
  '-mx-4 -my-1 flex gap-2 overflow-x-auto overflow-y-hidden overscroll-x-contain px-4 py-1 [scrollbar-width:none] md:mx-0 md:px-0';
const pill = (active: boolean, className?: string) =>
  cn(
    PLAIN,
    PLAIN_SIZE.sm,
    'h-9 border px-3.5 pointer-coarse:h-10',
    active
      ? 'border-transparent bg-ink text-bg hover:bg-ink/85'
      : 'border-(--rim) bg-raised text-ink shadow-[inset_0_1px_0_var(--shine)] hover:bg-solid/80',
    className,
  );

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  count?: number | undefined;
}

/** Which part of a list is shown: separate pills, of which one is always on. */
export function Filters<T extends string>({
  value,
  onChange,
  options,
  label,
  className,
}: {
  value: T;
  onChange: (v: T) => void;
  options: readonly SegmentOption<T>[];
  label: string;
  className?: string;
}) {
  const row = useSwipe(value, options.length);
  return (
    <RadioGroup.Root
      ref={row}
      orientation="horizontal"
      aria-label={label}
      value={value}
      onValueChange={(v) => onChange(v as T)}
      className={cn(PILLS, className)}
    >
      {options.map((o) => (
        <RadioGroup.Item key={o.value} value={o.value} className={pill(o.value === value)}>
          {o.label}
          {o.count !== undefined && <span className="measured text-xs opacity-65">{o.count}</span>}
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}

/** A choice between two or three views of the same thing, in one track. One is always chosen. */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
  className,
}: {
  value: T;
  onChange: (v: T) => void;
  options: readonly SegmentOption<T>[];
  label: string;
  className?: string;
}) {
  const row = useSwipe(value, options.length);
  return (
    <div
      ref={row}
      // The kit writes the views that are not chosen in a grey too pale for their size on a light page.
      className={cn(SWIPE, 'shrink-0 [&_[aria-checked=false]:not(:hover)]:text-ink3!', className)}
    >
      <GlassTabs
        aria-label={label}
        value={value}
        onValueChange={onChange}
        options={options.map((o) => ({
          value: o.value,
          label:
            o.count === undefined ? (
              o.label
            ) : (
              <span className="inline-flex items-center gap-1.5">
                {o.label}
                <span className="measured text-xs opacity-60">{o.count}</span>
              </span>
            ),
        }))}
      />
    </div>
  );
}

export interface TabOption<T extends string> {
  value: T;
  label: string;
  count?: number | undefined;
  /** The count's tone when it means something is wrong (errors to fix). */
  countTone?: 'bad' | undefined;
}

/**
 * The parts of one object (a run, a pack). A line under the row, a mark under the chosen tab. On a narrow screen the
 * row scrolls sideways; it never wraps and never becomes a menu.
 */
export function Tabs<T extends string>({
  value,
  onChange,
  options,
  label,
  idPrefix,
  className,
}: {
  value: T;
  onChange: (v: T) => void;
  options: readonly TabOption<T>[];
  label: string;
  /** Gives each tab the id `{idPrefix}-{value}`, so a panel can name itself with aria-labelledby. */
  idPrefix?: string;
  className?: string;
}) {
  const row = useSwipe(value, options.length);
  // One long track does not fit a phone: there each tab is a pill of its own.
  const phone = useIsMobile();
  return (
    <TabParts.Root
      ref={row}
      value={value}
      onValueChange={(v) => onChange(v as T)}
      className={cn(phone ? PILLS : SWIPE, 'min-w-0', className)}
    >
      {/* The kit's GlassTabs, as tabs: the same track, lens and pill on Radix Tabs, as its docs show. */}
      <TabParts.List
        aria-label={label}
        {...(phone ? {} : { 'data-glass-host': '' })}
        className={
          phone
            ? 'inline-flex items-center gap-2'
            : 'relative isolate inline-flex items-center gap-1 rounded-full bg-white/70 p-1 backdrop-blur-md dark:bg-neutral-800/70'
        }
      >
        {!phone && <GlassLayer surface="liquid" swell={false} optics={TRACK} />}
        {!phone && <GlassLens value={value} surface="liquid" />}
        {options.map((o) => (
          <TabParts.Trigger
            key={o.value}
            value={o.value}
            {...(idPrefix ? { id: `${idPrefix}-${o.value}` } : {})}
            className={
              phone
                ? pill(o.value === value)
                : 'relative inline-flex h-8 cursor-pointer items-center justify-center rounded-full px-3.5 text-[13px] font-semibold whitespace-nowrap text-neutral-900 outline-none select-none focus-visible:ring-2 focus-visible:ring-focus dark:text-neutral-400 dark:hover:text-white dark:data-[state=active]:text-white pointer-coarse:h-10'
            }
            // The panel is the screen's own, so there is no other one to point at.
            aria-controls={undefined}
          >
            {/* On the dark track, which the glass draws nearly black, the mark is a lighter grey (3:1 against it). */}
            {!phone && o.value === value && (
              <span
                aria-hidden
                data-glass-highlight=""
                className="absolute inset-0 rounded-full bg-black/[0.075] dark:bg-[#67625a] [[data-glass-moving]_&]:opacity-0"
              />
            )}
            <span className="relative z-20 inline-flex items-center gap-1.5">
              {o.label}
              {o.count !== undefined && (
                <span
                  className={cn(
                    'measured text-xs',
                    o.countTone === 'bad' ? 'text-bad' : 'opacity-60',
                  )}
                >
                  {o.count}
                </span>
              )}
            </span>
          </TabParts.Trigger>
        ))}
      </TabParts.List>
    </TabParts.Root>
  );
}

const TRACK = { pointerLight: false };

/** A filter that is on or off, with how many it matches. */
export function Chip({
  active,
  count,
  children,
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean; count?: number }) {
  return (
    <button
      type="button"
      aria-pressed={active ?? false}
      className={pill(active ?? false, className)}
      {...rest}
    >
      {children}
      {count !== undefined && <span className="measured text-xs opacity-65">{count}</span>}
    </button>
  );
}

/** A row of `Chip`s of which one is on. On a phone it is swiped, from edge to edge. `value` is the one that is on. */
export function ChipRow({
  label,
  value,
  children,
  className,
}: {
  label: string;
  value: string | undefined;
  children: ReactNode;
  className?: string;
}) {
  const row = useSwipe(value, Children.count(children) + Children.toArray(children).length);
  return (
    <div ref={row} role="group" aria-label={label} className={cn(PILLS, className)}>
      {children}
    </div>
  );
}

const FILL: Record<Tone, string> = {
  neutral: 'bg-ink3',
  you: 'bg-accent',
  ok: 'bg-ok',
  warn: 'bg-[#ffb800]',
  bad: 'bg-bad',
  info: 'bg-ink/65',
};

/** Spend against a cap. Unit-aware: with nothing reported it says so, it does not draw an empty bar as if it were zero. */
export function Gauge({
  percent,
  label,
  tone,
}: {
  percent: number | undefined;
  label: string;
  tone?: Tone;
}) {
  const t =
    tone ??
    (percent === undefined ? 'neutral' : percent >= 100 ? 'bad' : percent >= 80 ? 'warn' : 'info');
  const shown = percent === undefined ? 0 : Math.max(0, Math.min(100, percent));
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent !== undefined
          ? { 'aria-valuenow': Math.min(100, percent), 'aria-valuetext': `${percent}%` }
          : {})}
        className="h-1.5 overflow-hidden rounded-full bg-current/12"
      >
        <div
          className={cn('h-full rounded-full transition-[width] duration-500', FILL[t])}
          style={{ width: `${shown}%` }}
        />
      </div>
    </div>
  );
}

/** A labelled value, for the facts at the top of a run, a pack or a decision. Use inside a `<dl>`. */
export function Fact({
  label,
  children,
  wrap,
}: {
  label: string;
  children: ReactNode;
  /** Let a long value (a hash, an address) wrap instead of being cut. */
  wrap?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="label">{label}</dt>
      <dd className={cn('m-0 text-sm', wrap ? 'break-all' : 'truncate')}>{children}</dd>
    </div>
  );
}

/**
 * One field of a form: its name above, the control, and one line under it that is either help or what is wrong.
 * `htmlFor` is the id of the control. The control itself is an `Input` or a `Textarea`, or the app's `Select`.
 */
export function Field({
  label,
  htmlFor,
  hint,
  error,
  optional,
  children,
  className,
}: {
  label: string;
  htmlFor: string;
  hint?: ReactNode;
  /** What is wrong, said as what to do. Shown in place of the hint. */
  error?: ReactNode;
  optional?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={htmlFor} className="text-[13px] font-medium text-ink">
          {label}
        </label>
        {optional && <span className="text-xs text-ink3">Optional</span>}
      </div>
      {children}
      {error ? (
        <p id={`${htmlFor}-error`} role="alert" className="m-0 text-[13px] text-bad">
          {error}
        </p>
      ) : (
        hint && (
          <div id={`${htmlFor}-hint`} className="text-[13px] text-ink3">
            {hint}
          </div>
        )
      )}
    </div>
  );
}

/**
 * The second level of a screen: detail an administrator needs and most people do not. Closed by default, and the
 * closed row says what it currently holds (`summary`), so nobody has to open it to check.
 * What is inside stays in the page while closed, hidden and out of the tab order.
 */
export function Disclosure({
  title,
  summary,
  defaultOpen = false,
  open: controlled,
  onOpenChange,
  quiet,
  children,
  className,
}: {
  title: string;
  /** What the closed row says about its contents, for example "Guided, no budget cap". */
  summary?: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** A small one, inside a row or a card: the third level (the raw event, the full question). */
  quiet?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const [own, setOwn] = useState(defaultOpen);
  const open = controlled ?? own;
  const id = useId();
  return (
    <div className={cn('flex flex-col', className)}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setOwn(!open);
          onOpenChange?.(!open);
        }}
        className={cn(
          PLAIN,
          'justify-start text-left',
          quiet
            ? '-mx-2 h-7 gap-1 self-start px-2 text-[13px] text-ink2 pointer-coarse:h-10'
            : '-mx-3 h-10 gap-2 px-3 text-sm pointer-coarse:h-11',
        )}
      >
        <ChevronDown
          className={cn(
            'size-4 text-ink3 transition-transform duration-200 ease-out',
            !open && '-rotate-90',
          )}
          aria-hidden
        />
        <span>{title}</span>
        {summary && !open && (
          <span className="min-w-0 flex-1 truncate text-right text-[13px] font-normal text-ink3">
            {summary}
          </span>
        )}
      </button>
      <div
        id={id}
        inert={!open}
        className={cn(open ? (quiet ? 'animate-fade pt-1.5' : 'animate-fade pt-3') : 'hidden')}
      >
        {children}
      </div>
    </div>
  );
}

const NOTICE: Record<'info' | 'warn' | 'bad', { icon: typeof Info; look: string; mark: string }> = {
  info: { icon: Info, look: '', mark: 'text-mark' },
  warn: { icon: TriangleAlert, look: '', mark: 'text-warn' },
  bad: { icon: CircleAlert, look: 'border-bad/35', mark: 'text-bad' },
};

/**
 * A message that belongs to a part of the page: this list did not load, this setting has a consequence. It sits where
 * the problem is and carries the way out (`action`), so the rest of the page keeps working.
 */
export function Notice({
  tone = 'info',
  title,
  children,
  action,
  className,
}: {
  tone?: 'info' | 'warn' | 'bad';
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const n = NOTICE[tone];
  return (
    <div
      role={tone === 'bad' ? 'alert' : 'status'}
      className={cn('panel flex w-full items-start gap-3 px-4 py-3.5 text-sm', n.look, className)}
    >
      <n.icon className={cn('mt-0.5 size-4 shrink-0', n.mark)} aria-hidden />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {title && <div className="font-semibold">{title}</div>}
        {children && <div className="prose-lite min-w-0 text-ink2">{children}</div>}
        {action && <div className="mt-2 flex flex-wrap items-center gap-3">{action}</div>}
      </div>
    </div>
  );
}

/** A key on the keyboard, where a shortcut is named. */
export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="measured inline-flex h-5 min-w-5 items-center justify-center rounded-md bg-current/8 px-1 text-xs text-ink2">
      {children}
    </kbd>
  );
}

/**
 * The kit's own checkbox needs a 3D library; this one has its colours and corners, and speaks the native `onChange`.
 * `mixed` is for one that stands for several of which some are on: pressing it turns all of them on.
 */
export function Checkbox({
  checked,
  onChange,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'type' | 'value' | 'className'> & {
  checked?: boolean | 'mixed' | undefined;
  onChange?: (e: { target: { checked: boolean } }) => void;
}) {
  return (
    <CheckboxParts.Root
      {...(checked === undefined
        ? {}
        : { checked: checked === 'mixed' ? ('indeterminate' as const) : checked })}
      onCheckedChange={(v) => onChange?.({ target: { checked: v === true } })}
      className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-[7px] border border-field bg-raised text-white outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40 data-[state=checked]:border-transparent data-[state=checked]:bg-accent data-[state=indeterminate]:border-transparent data-[state=indeterminate]:bg-accent"
      {...rest}
    >
      <CheckboxParts.Indicator className="animate-pop">
        {checked === 'mixed' ? (
          <Minus className="size-3.5" strokeWidth={3} aria-hidden />
        ) : (
          <Check className="size-3.5" strokeWidth={3} aria-hidden />
        )}
      </CheckboxParts.Indicator>
    </CheckboxParts.Root>
  );
}
