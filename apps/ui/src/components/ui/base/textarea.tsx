import type { ComponentProps } from 'react';
import { cn } from '@/lib/cn';
import { field } from './input';

export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      className={cn(
        field,
        'field-sizing-content flex min-h-20 resize-y rounded-[20px] px-4 py-2.5 text-base leading-normal md:text-sm',
        className,
      )}
      {...props}
    />
  );
}
