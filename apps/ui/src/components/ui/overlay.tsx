import { MoreHorizontal, X } from 'lucide-react';
import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/cn';
import { Button, IconButton } from './primitives';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * What every layer over the page does: focus goes into it and stays there, Escape closes it, and when it closes focus
 * returns to what opened it. Put the returned ref on the panel.
 */
export function useModal<T extends HTMLElement>(
  open: boolean,
  onClose: () => void,
): RefObject<T | null> {
  const panel = useRef<T>(null);
  const close = useEffectEvent(onClose);
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    const root = panel.current;
    const first =
      root?.querySelector<HTMLElement>('[data-autofocus]') ??
      root?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? root)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
        return;
      }
      if (e.key !== 'Tab' || !root) return;
      const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (el) => !el.closest('[inert]'),
      );
      if (items.length === 0) return;
      const head = items[0]!;
      const tail = items[items.length - 1]!;
      const at = document.activeElement;
      if (e.shiftKey && (at === head || !root.contains(at))) {
        e.preventDefault();
        tail.focus();
      } else if (!e.shiftKey && (at === tail || !root.contains(at))) {
        e.preventDefault();
        head.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (before?.isConnected) before.focus();
    };
  }, [open]);
  return panel;
}

/**
 * A question or a short task over the page. A sheet from the bottom on a phone, a centred panel on anything wider.
 * Use it for what must be answered before going on; anything longer is a page.
 */
export function Dialog({
  open,
  onClose,
  title,
  children,
  footer,
  width = 'md',
  role = 'dialog',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children?: ReactNode;
  /** The actions, right-aligned. The main one comes last. */
  footer?: ReactNode;
  width?: 'sm' | 'md' | 'lg';
  /** `alertdialog` for a question that must be answered, so a screen reader reads it out at once. */
  role?: 'dialog' | 'alertdialog';
}) {
  const id = useId();
  const panel = useModal<HTMLDivElement>(open, onClose);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6">
      <div className="absolute inset-0 animate-fade bg-scrim" onClick={onClose} aria-hidden />
      <div
        ref={panel}
        role={role}
        aria-modal="true"
        aria-labelledby={id}
        tabIndex={-1}
        className={cn(
          'dialog-panel relative flex max-h-[min(92dvh,48rem)] w-full flex-col rounded-t-2xl border border-line2 bg-raised shadow-pop outline-none sm:rounded-card',
          width === 'sm' ? 'sm:max-w-sm' : width === 'lg' ? 'sm:max-w-2xl' : 'sm:max-w-md',
        )}
      >
        <div className="flex items-start gap-3 px-5 pt-5 pb-1">
          <h2 id={id} className="m-0 flex-1 text-base font-medium">
            {title}
          </h2>
          <IconButton label="Close" onClick={onClose} className="-mt-1 -mr-2">
            <X />
          </IconButton>
        </div>
        {children && (
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-2 text-ink2">
            {children}
          </div>
        )}
        {footer && (
          <div className="flex flex-col-reverse gap-2 px-5 pt-3 pb-[calc(1.25rem+var(--safe-b))] sm:flex-row sm:justify-end sm:pb-5">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

/**
 * The one way the app asks "are you sure". The title names the thing, the body says what happens, and the button
 * repeats the verb ("Remove credential"), never "OK" or "Yes".
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  cancelLabel = 'Cancel',
  tone = 'danger',
  busy,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  children?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: 'danger' | 'primary';
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={title}
      width="sm"
      role="alertdialog"
      footer={
        <>
          <Button onClick={onCancel} data-autofocus>
            {cancelLabel}
          </Button>
          <Button variant={tone} busy={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
    </Dialog>
  );
}

/** A button that opens a panel; closes on Escape and on a click outside. */
export function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return { open, setOpen, ref };
}

/** The panel a popover opens. It rises from the button that opened it. */
export function PopoverPanel({
  children,
  className,
  align = 'start',
  side = 'bottom',
}: {
  children: ReactNode;
  className?: string;
  align?: 'start' | 'end';
  side?: 'bottom' | 'top';
}) {
  return (
    <div
      className={cn(
        'absolute z-40 w-max max-w-[min(20rem,calc(100vw-2rem))] min-w-full animate-pop rounded-card border border-line2 bg-raised p-1 shadow-pop',
        side === 'bottom' ? 'top-full mt-1.5 origin-top' : 'bottom-full mb-1.5 origin-bottom',
        align === 'end' ? 'right-0' : 'left-0',
        className,
      )}
      role="menu"
    >
      {children}
    </div>
  );
}

export interface MenuItem {
  label: string;
  onSelect: () => void;
  icon?: ReactNode;
  /** A destructive action is said in red and comes last. */
  danger?: boolean;
  disabled?: boolean;
}

/** The lesser actions of a row or a page, behind one button, so a row carries one visible action at most. */
export function Menu({
  label,
  items,
  align = 'end',
}: {
  label: string;
  items: readonly MenuItem[];
  align?: 'start' | 'end';
}) {
  const { open, setOpen, ref } = usePopover();
  if (items.length === 0) return null;
  return (
    <div ref={ref} className="relative">
      <IconButton
        label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <MoreHorizontal />
      </IconButton>
      {open && (
        <PopoverPanel align={align} className="min-w-44">
          {items.map((i) => (
            <button
              key={i.label}
              type="button"
              role="menuitem"
              disabled={i.disabled}
              onClick={() => {
                setOpen(false);
                i.onSelect();
              }}
              className={cn(
                'flex min-h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm transition-colors duration-150 hover:bg-hover disabled:pointer-events-none disabled:opacity-50 pointer-coarse:min-h-11 [&_svg]:size-4 [&_svg]:shrink-0',
                i.danger ? 'text-bad' : 'text-ink',
              )}
            >
              {i.icon}
              {i.label}
            </button>
          ))}
        </PopoverPanel>
      )}
    </div>
  );
}
