import { useId, type ReactNode } from 'react';
import { RadioGroup } from 'radix-ui';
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
 * A radio group with each choice a row a finger can hit: a title and one line of help. The chosen row is blue. Arrow keys move the choice; the group is one stop in the tab order.
 */
export function ChoiceList<T extends string>({
  value,
  onChange,
  options,
  label,
  disabled,
  full,
  className,
}: {
  value: T | undefined;
  onChange: (v: T) => void;
  options: readonly Choice<T>[];
  /** The group's name for a screen reader, when no visible legend names it. */
  label?: string;
  disabled?: boolean;
  /** Show all of the help, for a choice that must be read whole before it is made. */
  full?: boolean;
  className?: string;
}) {
  const id = useId();
  return (
    <RadioGroup.Root
      value={value ?? ''}
      onValueChange={(v) => onChange(v as T)}
      aria-label={label}
      disabled={disabled ?? false}
      className={cn('grid gap-2.5', className)}
    >
      {options.map((o, n) => {
        const on = o.value === value;
        const off = disabled || o.disabled;
        return (
          <label
            key={o.value}
            className={cn(
              'flex min-h-14 w-full min-w-0 gap-3 px-4 py-3 rounded-card border text-left transition-colors duration-150',
              o.help ? 'items-start' : 'items-center',
              on ? 'border-accent bg-accent/12' : 'border-(--rim) bg-raised hover:bg-solid/70',
              off ? 'cursor-default opacity-50' : 'cursor-pointer',
            )}
          >
            <RadioGroup.Item
              className="mt-0.5 grid size-5 shrink-0 cursor-pointer place-items-center rounded-full border border-field bg-solid outline-none focus-visible:ring-2 focus-visible:ring-[#3291FF] focus-visible:ring-offset-2 data-[state=checked]:border-transparent data-[state=checked]:bg-[#007AFF] dark:data-[state=checked]:bg-[#0A84FF]"
              value={o.value}
              disabled={o.disabled ?? false}
              aria-labelledby={`${id}-${n}`}
              {...(o.help ? { 'aria-describedby': `${id}-${n}-help` } : {})}
            >
              <RadioGroup.Indicator className="size-2 animate-pop rounded-full bg-white" />
            </RadioGroup.Item>
            {o.icon && (
              <span className="mt-0.5 grid size-5 shrink-0 place-items-center text-ink2 [&_svg]:size-4">
                {o.icon}
              </span>
            )}
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span id={`${id}-${n}`} className="text-sm font-medium text-ink">
                {o.title}
              </span>
              {o.help && (
                <span
                  id={`${id}-${n}-help`}
                  className={cn('text-[13px] text-ink2', !full && 'line-clamp-2')}
                >
                  {o.help}
                </span>
              )}
            </span>
          </label>
        );
      })}
    </RadioGroup.Root>
  );
}
