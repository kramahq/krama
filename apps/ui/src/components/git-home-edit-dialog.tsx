import { Input } from '@/components/ui/base/input';
import { Textarea } from '@/components/ui/base/textarea';
import { ApiError } from '@kramahq/sdk';
import type { EditGitHomeAgent, GitHomeAgent, GitHomeAgentChangeResult } from '@kramahq/contract';
import { Check } from 'lucide-react';
import { useId, useState } from 'react';
import { useEditGitHomeAgent } from '@/api/git-home';
import { GitHomeDiffView } from '@/components/git-home-diff';
import { GitHomePushLine } from '@/components/git-home-push';
import { GrowingTextarea } from '@/components/ui/growing-textarea';
import { Dialog } from '@/components/ui/overlay';
import { Button, Disclosure, Field, Notice } from '@/components/ui/primitives';

const STALE = 'Someone changed this agent since you opened it. Close and open it again.';

const said = (e: unknown) =>
  e instanceof ApiError
    ? e.status === 412
      ? STALE
      : e.message
    : e instanceof Error
      ? e.message
      : 'Something went wrong';

/** The text of a config for the box, and what it is when read back. `undefined`: it is not an object. */
const pretty = (config: Record<string, unknown>) => JSON.stringify(config, null, 2);
function readConfig(text: string): Record<string, unknown> | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'config.json is not valid JSON. Check the commas and quotes.';
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return 'config.json must be one JSON object, in curly braces.';
  return value as Record<string, unknown>;
}

type Step = 'form' | 'review' | 'done';

/**
 * Change an agent kept in the git home. Step 1 is the form (description, model, instructions; the commit message and
 * `config.json` under "More options"). Step 2 reviews what would change, with nothing written. Step 3 commits and
 * pushes, and says how each went.
 */
export function GitHomeEditDialog({
  agent,
  onClose,
}: {
  agent: GitHomeAgent;
  onClose: () => void;
}) {
  const id = useId();
  const edit = useEditGitHomeAgent();
  // The commit the person's change is made on: kept from when the dialog opened, so a change made by someone else in
  // the meantime is refused (412) and not written over.
  const [sha] = useState(agent.sha);
  const [description, setDescription] = useState(agent.description);
  const [model, setModel] = useState(agent.model ?? '');
  const [instructions, setInstructions] = useState(agent.instructions?.text ?? '');
  const [message, setMessage] = useState('');
  const [configText, setConfigText] = useState(() => pretty(agent.config));
  const [more, setMore] = useState(false);
  const [step, setStep] = useState<Step>('form');
  const [problem, setProblem] = useState<string>();
  const [configProblem, setConfigProblem] = useState<string>();
  const [stale, setStale] = useState(false);
  const [review, setReview] = useState<GitHomeAgentChangeResult>();
  const [done, setDone] = useState<GitHomeAgentChangeResult>();

  /** Only what the person changed. */
  const build = (): EditGitHomeAgent | undefined => {
    setConfigProblem(undefined);
    const body: EditGitHomeAgent = { expectedSha: sha };
    if (description !== agent.description) body.description = description;
    if (model.trim() !== (agent.model ?? '') && model.trim()) body.model = model.trim();
    if (instructions !== (agent.instructions?.text ?? '')) body.instructions = instructions;
    if (configText !== pretty(agent.config)) {
      const parsed = readConfig(configText);
      if (typeof parsed === 'string') {
        setConfigProblem(parsed);
        setMore(true);
        return undefined;
      }
      body.config = parsed;
    }
    if (message.trim()) body.message = message.trim();
    return body;
  };

  const changed = (b: EditGitHomeAgent) =>
    b.description !== undefined ||
    b.model !== undefined ||
    b.instructions !== undefined ||
    b.config !== undefined;

  const fail = (err: unknown) => {
    if (err instanceof ApiError && err.status === 412) setStale(true);
    setProblem(said(err));
  };

  const preview = async () => {
    setProblem(undefined);
    const body = build();
    if (!body) return;
    if (!changed(body)) {
      setProblem('You have not changed anything yet.');
      return;
    }
    try {
      const r = await edit.mutateAsync({ id: agent.id, body: { ...body, preview: true } });
      if (r.diff.files.length === 0) {
        setProblem('That would not change anything. The agent already says this.');
        return;
      }
      setReview(r);
      setStep('review');
    } catch (err) {
      fail(err);
    }
  };

  const commit = async () => {
    setProblem(undefined);
    const body = build();
    if (!body) return;
    try {
      setDone(await edit.mutateAsync({ id: agent.id, body }));
      setStep('done');
    } catch (err) {
      fail(err);
    }
  };

  if (step === 'done' && done) {
    const write = done.write;
    return (
      <Dialog
        open
        onClose={onClose}
        title={write ? 'The change is saved' : 'Nothing changed'}
        footer={
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className="flex flex-col gap-3 pb-2">
          {write ? (
            <>
              <span className="flex items-center gap-2 text-sm text-ink">
                <Check className="size-4 shrink-0 text-ok" aria-hidden />
                Committed to the git home
              </span>
              <div className="pl-6" aria-label="The push">
                <GitHomePushLine
                  push={write.push}
                  repository={write.repository}
                  retry
                  size="compact"
                />
              </div>
              <Disclosure quiet title="Details">
                <p className="m-0 text-[13px] break-words text-ink2">
                  Commit <code className="measured">{write.sha.slice(0, 8)}</code>
                </p>
              </Disclosure>
              <p className="m-0 text-[13px] text-ink2">
                Packs that use this agent keep the version they have until you update them.
              </p>
            </>
          ) : (
            <p className="m-0 text-sm">The agent already says this, so nothing was written.</p>
          )}
        </div>
      </Dialog>
    );
  }

  if (step === 'review' && review) {
    return (
      <Dialog
        open
        onClose={() => !edit.isPending && onClose()}
        title="Review the change"
        width="lg"
        footer={
          stale ? (
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                disabled={edit.isPending}
                onClick={() => {
                  setProblem(undefined);
                  setStep('form');
                }}
              >
                Back
              </Button>
              <Button variant="primary" busy={edit.isPending} onClick={() => void commit()}>
                Commit and push
              </Button>
            </>
          )
        }
      >
        <div className="flex flex-col gap-4 pb-2">
          {problem && <Notice tone="bad">{problem}</Notice>}
          <p className="m-0 text-sm text-ink">
            This is saved as a new version in the git home, then sent to the repository.
          </p>
          <GitHomeDiffView diff={review.diff} />
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={() => !edit.isPending && onClose()}
      title={`Change ${agent.name}`}
      width="lg"
      footer={
        stale ? (
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={edit.isPending}>
              Cancel
            </Button>
            <Button variant="primary" busy={edit.isPending} onClick={() => void preview()}>
              Review the change
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4 pb-2">
        {problem && <Notice tone="bad">{problem}</Notice>}
        <Field label="Description" htmlFor={`${id}-description`}>
          <GrowingTextarea
            id={`${id}-description`}
            value={description}
            minRows={2}
            maxLength={500}
            onChange={(e) => setDescription(e.target.value)}
            className="w-full"
          />
        </Field>
        <Field label="Model" htmlFor={`${id}-model`} hint="Leave it as it is unless you know why.">
          <Input
            id={`${id}-model`}
            value={model}
            onChange={(e) => setModel(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="measured w-full"
          />
        </Field>
        <Field
          label="Instructions"
          htmlFor={`${id}-instructions`}
          hint="What this agent is told, in your words."
        >
          <GrowingTextarea
            id={`${id}-instructions`}
            value={instructions}
            minRows={6}
            onChange={(e) => setInstructions(e.target.value)}
            className="w-full"
          />
        </Field>
        <Disclosure title="More options" open={more} onOpenChange={setMore}>
          <div className="flex flex-col gap-4">
            <Field
              label="Commit message"
              htmlFor={`${id}-message`}
              hint="Leave it empty and Krama writes one."
              optional
            >
              <Input
                id={`${id}-message`}
                value={message}
                maxLength={500}
                onChange={(e) => setMessage(e.target.value)}
                autoComplete="off"
                className="w-full"
              />
            </Field>
            <Field
              label="Edit config.json"
              htmlFor={`${id}-config`}
              hint="The whole file. It replaces what is there."
              error={configProblem}
            >
              <Textarea
                id={`${id}-config`}
                value={configText}
                rows={10}
                onChange={(e) => setConfigText(e.target.value)}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                aria-invalid={configProblem ? true : undefined}
                className="measured scroll-thin w-full text-xs whitespace-pre"
              />
            </Field>
          </div>
        </Disclosure>
      </div>
    </Dialog>
  );
}
