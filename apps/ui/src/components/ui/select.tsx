import {
  Select as Root,
  SelectContent,
  SelectItem,
  SelectList,
  SelectTrigger,
  SelectValue,
} from '@ui-sdk/react/select';
import {
  Children,
  Fragment,
  isValidElement,
  type AriaAttributes,
  type CSSProperties,
  type FocusEventHandler,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  GlassPopupAnchor,
  GlassPopupSurface,
  useGlassPopup,
} from '@/components/liquid-glass/glass-popup';
import { cn } from '@/lib/cn';

interface OptionProps {
  value?: string;
  disabled?: boolean;
  children?: ReactNode;
}
interface Item {
  value: string;
  label: string;
  disabled: boolean;
}

/** The words of an option. An option is text only, as in a native one. */
function words(node: ReactNode): string {
  return Children.toArray(node)
    .map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : ''))
    .join('');
}

function read(children: ReactNode): Item[] {
  return Children.toArray(children).flatMap((c): Item[] => {
    if (!isValidElement(c)) return [];
    if (c.type === Fragment) return read((c as ReactElement<OptionProps>).props.children);
    const p = (c as ReactElement<OptionProps>).props;
    const label = words(p.children);
    return [{ value: p.value ?? label, label, disabled: p.disabled ?? false }];
  });
}

/**
 * The kit's select (GlassSelect), written like a native one: `<option>` children and an `onChange` that carries
 * `target.value`. It is the same trigger, list and motion; GlassSelect itself always brings a label above it, and here
 * the label belongs to the form. `data-value` on the trigger and the options is the plain value.
 */
export function Select({
  value: given,
  onChange,
  children,
  className,
  disabled,
  ...rest
}: AriaAttributes & {
  id?: string;
  value: string | undefined;
  onChange: (e: { target: { value: string } }) => void;
  onBlur?: FocusEventHandler<HTMLButtonElement> | undefined;
  children: ReactNode;
  className?: string;
  disabled?: boolean | undefined;
}) {
  const popup = useGlassPopup({ matchWidth: true });
  const value = given ?? '';
  const items = read(children);
  const chosen = items.find((i) => i.value === value);
  return (
    <Root
      value={value}
      onValueChange={(next: unknown) => {
        if (typeof next === 'string' && next !== value) onChange({ target: { value: next } });
      }}
      disabled={disabled}
    >
      <SelectTrigger
        data-glass-host=""
        data-value={value}
        className={cn(
          'inline-flex h-10 max-w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-full border border-black/10 bg-white/60 pr-3.5 pl-4 text-sm font-medium text-neutral-900 outline-none select-none focus-visible:ring-2 focus-visible:ring-[#3291FF] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/15 dark:bg-white/10 dark:text-white pointer-coarse:h-11 data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900',
          className,
        )}
        {...rest}
      >
        <GlassPopupAnchor popup={popup} />
        <SelectValue className="min-w-0 truncate">{chosen?.label ?? ''}</SelectValue>
        <svg
          aria-hidden
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="size-4 shrink-0 opacity-60"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </SelectTrigger>
      <SelectContent
        data-glass-popup=""
        data-glass-skip=""
        sideOffset={12}
        className="rounded-3xl p-1.5 text-sm text-neutral-900 outline-none data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900"
      >
        <GlassPopupSurface popup={popup} />
        <SelectList className="scroll-thin max-h-72 overflow-y-auto rounded-[18px] outline-none">
          {items.map((i, n) => (
            <SelectItem
              key={i.value}
              value={i.value}
              label={i.label}
              data-value={i.value}
              disabled={i.disabled}
              style={{ '--glass-i': n } as CSSProperties}
              className="relative flex min-h-10 cursor-pointer items-center rounded-2xl px-3.5 py-2 font-medium outline-none select-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40 data-[highlighted]:bg-black/8 data-[selected]:font-semibold dark:data-[highlighted]:bg-white/12 pointer-coarse:min-h-11"
            >
              {i.label}
            </SelectItem>
          ))}
        </SelectList>
      </SelectContent>
    </Root>
  );
}
