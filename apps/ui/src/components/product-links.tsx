import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';

export const SITE = 'https://krama.allsrc.dev';
export const REPOSITORY = 'https://github.com/kramahq/krama';

const LINKS = [
  { label: 'krama.allsrc.dev', href: SITE },
  { label: 'GitHub', href: REPOSITORY },
] as const;

/** How a quiet link outside the app looks, wherever one stands among others. */
export const QUIET_LINK =
  'rounded underline underline-offset-4 opacity-75 transition-opacity duration-150 hover:opacity-100 pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center';

/** Where to read about Krama: its site and its source. `children` are links of the app itself, before them. */
export function ProductLinks({
  className,
  children,
}: {
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={cn('flex flex-wrap gap-x-4 gap-y-1 text-[13px]', className)}>
      {children}
      {LINKS.map((l) => (
        <a key={l.href} href={l.href} target="_blank" rel="noopener" className={QUIET_LINK}>
          {l.label}
        </a>
      ))}
    </div>
  );
}
