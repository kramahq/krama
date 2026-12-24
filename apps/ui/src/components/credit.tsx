import { cn } from '@/lib/cn';

const LINKS = [
  { label: 'allsrc.dev', href: 'https://www.allsrc.dev/' },
  { label: 'GitHub', href: 'https://github.com/shashikanth-gs' },
  { label: 'LinkedIn', href: 'https://www.linkedin.com/in/shashikanthgs/' },
] as const;

/** Who makes Krama, and where to find them. */
export function Credit({ className }: { className?: string }) {
  return (
    <div className={cn('flex flex-col gap-0.5 text-[13px]', className)}>
      <span>
        Krama is made by <span className="font-semibold">Shashi Kanth G S</span>
      </span>
      <span className="flex flex-wrap gap-x-3">
        {LINKS.map((l) => (
          <a
            key={l.href}
            href={l.href}
            target="_blank"
            rel="noopener"
            className="rounded underline underline-offset-4 opacity-75 transition-opacity duration-150 hover:opacity-100 pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
          >
            {l.label}
          </a>
        ))}
      </span>
    </div>
  );
}
