import { Dialog as Layer, DialogBackdrop, DialogContent, DialogTitle } from '@ui-sdk/react/dialog';
import { MoreHorizontal, X } from 'lucide-react';
import { useRef, type ReactNode } from 'react';
import { GlassCard } from '@/components/liquid-glass';
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogFooter,
  GlassDialogTitle,
} from '@/components/liquid-glass/glass-dialog';
import { Menu as MenuRoot } from '@ui-sdk/react/menu';
import { GlassMenuItem } from '@/components/liquid-glass/glass-menu';
import { MenuButton, MenuPane } from './popup';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/cn';
import { DIALOG, PANE } from './base/surface';
import { IconButton } from './primitives';

/** What had focus, or the button of the menu it was in: a menu item is gone by the time the layer closes. */
function opener(): HTMLElement | null {
  const at = document.activeElement as HTMLElement | null;
  const by = at?.closest('[role="menu"]')?.getAttribute('aria-labelledby');
  return by ? document.getElementById(by) : at;
}

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]';

/**
 * What every layer over the page does beyond what the kit gives it. The layers here are opened by state, not by a
 * trigger, so focus is handed back to whatever had it, and `data-autofocus` names what gets it first.
 */
export function useLayer() {
  const before = useRef<HTMLElement | null>(null);
  const pane = useRef<HTMLDivElement | null>(null);
  return {
    ref: pane,
    initialFocus: () => {
      const root = pane.current;
      if (!root?.contains(document.activeElement)) before.current = opener();
      return (
        root?.querySelector<HTMLElement>('[data-autofocus]') ??
        root?.querySelector<HTMLElement>(FOCUSABLE) ??
        root
      );
    },
    finalFocus: () => (before.current?.isConnected ? before.current : null),
  };
}

/** Closes a layer, unless what was pressed is a toast: that is not a press outside. */
const closes =
  (onClose: () => void) =>
  (open: boolean, details?: { event?: unknown }): void => {
    const target = (details?.event as Event | undefined)?.target;
    if (open || (target instanceof Element && target.closest('[data-toasts]'))) return;
    onClose();
  };

const DIM = 'fixed inset-0 m-0 size-auto animate-fade border-0 bg-black/30 p-0';

/**
 * A question or a short task over the page. Use it for what must be answered before going on; anything longer is a page.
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
  const layer = useLayer();
  return (
    <GlassDialog open={open} onOpenChange={closes(onClose)}>
      <GlassDialogContent
        optics={DIALOG}
        {...layer}
        role={role}
        // A form is read and typed into: a heavier pane than an alert's, so the page behind stays out of it.
        tint={0.82}
        className={cn(
          'max-h-[min(calc(100dvh-2rem),48rem)]! text-sm!',
          width === 'sm' && 'w-[min(24rem,calc(100%-2rem))]!',
          width === 'lg' && 'w-[min(42rem,calc(100%-2rem))]!',
        )}
      >
        <GlassDialogTitle className="m-0">{title}</GlassDialogTitle>
        {children && (
          // The negative margin gives the focus rings inside room.
          <div className="scroll-thin -mx-[22px] min-h-0 flex-1 overflow-y-auto px-[22px] py-1 text-ink2">
            {children}
          </div>
        )}
        {footer && (
          <div className="mt-1 mb-2 flex flex-col-reverse gap-2.5 sm:flex-row sm:justify-end">
            {footer}
          </div>
        )}
      </GlassDialogContent>
    </GlassDialog>
  );
}

/** The capsules of the kit's alert. */
const ANSWER =
  'inline-flex min-h-12 cursor-pointer items-center justify-center gap-2 rounded-full px-5 text-[15px] font-semibold outline-none transition-[background-color,scale] duration-150 select-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[#3291FF] active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 motion-reduce:active:scale-100';
const ANSWER_TONE = {
  danger:
    'bg-neutral-900/10 text-[#d70015] hover:bg-neutral-900/15 group-data-[glass-tone=dark]/glass:bg-white/10 group-data-[glass-tone=dark]/glass:text-[#ff6961] group-data-[glass-tone=dark]/glass:hover:bg-white/15',
  primary:
    'bg-[#0088ff] text-white hover:brightness-95 group-data-[glass-tone=dark]/glass:bg-[#0091ff]',
};

/**
 * The one way the app asks "are you sure". The title names the thing, the body says what happens, and the button
 * repeats the verb ("Remove credential"), never "OK" or "Yes". Focus starts on Cancel. It is the kit's alert.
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
  const layer = useLayer();
  return (
    <GlassDialog alert open={open} onOpenChange={(v) => !v && onCancel()}>
      <GlassDialogContent optics={DIALOG} {...layer} className="w-[min(23rem,calc(100%-2rem))]!">
        <GlassDialogTitle className="m-0">{title}</GlassDialogTitle>
        {children && (
          <div className="scroll-thin -mt-2.5 min-h-0 overflow-y-auto leading-5 text-pretty opacity-75">
            {children}
          </div>
        )}
        <GlassDialogFooter>
          <button
            type="button"
            data-autofocus
            data-glass-pick=""
            onClick={onCancel}
            className={cn(ANSWER, 'bg-current/10 hover:bg-current/15')}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            data-glass-pick=""
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={onConfirm}
            className={cn(ANSWER, ANSWER_TONE[tone])}
          >
            {confirmLabel}
          </button>
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  );
}

/** A pane of glass over the page that is not shaped like a dialog: the jump pane, the preview of a picture. */
export function Pane({
  title,
  onClose,
  className,
  children,
}: {
  /** Said, not shown. */
  title: string;
  onClose: () => void;
  className?: string;
  children: ReactNode;
}) {
  const layer = useLayer();
  return (
    <Layer open onOpenChange={closes(onClose)}>
      <DialogBackdrop data-glass-skip="" className={DIM} />
      <DialogContent
        {...layer}
        data-glass-skip=""
        render={
          <GlassCard
            {...PANE}
            className={cn(
              'group/glass fixed inset-0 m-auto flex h-fit max-h-[calc(100dvh-2rem)] w-[min(36rem,calc(100%-2rem))] animate-pop flex-col overflow-visible! rounded-[28px] outline-none',
              className,
            )}
          />
        }
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        {children}
      </DialogContent>
    </Layer>
  );
}

/**
 * A panel beside the page: from the bottom on a phone, from the side on anything wider. It holds a screen's worth of
 * reading, so it is a plain panel and not glass; it floats off the edge of the window, as the sidebar does.
 */
export function SidePanel({
  title,
  onClose,
  side = 'right',
  bare,
  className,
  children,
}: {
  title: string;
  onClose: () => void;
  side?: 'left' | 'right';
  /** The title is only said, not shown, because the content has its own head. */
  bare?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const layer = useLayer();
  const phone = useIsMobile();
  return (
    <Layer open onOpenChange={closes(onClose)}>
      <DialogBackdrop data-glass-skip="" className={DIM} />
      <DialogContent
        {...layer}
        className={cn(
          'fixed m-0 flex flex-col overflow-hidden border border-line bg-solid/72 p-0 text-ink shadow-pop backdrop-blur-2xl backdrop-saturate-150 outline-none',
          phone
            ? 'inset-x-2 top-auto bottom-2 max-h-[88dvh] w-auto max-w-none animate-sheet rounded-[32px] pb-[var(--safe-b)]'
            : 'inset-y-2 h-auto max-h-none w-[calc(100%-1rem)] max-w-sm rounded-[28px]',
          !phone && side === 'right' && 'right-2 left-auto animate-panel',
          !phone && side === 'left' && 'right-auto left-2 animate-drawer',
          className,
        )}
      >
        {bare ? (
          <DialogTitle className="sr-only">{title}</DialogTitle>
        ) : (
          <div className="flex shrink-0 items-center gap-2 border-b border-line py-2.5 pr-2.5 pl-5">
            <DialogTitle className="m-0 min-w-0 flex-1 truncate text-base font-semibold">
              {title}
            </DialogTitle>
            <IconButton label="Close" onClick={onClose} data-autofocus>
              <X />
            </IconButton>
          </div>
        )}
        {children}
      </DialogContent>
    </Layer>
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
  if (items.length === 0) return null;
  return (
    // Not modal: an item often opens a dialog, and two modal layers would fight over the page.
    <MenuRoot modal={false}>
      <MenuButton aria-label={label} title={label} className="size-9 px-0 pointer-coarse:size-11">
        <MoreHorizontal aria-hidden />
      </MenuButton>
      <MenuPane align={align}>
        {items.map((i) => (
          <GlassMenuItem
            key={i.label}
            destructive={i.danger ?? false}
            disabled={i.disabled ?? false}
            onSelect={() => i.onSelect()}
            className="data-[destructive]:text-bad! pointer-coarse:h-11!"
          >
            {i.icon}
            {i.label}
          </GlassMenuItem>
        ))}
      </MenuPane>
    </MenuRoot>
  );
}
