import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/base/textarea';
import type { StudioDocument } from '@kramahq/contract';
import { useId, useState } from 'react';
import type { StudioChanges } from '@/api/studio';
import { ConfirmDialog, Dialog } from '@/components/ui/overlay';
import { Button, Field, Notice } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { agentOf, capitalise, possibleCallers, roleOf, studioFieldErrors } from '@/lib/studio';

/** The longest hint a connection takes (the contract's limit). */
const HINT_MAX = 500;

export interface ConnectionDialogProps {
  open: boolean;
  onClose: () => void;
  /** The draft: the roles to name, the current hint, and who could call `agent` without a loop. */
  document: StudioDocument;
  /** The pack's change queue; the dialog awaits `send` to show the server's errors. */
  changes: StudioChanges;
  /** The agent that is called. */
  agent: string;
  /**
   * The agent that calls it: the connection is edited (its hint, or stopping it). Absent: "add" mode, where the person
   * chooses who calls `agent` ("Choose who calls it", "Let another agent call it").
   */
  caller?: string;
}

/** "When should <caller> call <agent>?" (UI-SPEC 5.1.1), and the same dialog in "add" mode. */
export function ConnectionDialog(props: ConnectionDialogProps) {
  const { open, onClose, document, agent, caller } = props;
  const title = caller
    ? `When should ${roleOf(document.outline, caller)} call ${roleOf(document.outline, agent)}?`
    : `Who should call ${roleOf(document.outline, agent)}?`;
  if (!open) return null;
  // A new body each time it opens, so it starts from what the draft holds.
  return <Body key={`${caller ?? ''}>${agent}`} {...props} title={title} onClose={onClose} />;
}

function Body({
  onClose,
  document,
  changes,
  agent,
  caller,
  title,
}: ConnectionDialogProps & { title: string }) {
  const id = useId();
  const toast = useToast();
  const outline = document.outline;
  const callers = caller ? [] : possibleCallers(outline, agent);
  const [chosen, setChosen] = useState<string>(caller ?? callers[0]?.id ?? '');
  const current = caller
    ? (agentOf(outline, caller)?.calls.find((c) => c.agent === agent)?.hint ?? '')
    : '';
  const [hint, setHint] = useState(current);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ fields: Record<string, string>; other?: string }>({
    fields: {},
  });
  const [stopping, setStopping] = useState(false);
  const agentRole = roleOf(outline, agent);
  const callerRole = roleOf(outline, chosen);

  async function save() {
    if (busy || !chosen) return;
    setBusy(true);
    setErrors({ fields: {} });
    try {
      await changes.send(
        caller
          ? { op: 'setHint', caller, agent, hint: hint.trim() }
          : {
              op: 'connect',
              caller: chosen,
              agent,
              ...(hint.trim() ? { hint: hint.trim() } : {}),
            },
      );
      if (!caller) toast.ok(`${capitalise(callerRole)} can now call ${agentRole}`);
      onClose();
    } catch (e) {
      const r = studioFieldErrors(e);
      setErrors({ fields: r.fields, ...(r.other ? { other: r.other } : {}) });
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    if (!caller) return;
    setBusy(true);
    try {
      await changes.send({ op: 'disconnect', caller, agent });
      toast.ok(`${capitalise(roleOf(outline, caller))} no longer calls ${agentRole}`);
      setStopping(false);
      onClose();
    } catch (e) {
      setStopping(false);
      const r = studioFieldErrors(e);
      setErrors({ fields: r.fields, other: r.other ?? Object.values(r.fields).join(' ') });
    } finally {
      setBusy(false);
    }
  }

  const noneCan = !caller && callers.length === 0;
  const hintError = errors.fields.hint;
  const callerError = errors.fields.caller;

  return (
    <>
      <Dialog
        open={!stopping}
        onClose={() => !busy && onClose()}
        title={title}
        footer={
          <>
            {caller && (
              <Button
                variant="ghost"
                className="text-bad hover:bg-bad/10 hover:text-bad sm:mr-auto"
                disabled={busy}
                onClick={() => setStopping(true)}
              >
                Stop {roleOf(outline, caller)} calling {agentRole}
              </Button>
            )}
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            {!noneCan && (
              <Button variant="primary" busy={busy} onClick={() => void save()}>
                Save
              </Button>
            )}
          </>
        }
      >
        <form
          className="flex flex-col gap-4 pb-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {errors.other && <Notice tone="bad">{errors.other}</Notice>}
          {noneCan ? (
            <p className="m-0 text-sm">
              No agent of this team can call {agentRole}: each one already calls it, or would end up
              calling itself through it.
            </p>
          ) : (
            <>
              {!caller && (
                <Field
                  label="Who calls it"
                  htmlFor={`${id}-caller`}
                  hint="Only agents that would not end up calling themselves are listed."
                  error={callerError}
                >
                  <Select
                    id={`${id}-caller`}
                    value={chosen}
                    onChange={(e) => setChosen(e.target.value)}
                    className="w-full"
                  >
                    {callers.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.role || a.id}
                        {a.lead ? ' (lead)' : ''}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
              <Field
                label={caller ? 'When' : `When should ${callerRole} call it?`}
                htmlFor={`${id}-hint`}
                optional={!caller}
                hint={
                  <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <span>
                      Guidance for {callerRole}: when to use this agent and what to pass. It grants
                      nothing.
                    </span>
                    <span className="measured text-xs">
                      {hint.length} of {HINT_MAX}
                    </span>
                  </span>
                }
                error={hintError}
              >
                <Textarea
                  id={`${id}-hint`}
                  rows={4}
                  maxLength={HINT_MAX}
                  value={hint}
                  data-autofocus
                  onChange={(e) => setHint(e.target.value)}
                  aria-invalid={!!hintError}
                  className="w-full"
                />
              </Field>
            </>
          )}
        </form>
      </Dialog>
      {caller && (
        <ConfirmDialog
          open={stopping}
          title={`Stop ${roleOf(outline, caller)} calling ${agentRole}?`}
          confirmLabel="Stop calling it"
          busy={busy}
          onCancel={() => setStopping(false)}
          onConfirm={() => void stop()}
        >
          <p className="m-0">
            {roleOf(outline, caller)} can no longer call {agentRole}, and the guidance for it is
            removed. {agentRole} stays in the pack.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
