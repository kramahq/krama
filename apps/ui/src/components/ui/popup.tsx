import { MenuContent, MenuTrigger } from '@ui-sdk/react/menu';
import { PopoverContent, PopoverTrigger } from '@ui-sdk/react/popover';
import type { ComponentProps, ElementType, ReactNode } from 'react';
import { GlassLayer } from '@/components/liquid-glass';
import { cn } from '@/lib/cn';

/*
 * What opens from a button: menus, the lists of a select, the account panel. The behaviour is UI SDK's, as in the kit,
 * but the surface is frosted by the browser and not drawn by the kit: its popup surfaces need the shader that a browser
 * on Windows takes some 25 seconds to prepare on a first visit, with the page frozen.
 */

/** A pane that opens over the page. It grows out of its button and is gone at once. */
export const POPUP =
  'rounded-3xl border border-(--rim) bg-solid/75 p-1.5 text-sm text-ink shadow-pop outline-none backdrop-blur-2xl backdrop-saturate-150 [transform-origin:var(--transform-origin)] transition-[opacity,scale] duration-150 ease-out data-[starting-style]:scale-95 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 data-[ending-style]:duration-100 motion-reduce:scale-100!';

/** The button it opens from: the kit's glass, as a secondary `Button`. */
const OPENER =
  'inline-flex h-10 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-full border border-black/10 bg-white/60 px-4 text-sm font-semibold whitespace-nowrap text-neutral-900 outline-none select-none focus-visible:ring-2 focus-visible:ring-[#3291FF] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/15 dark:bg-white/10 dark:text-white data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900 [&_svg]:size-4 [&_svg]:shrink-0';

type Plain<T extends ElementType> = Omit<ComponentProps<T>, 'children' | 'className' | 'render'> & {
  children?: ReactNode;
  className?: string;
};

export function MenuButton({ className, children, ...rest }: Plain<typeof MenuTrigger>) {
  return (
    <MenuTrigger data-glass-host="" className={cn(OPENER, className)} {...rest}>
      <GlassLayer />
      {children}
    </MenuTrigger>
  );
}

export function MenuPane({ className, ...rest }: Plain<typeof MenuContent>) {
  return (
    <MenuContent
      data-glass-skip=""
      align="start"
      sideOffset={8}
      className={cn(POPUP, 'flex min-w-48 flex-col', className)}
      {...rest}
    />
  );
}

export function PopoverButton({ className, children, ...rest }: Plain<typeof PopoverTrigger>) {
  return (
    <PopoverTrigger data-glass-host="" className={cn(OPENER, className)} {...rest}>
      <GlassLayer />
      {children}
    </PopoverTrigger>
  );
}

export function PopoverPane({ className, ...rest }: Plain<typeof PopoverContent>) {
  return (
    <PopoverContent
      data-glass-skip=""
      sideOffset={10}
      className={cn(POPUP, 'max-w-[calc(100vw-1rem)] p-4', className)}
      {...rest}
    />
  );
}
