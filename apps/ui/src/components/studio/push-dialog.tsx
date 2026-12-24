import { Input } from '@/components/ui/base/input';
import type { StudioOptions, StudioPack } from '@kramahq/contract';
import { useId, useState } from 'react';
import { usePushStudioPack, useSetStudioRemote, type StudioPushResult } from '@/api/studio';
import { Dialog } from '@/components/ui/overlay';
import { Button, Field, Notice } from '@/components/ui/primitives';
import { pushWords, refWords } from '@/lib/studio';

export interface PushDialogProps {
  open: boolean;
  onClose: () => void;
  /** The pack's name. */
  name: string;
  /** Its state (`new` cannot be pushed) and where it was pushed before (`remote.url`). */
  pack: StudioPack;
  /** `may.publish`: without it the menu does not offer this dialog at all. */
  options: StudioOptions;
}

/** "Push to a git remote" (UI-SPEC 5.5): sends the published versions to a git repository. */
export function PushDialog(props: PushDialogProps) {
  // Each opening starts afresh: from where the pack is pushed to now, with no old result.
  if (!props.open || !props.options.may.publish) return null;
  return <OpenPushDialog {...props} />;
}

function OpenPushDialog({ open, onClose, name, pack }: PushDialogProps) {
  const id = useId();
  const [url, setUrl] = useState(pack.remote?.url ?? '');
  const [left, setLeft] = useState(false);
  const [result, setResult] = useState<StudioPushResult>();
  const [failed, setFailed] = useState<string>();
  const setRemote = useSetStudioRemote(name);
  const push = usePushStudioPack(name);

  const busy = setRemote.isPending || push.isPending;
  const unpublished = pack.state === 'new';
  const address = url.trim();
  const missing = address === '';

  const send = async () => {
    setLeft(true);
    if (missing || unpublished) return;
    setResult(undefined);
    setFailed(undefined);
    try {
      if (address !== pack.remote?.url) await setRemote.mutateAsync(address);
      setResult(await push.mutateAsync());
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    }
  };

  const done = result ? pushWords(result) : undefined;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Push to a git remote"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {result && !result.rejected.length ? 'Close' : 'Cancel'}
          </Button>
          <Button variant="primary" busy={busy} disabled={unpublished} onClick={() => void send()}>
            Push
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4 pb-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <p className="m-0 text-sm">
          Sends the published versions to a git repository, so other people can install the pack
          from it. Work in progress is not sent.
        </p>
        <Field
          label="Repository address"
          htmlFor={`${id}-url`}
          hint="An https or ssh address this instance can write to. It uses the git credentials of the machine Krama runs on."
          error={left && missing ? 'Type the address of the repository' : undefined}
        >
          <Input
            id={`${id}-url`}
            className="measured w-full"
            value={url}
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="https://github.com/acme/packs.git"
            onChange={(e) => setUrl(e.target.value)}
            onBlur={() => setLeft(true)}
          />
        </Field>
        {unpublished && <p className="m-0 text-[13px] text-ink3">Nothing is published yet.</p>}
        {done && (
          <Notice tone="info" title={done}>
            {result && result.upToDate.length > 0 && result.pushed.length > 0
              ? `Already there: ${result.upToDate.map(refWords).join(', ')}.`
              : undefined}
          </Notice>
        )}
        {result && result.rejected.length > 0 && (
          <Notice tone="bad" title="The repository refused some of it">
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {result.rejected.map((r) => (
                <li key={r.ref}>
                  {refWords(r.ref)}: <span className="measured break-words">{r.reason}</span>
                </li>
              ))}
            </ul>
            {result.pushed.length > 0 && (
              <p className="m-0 pt-1">Pushed: {result.pushed.map(refWords).join(', ')}.</p>
            )}
          </Notice>
        )}
        {failed && (
          <Notice tone="bad" title="Nothing was pushed">
            {/* The sentence is ours; what follows its colon is git's own reason, as git said it. */}
            {failed.indexOf(': ') > 0 ? (
              <>
                <span className="block">{failed.slice(0, failed.indexOf(': '))}.</span>
                <span className="measured mt-1 block text-xs break-words whitespace-pre-wrap">
                  {failed.slice(failed.indexOf(': ') + 2)}
                </span>
              </>
            ) : (
              <span className="break-words">{failed}</span>
            )}
          </Notice>
        )}
      </form>
    </Dialog>
  );
}
