import { Search } from 'lucide-react';
import type { ComponentProps } from 'react';
import { GlassInput } from '@/components/liquid-glass/glass-input';
import { cn } from '@/lib/cn';

/** The look of a field: the capsule Liquid Glass draws its own fields as, without the glass, so a long form stays calm. */
export const field =
  'w-full min-w-0 border border-field bg-raised font-medium text-ink outline-none transition-[border-color,box-shadow] duration-150 placeholder:font-normal placeholder:text-ink3 focus-visible:border-focus focus-visible:ring-3 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-40 aria-invalid:border-bad aria-invalid:ring-bad/20';

/**
 * One line of text. A field that searches (`type="search"`) is the kit's glass field, with the droplet that clears it:
 * there is one on a screen, over a list. Every other field is plain.
 */
export function Input({ className, type, ...props }: ComponentProps<'input'>) {
  if (type === 'search') {
    return (
      <GlassInput
        type="search"
        className="w-full"
        start={<Search aria-hidden />}
        inputClassName="[&::-webkit-search-cancel-button]:hidden"
        {...(props as object)}
      />
    );
  }
  return (
    <input
      type={type}
      className={cn(
        field,
        'h-10 rounded-full px-4 text-base file:mr-3 file:border-0 file:bg-transparent file:text-sm file:font-semibold md:text-sm pointer-coarse:h-11',
        className,
      )}
      {...props}
    />
  );
}
