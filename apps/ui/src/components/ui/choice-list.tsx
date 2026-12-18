import { Check } from 'lucide-react';
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '@/lib/cn';

export interface Choice<T extends string> {
  value: T;
  title: ReactNode;
  /** One line under the title. */
  help?: ReactNode;
  /** A small mark before the title. */
  icon?: ReactNode;
  disabled?: boolean;
}

/**
 * A radio group drawn as large rows a finger can hit: a title, one line of help, and a check on the chosen one.
 * Arrow keys move between rows, Space or Enter chooses; one row is in the tab order (the chosen one).
 */
export function ChoiceList<T extends string>({
  value,
  onChange,
  options,
  label,
  className,
}: {
  value: T | undefined;
  onChange: (v: T) => void;
  options: readonly Choice<T>[];
  /** The group's name for a screen reader, when no visible legend names it. */
  label?: string;
  className?: string;
}) {
  const list = useRef<HTMLDivElement>(null);
  const enabled = options.filter((o) => !o.disabled);
  const [focus, setFocus] = useState<T | undefined>(undefined);
  const tabbable = enabled.some((o) => o.value === value) ? value : enabled[0]?.value;
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step =
      e.key === 'ArrowDown' || e.key === 'ArrowRight'
        ? 1
        : e.key === 'ArrowUp' || e.key === 'ArrowLeft'
          ? -1
          : 0;
    if (step === 0 || enabled.length === 0) return;
    e.preventDefault();
    const at = Math.max(
      0,
      enabled.findIndex((o) => o.value === (focus ?? value)),
    );
    const next = enabled[(at + step + enabled.length) % enabled.length]!;
    setFocus(next.value);
    list.current?.querySelector<HTMLElement>(`[data-value="${CSS.escape(next.value)}"]`)?.focus();
  };
  return (
    <div
      ref={list}
      role="radiogroup"
      aria-label={label}
      onKeyDown={onKey}
      className={cn('flex flex-col gap-2', className)}
    >
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            data-value={o.value}
            disabled={o.disabled}
            tabIndex={o.value === tabbable ? 0 : -1}
            onFocus={() => setFocus(o.value)}
            onClick={() => onChange(o.value)}
            className={cn(
              'flex min-h-14 w-full gap-3 rounded-control border px-3 py-2.5 text-left transition-colors duration-150 disabled:pointer-events-none disabled:opacity-50',
              o.help ? 'items-start' : 'items-center',
              on ? 'border-ink bg-hover' : 'border-line2 bg-raised hover:bg-hover',
            )}
          >
            {o.icon && (
              <span className="mt-0.5 grid size-5 shrink-0 place-items-center text-ink2 [&_svg]:size-4">
                {o.icon}
              </span>
            )}
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-sm font-medium text-ink">{o.title}</span>
              {o.help && <span className="line-clamp-2 text-[13px] text-ink2">{o.help}</span>}
            </span>
            <span
              aria-hidden
              className={cn(
                'mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border transition-colors duration-150',
                on ? 'border-ink bg-ink text-bg' : 'border-line2 text-transparent',
              )}
            >
              <Check className="size-3" strokeWidth={3} />
            </span>
          </button>
        );
      })}
    </div>
  );
}
