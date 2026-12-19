import { cva, type VariantProps } from 'class-variance-authority';
import { ArrowLeft, ChevronDown, CircleAlert, Info, Loader2, TriangleAlert } from 'lucide-react';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { cn } from '@/lib/cn';
import type { Tone } from '@/lib/status';

/*
 * The parts every screen is built from. The rules they follow are in apps/ui/DESIGN.md: one height per control size,
 * a press that sinks one pixel, a hover that is one colour step, colour only where it means something.
 */

/** The look of a button, for the rare link that has to look like one (`<Link className={buttonStyle({ ... })}>`). */
export const buttonStyle = cva(
  'inline-flex shrink-0 items-center justify-center gap-2 rounded-control border font-medium whitespace-nowrap no-underline select-none transition-[color,background-color,border-color,opacity,transform] duration-150 ease-out active:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50',
  {
    variants: {
      variant: {
        // The one main action of a screen. Amber, because it is the thing a person does.
        primary: 'border-transparent bg-accent text-accent-ink hover:bg-accent-hover',
        secondary: 'border-line2 bg-raised text-ink hover:bg-hover',
        ghost: 'border-transparent bg-transparent text-ink2 hover:bg-hover hover:text-ink',
        danger: 'border-bad/40 bg-bad/10 text-bad hover:bg-bad/15',
      },
      size: {
        sm: 'h-8 px-3 text-[13px] pointer-coarse:h-10',
        md: 'h-9 px-3.5 text-sm pointer-coarse:h-11',
        lg: 'h-11 px-5 text-[15px]',
      },
    },
    defaultVariants: { variant: 'secondary', size: 'md' },
  },
);

export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonStyle> {
  busy?: boolean;
}

export function Button({
  variant,
  size,
  busy,
  className,
  children,
  disabled,
  ...rest
}: ButtonProps) {
  return (
    <button
      type="button"
      className={cn(buttonStyle({ variant, size }), className)}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
      {children}
    </button>
  );
}

/** A button that is only an icon. `label` is what it does; it is the name a screen reader says and the tooltip. */
export function IconButton({
  label,
  className,
  children,
  variant = 'ghost',
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> & {
  label: string;
  variant?: 'ghost' | 'secondary';
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cn(
        'hit grid size-8 shrink-0 place-items-center rounded-control border transition-[color,background-color,border-color,transform] duration-150 ease-out active:translate-y-px disabled:pointer-events-none disabled:opacity-50 pointer-coarse:size-10 [&_svg]:size-4',
        variant === 'ghost'
          ? 'border-transparent text-ink3 hover:bg-hover hover:text-ink'
          : 'border-line2 bg-raised text-ink2 hover:bg-hover hover:text-ink',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

const TONE: Record<Tone, string> = {
  neutral: 'bg-hover text-ink2 border-line',
  ok: 'bg-ok/10 text-ok border-ok/25',
  warn: 'bg-warn/12 text-warn border-warn/30',
  bad: 'bg-bad/10 text-bad border-bad/25',
  info: 'bg-info/10 text-info border-info/25',
};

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
    <span
      className={cn(
        'inline-flex h-[22px] items-center gap-1.5 rounded-md border px-2 text-xs font-medium whitespace-nowrap',
        TONE[tone],
        className,
      )}
    >
      {dot && <span className="size-1.5 rounded-full bg-current" aria-hidden />}
      {children}
    </span>
  );
}

/** A role or an agent, by the id the pack gave it. One quiet chip everywhere: an agent is not a colour. */
export function RoleChip({ role, className }: { role: string; className?: string }) {
  return (
    <span
      className={cn(
        'measured inline-flex h-5 items-center rounded-md border border-line bg-panel px-1.5 text-xs whitespace-nowrap text-ink2',
        className,
      )}
    >
      {role}
    </span>
  );
}

/** A panel. Never put a Card inside a Card: divide the inside with a hairline instead. */
export function Card({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('rounded-card border border-line bg-raised', className)} {...rest} />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('skeleton rounded-md bg-hover', className)} aria-hidden />;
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
        icon && (
          <div className="mb-1 grid size-10 place-items-center rounded-full bg-hover text-ink3 [&_svg]:size-5">
            {icon}
          </div>
        )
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
        'mx-auto flex w-full flex-col px-4 pb-12 md:px-6 lg:px-8',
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
    <div className={cn('flex flex-col gap-3 pt-6 pb-5 md:pt-8', className)}>
      {back}
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="m-0 text-2xl leading-8 font-medium tracking-[-0.02em]">{title}</h1>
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
          <h2 className="m-0 text-base font-medium">{title}</h2>
          {sub && <div className="text-[13px] text-ink2">{sub}</div>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/**
 * The marker behind the chosen item of a row of options. It slides to the chosen one; its width follows at once.
 * Put `ref` on the row, `data-active="true"` on the chosen item, and render `<span ref={mark} />` inside the row.
 */
export function useIndicator(key: string): {
  row: RefObject<HTMLDivElement | null>;
  mark: RefObject<HTMLSpanElement | null>;
} {
  const row = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const root = row.current;
    const el = mark.current;
    if (!root || !el) return;
    const place = () => {
      const on = root.querySelector<HTMLElement>('[data-active="true"]');
      if (!on || on.offsetWidth === 0) {
        el.style.opacity = '0';
        return;
      }
      const first = el.dataset.placed !== '1';
      // The first placement is not a move: it appears where it belongs.
      if (first) el.style.transition = 'none';
      el.style.width = `${on.offsetWidth}px`;
      el.style.transform = `translateX(${on.offsetLeft}px)`;
      el.style.opacity = '1';
      if (first) {
        void el.offsetWidth;
        el.style.transition = '';
        el.dataset.placed = '1';
      }
    };
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(place);
    ro.observe(root);
    return () => ro.disconnect();
  }, [key]);
  return { row, mark };
}

/** Arrow keys move along a row of options, as they do in a native radio group or tab list. */
function onArrowKeys<T extends string>(
  e: KeyboardEvent<HTMLElement>,
  values: readonly T[],
  value: T,
  onChange: (v: T) => void,
): void {
  const step =
    e.key === 'ArrowRight' || e.key === 'ArrowDown'
      ? 1
      : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
        ? -1
        : 0;
  if (step === 0 || values.length === 0) return;
  e.preventDefault();
  const at = Math.max(0, values.indexOf(value));
  const next = values[(at + step + values.length) % values.length]!;
  onChange(next);
  const row = e.currentTarget;
  requestAnimationFrame(() => row.querySelector<HTMLElement>('[data-active="true"]')?.focus());
}

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  count?: number | undefined;
}

/** A choice between a few views of the same thing. One is always chosen. */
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
  const { row, mark } = useIndicator(
    `${value}|${options.map((o) => `${o.label}${o.count ?? ''}`).join('|')}`,
  );
  return (
    <div
      ref={row}
      role="radiogroup"
      aria-label={label}
      onKeyDown={(e) =>
        onArrowKeys(
          e,
          options.map((o) => o.value),
          value,
          onChange,
        )
      }
      className={cn(
        'scroll-thin relative inline-flex max-w-full overflow-x-auto rounded-control border border-line bg-panel p-0.5',
        className,
      )}
    >
      <span
        ref={mark}
        aria-hidden
        className="indicator pointer-events-none absolute top-0.5 bottom-0.5 left-0 rounded-md border border-line2 bg-raised opacity-0"
      />
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            data-active={on}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(o.value)}
            className={cn(
              'relative inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium whitespace-nowrap transition-colors duration-150 pointer-coarse:h-11',
              on ? 'text-ink' : 'text-ink2 hover:text-ink',
            )}
          >
            {o.label}
            {o.count !== undefined && <span className="measured text-xs text-ink3">{o.count}</span>}
          </button>
        );
      })}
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
  const { row, mark } = useIndicator(
    `${value}|${options.map((o) => `${o.label}${o.count ?? ''}`).join('|')}`,
  );
  // On a narrow screen the row scrolls sideways: keep the chosen tab in sight.
  useEffect(() => {
    const el = row.current?.querySelector<HTMLElement>('[data-active="true"]');
    el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [row, value]);
  return (
    <div
      ref={row}
      role="tablist"
      aria-label={label}
      onKeyDown={(e) =>
        onArrowKeys(
          e,
          options.map((o) => o.value),
          value,
          onChange,
        )
      }
      className={cn(
        'relative flex gap-1 overflow-x-auto border-b border-line [scrollbar-width:none]',
        className,
      )}
    >
      <span
        ref={mark}
        aria-hidden
        className="indicator pointer-events-none absolute bottom-0 left-0 h-0.5 rounded-full bg-ink opacity-0"
      />
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            id={idPrefix ? `${idPrefix}-${o.value}` : undefined}
            aria-selected={on}
            data-active={on}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(o.value)}
            className={cn(
              'inline-flex h-10 shrink-0 items-center gap-1.5 px-3 text-sm whitespace-nowrap transition-colors duration-150 pointer-coarse:h-11',
              on ? 'font-medium text-ink' : 'text-ink2 hover:text-ink',
            )}
          >
            {o.label}
            {o.count !== undefined && (
              <span
                className={cn('measured text-xs', o.countTone === 'bad' ? 'text-bad' : 'text-ink3')}
              >
                {o.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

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
      aria-pressed={active}
      className={cn(
        'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-control border px-3 text-[13px] font-medium whitespace-nowrap transition-[color,background-color,border-color,transform] duration-150 ease-out active:translate-y-px pointer-coarse:h-10',
        active
          ? 'border-ink bg-ink text-bg'
          : 'border-line2 bg-raised text-ink2 hover:bg-hover hover:text-ink',
        className,
      )}
      {...rest}
    >
      {children}
      {count !== undefined && (
        <span className={cn('measured text-xs', active ? 'text-bg/70' : 'text-ink3')}>{count}</span>
      )}
    </button>
  );
}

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
  const fill: Record<Tone, string> = {
    neutral: 'bg-ink3',
    ok: 'bg-ok',
    warn: 'bg-warn',
    bad: 'bg-bad',
    info: 'bg-info',
  };
  const shown = percent === undefined ? 0 : Math.max(0, Math.min(100, percent));
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-hover"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent !== undefined
          ? { 'aria-valuenow': Math.min(100, percent), 'aria-valuetext': `${percent}%` }
          : {})}
      >
        {percent !== undefined && (
          // The bar is always full width and slides in from the left, so a change of value moves and never resizes.
          <div
            className={cn(
              'h-full w-full rounded-full transition-transform duration-200 ease-out',
              fill[t],
            )}
            style={{ transform: `translateX(${shown - 100}%)` }}
          />
        )}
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
 * `htmlFor` is the id of the control. The control itself is a plain `<input>`, `<select>` or `<textarea>`: they are
 * styled once, in styles.css.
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
          <p id={`${htmlFor}-hint`} className="m-0 text-[13px] text-ink3">
            {hint}
          </p>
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
  const id = useId();
  const [own, setOwn] = useState(defaultOpen);
  const open = controlled ?? own;
  const toggle = () => {
    setOwn(!open);
    onOpenChange?.(!open);
  };
  return (
    <div className={cn('flex flex-col', className)}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={toggle}
        className={cn(
          'group flex items-center text-left transition-colors duration-150',
          quiet
            ? '-mx-1 min-h-7 gap-1 self-start rounded-md px-1 text-[13px] text-ink2 hover:text-ink pointer-coarse:min-h-10'
            : '-mx-2 min-h-10 gap-2 rounded-control px-2 hover:bg-hover',
        )}
      >
        <ChevronDown
          className={cn(
            'shrink-0 text-ink3 transition-transform duration-200 ease-out',
            quiet ? 'size-3.5' : 'size-4',
            !open && '-rotate-90',
          )}
          aria-hidden
        />
        <span className={quiet ? undefined : 'text-sm font-medium'}>{title}</span>
        {summary && !open && (
          <span className="min-w-0 flex-1 truncate text-right text-[13px] text-ink3">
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

const NOTICE: Record<'info' | 'warn' | 'bad', { box: string; icon: typeof Info }> = {
  info: { box: 'border-line2 bg-panel', icon: Info },
  warn: { box: 'border-warn/35 bg-warn/8', icon: TriangleAlert },
  bad: { box: 'border-bad/35 bg-bad/8', icon: CircleAlert },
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
      className={cn('flex items-start gap-3 rounded-card border p-3', n.box, className)}
    >
      <n.icon
        className={cn(
          'mt-0.5 size-4 shrink-0',
          tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : 'text-ink3',
        )}
        aria-hidden
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {title && <div className="text-sm font-medium">{title}</div>}
        {children && <div className="prose-lite text-[13px] text-ink2">{children}</div>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
  );
}

/** A key on the keyboard, where a shortcut is named. */
export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="measured inline-flex h-5 min-w-5 items-center justify-center rounded border border-line2 bg-panel px-1 text-xs text-ink2">
      {children}
    </kbd>
  );
}
