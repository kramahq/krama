import type { StudioChange } from '@kramahq/contract';
import { useState, type ReactNode } from 'react';
import type { StudioChanges } from '@/api/studio';
import { Dialog } from '@/components/ui/overlay';
import { Button, Notice } from '@/components/ui/primitives';
import { studioFieldErrors } from '@/lib/studio';

export type Errors = { fields: Record<string, string>; other?: string };
export const noErrors: Errors = { fields: {} };
export function errorsOf(e: unknown): Errors {
  const r = studioFieldErrors(e);
  return { fields: r.fields, ...(r.other ? { other: r.other } : {}) };
}

/** A dialog with a form, a main button and Cancel; it waits for the change and shows the server's refusal. */
export function FormDialog({
  title,
  action,
  busy,
  onClose,
  onSubmit,
  error,
  children,
}: {
  title: string;
  action: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: () => void;
  error: string | undefined;
  children: ReactNode;
}) {
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title={title}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={onSubmit}>
            {action}
          </Button>
        </>
      }
    >
      <form
        noValidate
        className="flex flex-col gap-4 pb-2"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        {error && <Notice tone="bad">{error}</Notice>}
        {children}
        {/* The button people see is in the footer, outside the form: without one in here, Enter does nothing. */}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/** Sends one change from a dialog: busy while it goes, errors kept for the form, `done` after it is saved. */
export function useDialogSend(changes: StudioChanges) {
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Errors>(noErrors);
  const run = async (c: StudioChange | StudioChange[], done: () => void) => {
    if (busy) return;
    setBusy(true);
    setErrors(noErrors);
    try {
      await changes.send(c);
      done();
    } catch (e) {
      setErrors(errorsOf(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, errors, run };
}
