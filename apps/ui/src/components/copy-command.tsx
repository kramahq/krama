import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/primitives';

/** A command in a box with one button that copies it. Selecting the text by hand works too. */
export function CopyCommand({ command, label }: { command: string; label: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard (an insecure page): the text stays selectable.
    }
  }
  return (
    <div className="flex items-stretch gap-2">
      <code
        aria-label={label}
        className="measured scroll-thin min-w-0 flex-1 overflow-x-auto rounded-control bg-sunk px-3 py-2.5 text-[13px] whitespace-nowrap select-all"
      >
        {command}
      </code>
      <Button onClick={() => void copy()} aria-label={`Copy: ${label}`} className="h-auto">
        {copied ? (
          <Check className="size-4 text-ok" aria-hidden />
        ) : (
          <Copy className="size-4" aria-hidden />
        )}
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}
