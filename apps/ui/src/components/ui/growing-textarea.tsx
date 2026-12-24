import { Textarea } from '@/components/ui/base/textarea';
import { useLayoutEffect, useRef, type Ref, type TextareaHTMLAttributes } from 'react';
import { cn } from '@/lib/cn';

/**
 * A `<Textarea>` as tall as its text, never shorter than `minRows`. It is styled like every other control (styles.css);
 * its height is measured from `scrollHeight` whenever the text changes, and it never animates.
 */
export function GrowingTextarea({
  minRows = 2,
  className,
  value,
  ref,
  onInput,
  ...rest
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'rows'> & {
  minRows?: number;
  value: string;
  ref?: Ref<HTMLTextAreaElement>;
}) {
  const own = useRef<HTMLTextAreaElement>(null);
  const fit = () => {
    const el = own.current;
    if (!el) return;
    // Back to the rows it is given, then as tall as what it holds: the page does not jump while the text shrinks.
    el.style.height = 'auto';
    const border = el.offsetHeight - el.clientHeight;
    if (el.scrollHeight > el.clientHeight) el.style.height = `${el.scrollHeight + border}px`;
  };
  useLayoutEffect(fit, [value]);
  // A change of width (a phone turned, a pane resized) changes how many lines the text takes.
  useLayoutEffect(() => {
    const el = own.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth;
        fit();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <Textarea
      ref={(el) => {
        own.current = el;
        if (typeof ref === 'function') ref(el);
        else if (ref) ref.current = el;
      }}
      rows={minRows}
      value={value}
      onInput={(e) => {
        fit();
        onInput?.(e);
      }}
      className={cn('w-full resize-none overflow-hidden', className)}
      {...rest}
    />
  );
}
