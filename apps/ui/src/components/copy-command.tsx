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
    <div className="flex items-stretch gap-2 rounded-card border border-line2 bg-panel p-2">
      <code
        aria-label={label}
        className="min-w-0 flex-1 self-center overflow-x-auto px-2 py-1.5 font-mono text-[13px] whitespace-nowrap select-all"
      >
        {command}
      </code>
      <Button variant="primary" onClick={() => void copy()} aria-label={`Copy: ${label}`}>
        {copied ? (
          <Check className="size-4" aria-hidden />
        ) : (
          <Copy className="size-4" aria-hidden />
        )}
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}
