import { Command as Primitive } from 'cmdk';
import { SearchIcon } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/cn';

/** A field and the list it narrows (cmdk). It has no surface of its own: the pane it lies in is the glass. */
export function Command({ className, ...props }: ComponentProps<typeof Primitive>) {
  return <Primitive className={cn('flex min-h-0 w-full flex-col', className)} {...props} />;
}

export function CommandInput({ className, ...props }: ComponentProps<typeof Primitive.Input>) {
  return (
    <div className="flex h-14 shrink-0 items-center gap-3 border-b border-current/10 px-5">
      <SearchIcon className="size-5 shrink-0 opacity-60" aria-hidden />
      <Primitive.Input
        className={cn(
          'h-full min-w-0 flex-1 bg-transparent text-[17px] font-medium outline-none placeholder:font-normal placeholder:text-current/60',
          className,
        )}
        {...props}
      />
    </div>
  );
}

export function CommandList({ className, ...props }: ComponentProps<typeof Primitive.List>) {
  return (
    <Primitive.List className={cn('overflow-x-hidden overflow-y-auto', className)} {...props} />
  );
}

export function CommandEmpty({ className, ...props }: ComponentProps<typeof Primitive.Empty>) {
  return <Primitive.Empty className={cn('py-6 text-center text-sm', className)} {...props} />;
}

export function CommandItem({ className, ...props }: ComponentProps<typeof Primitive.Item>) {
  return (
    <Primitive.Item
      className={cn(
        'relative flex cursor-pointer items-center gap-3 rounded-2xl px-3.5 text-[15px] font-medium outline-none select-none data-[selected=true]:bg-current/10 [&_svg]:size-4 [&_svg]:shrink-0',
        className,
      )}
      {...props}
    />
  );
}
