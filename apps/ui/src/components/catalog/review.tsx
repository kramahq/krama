import { Input } from '@/components/ui/base/input';
import { ApiError } from '@kramahq/sdk';
import type { Pack } from '@kramahq/contract';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ArrowLeft, GitBranch, Plus, ShieldCheck, X } from 'lucide-react';
import {
  applyPreview,
  previewSource,
  useRefreshLibrary,
  type CatalogKind,
  type ReviewResult,
  type SourceDraft,
} from '@/api/catalog';
import { useMe } from '@/api/queries';
import {
  Badge,
  Button,
  Card,
  Disclosure,
  Fact,
  Field,
  IconButton,
} from '@/components/ui/primitives';
import { AddKeyLink, SecretRefPicker, useStoredKeys } from '@/components/secret-ref-picker';
import { TeamPanel } from '@/components/team-panel';
import { canAuthor, isAdmin } from '@/lib/roles';
import type { Tone } from '@/lib/status';
import { cn } from '@/lib/cn';
import { Permissions } from './permissions';

/** Inputs are styled once in styles.css; a field here only needs its width. */
export const fieldClass = 'w-full';

/** How far a source is trusted, in words. Never the raw value. */
export const TRUST: Record<Pack['trust'], { label: string; tone: Tone }> = {
  trusted: { label: 'Trusted source', tone: 'ok' },
  verified: { label: 'Verified source', tone: 'ok' },
  untrusted: { label: 'Unverified source', tone: 'warn' },
  blocked: { label: 'Blocked source', tone: 'bad' },
};
export const trustWords = (trust: Pack['trust'] | undefined) =>
  trust ? TRUST[trust] : { label: 'Trust not reported', tone: 'neutral' as Tone };

const initialDraft: SourceDraft = { url: '', ref: 'HEAD', path: '', id: '', secrets: {} };
const block = 'flex flex-col gap-3 border-t border-line pt-5';
const blockTitle = 'm-0 text-sm font-medium';

/**
 * Checking a Git source before it is installed: where it is, then what it is, what it changes and what it may use.
 * Nothing is installed until every permission has been allowed by a person.
 */
export function GitReview({
  kind,
  initial,
  updateId,
  autoPreview,
  oneConfirm,
  title,
  onDone,
  onCancel,
}: {
  kind: CatalogKind;
  initial?: Partial<SourceDraft>;
  updateId?: string;
  /** Preview the source as soon as the card opens, when the address is already known. */
  autoPreview?: boolean;
  /**
   * The source is the server's official source: one button allows every permission listed above and installs,
   * so a reviewed pack installs in one confirm. Each permission is still shown and is what is consented to.
   */
  oneConfirm?: boolean;
  title?: string;
  onDone: (id: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<SourceDraft>({ ...initialDraft, ...initial });
  const [bindings, setBindings] = useState(() =>
    Object.entries(initial?.secrets ?? {}).map(([name, ref]) => ({ name, ref })),
  );
  const [result, setResult] = useState<ReviewResult>();
  const [granted, setGranted] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  // Binding mistakes show once a reference field is left or the form is sent, not while the first name is typed.
  const [checkBindings, setCheckBindings] = useState(false);
  const [now, setNow] = useState(Date.now);
  const request = useRef<AbortController | undefined>(undefined);
  const auto = useRef(false);
  const refresh = useRefreshLibrary();
  const me = useMe();
  const canInstall = isAdmin(me.data?.roles);
  const canPreview = canAuthor(me.data?.roles);
  const stored = useStoredKeys();
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!result) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [result]);
  const secrets: Record<string, string> = {};
  let bindingError = '';
  for (const row of bindings) {
    if (!row.name.trim() && !row.ref.trim()) continue;
    const name = row.name.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !row.ref.trim())
      bindingError = 'Each binding needs a variable name and a secret reference.';
    if (name in secrets) bindingError = 'Each variable can only be bound once.';
    secrets[name] = row.ref.trim();
  }
  const preview = result?.preview;
  const expired = !!preview && Date.parse(preview.expiresAt) <= now;
  const invalid =
    preview?.issues.some((i) => i.severity === 'error') ||
    (result?.kind === 'pack' && !result.preview.engineCompatible) ||
    (result?.kind === 'agent' && !result.preview.definition);
  const answered = !!preview && preview.permissions.every((p) => granted.includes(p.id));
  async function inspect() {
    if (bindingError || !canPreview) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    setConflict(false);
    setGranted([]);
    setResult(undefined);
    try {
      const value = await previewSource(kind, { ...draft, secrets }, updateId, controller.signal);
      if (!controller.signal.aborted) {
        setResult(value);
        setNow(Date.now());
      }
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message);
    } finally {
      if (request.current === controller) setBusy(false);
    }
  }
  const startAuto = useEffectEvent(() => void inspect());
  useEffect(() => {
    if (!autoPreview || auto.current || !canPreview || !draft.url.trim()) return;
    auto.current = true;
    startAuto();
    // Strict mode unmounts once and aborts the first request; let the second mount start it again.
    return () => {
      auto.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the person's roles are known
  }, [autoPreview, canPreview]);
  async function install(grant?: string[]) {
    const effective = grant ?? granted;
    const complete = !!preview && preview.permissions.every((p) => effective.includes(p.id));
    if (!result || !complete || invalid || expired || !canInstall || saving || conflict) return;
    if (grant) setGranted(grant);
    setSaving(true);
    setError('');
    try {
      const item = await applyPreview(result, effective, updateId);
      await refresh();
      onDone(item.id);
    } catch (e) {
      setError((e as Error).message);
      setConflict(e instanceof ApiError && e.status === 409);
    } finally {
      setSaving(false);
    }
  }
  const missing = !updateId && (!draft.url.trim() || (kind === 'agent' && !draft.id.trim()));
  const why = !canInstall
    ? 'An administrator can install this preview.'
    : expired
      ? 'expired'
      : conflict
        ? 'The source changed. Preview it again'
        : invalid
          ? 'Fix the errors under Validation first'
          : !answered && !oneConfirm
            ? 'Allow every permission above to install'
            : '';
  const pending = preview ? preview.permissions.filter((p) => !granted.includes(p.id)).length : 0;
  const installLabel = updateId ? 'Apply reviewed update' : `Install ${kind}`;
  const actionLabel =
    oneConfirm && pending > 0
      ? `Allow ${pending} ${pending === 1 ? 'permission' : 'permissions'} and ${updateId ? 'update' : 'install'}`
      : installLabel;
  const name =
    result?.kind === 'pack'
      ? result.preview.manifest.name
      : (result?.preview.definition?.name ?? draft.id);
  const trust = preview ? trustWords(preview.trust) : undefined;
  return (
    <Card className="flex flex-col gap-5 p-4 md:p-5">
      <div className="flex items-center gap-3">
        <GitBranch className="size-4 shrink-0 text-ink3" aria-hidden />
        <h2 className="m-0 flex-1 text-base font-medium">
          {title ??
            (updateId
              ? 'Review an update'
              : `Add ${kind === 'pack' ? 'a pack' : 'an agent'} from Git`)}
        </h2>
        <IconButton label="Close" onClick={onCancel} disabled={saving} className="-mr-1">
          <X />
        </IconButton>
      </div>
      {!result ? (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            setCheckBindings(true);
            void inspect();
          }}
        >
          {!updateId && (
            <Field label="Repository URL" htmlFor="review-url">
              <Input
                id="review-url"
                autoFocus={!autoPreview}
                required
                value={draft.url}
                disabled={busy}
                onChange={(e) => setDraft({ ...draft, url: e.target.value })}
                placeholder={`https://github.com/your-team/${kind === 'pack' ? 'packs' : 'agents'}.git`}
                className={fieldClass}
              />
            </Field>
          )}
          {kind === 'agent' && !updateId && (
            <Field
              label="Agent ID"
              htmlFor="review-agent-id"
              hint="A role and variant, such as reviewer/default"
            >
              <Input
                id="review-agent-id"
                required
                value={draft.id}
                pattern="[a-z][a-z0-9-]*/[a-z][a-z0-9-]*"
                disabled={busy}
                onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                placeholder="reviewer/default"
                className={cn(fieldClass, 'measured')}
              />
            </Field>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Git ref" htmlFor="review-ref">
              <Input
                id="review-ref"
                value={draft.ref}
                disabled={busy}
                onChange={(e) => setDraft({ ...draft, ref: e.target.value })}
                placeholder="HEAD"
                className={fieldClass}
              />
            </Field>
            <Field
              label="Path in repository"
              htmlFor="review-path"
              optional={!updateId}
              {...(updateId ? { hint: 'An update keeps the installed path' } : {})}
            >
              <Input
                id="review-path"
                value={draft.path}
                disabled={busy || !!updateId}
                onChange={(e) => setDraft({ ...draft, path: e.target.value })}
                placeholder={kind === 'pack' ? 'packs/my-pack' : 'agents/reviewer'}
                className={fieldClass}
              />
            </Field>
          </div>
          {kind === 'agent' && (
            <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
              <legend className="mb-1 flex w-full items-baseline justify-between gap-3 p-0">
                <span className="text-[13px] font-medium">Secret bindings</span>
                <span className="text-xs text-ink3">Optional</span>
              </legend>
              <p className="m-0 text-[13px] text-ink3">
                Pick a key your organisation has stored, or type a reference configured on the
                server. Keep credential values out of this form
              </p>
              {bindings.map((row, i) => (
                <div
                  className="grid items-start gap-2 rounded-control border border-line p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:border-0 sm:p-0"
                  key={i}
                >
                  <Input
                    aria-label={`Variable ${i + 1}`}
                    value={row.name}
                    disabled={busy}
                    placeholder="SERVICE_TOKEN"
                    className={cn(fieldClass, 'measured')}
                    onChange={(e) =>
                      setBindings(
                        bindings.map((r, j) => (j === i ? { ...r, name: e.target.value } : r)),
                      )
                    }
                  />
                  <SecretRefPicker
                    label={`Secret reference ${i + 1}`}
                    value={row.ref}
                    disabled={busy}
                    onBlur={() => setCheckBindings(true)}
                    onChange={(ref, picked) =>
                      setBindings(
                        bindings.map((r, j) =>
                          j === i
                            ? {
                                ...r,
                                ref,
                                // A key added for a variable names it, so nobody has to type that too.
                                ...(picked?.env && !r.name.trim() ? { name: picked.env } : {}),
                              }
                            : r,
                        ),
                      )
                    }
                  />
                  <IconButton
                    label={`Remove binding ${i + 1}`}
                    disabled={busy}
                    className="justify-self-end"
                    onClick={() => setBindings(bindings.filter((_, j) => i !== j))}
                  >
                    <X />
                  </IconButton>
                </div>
              ))}
              <div>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => setBindings([...bindings, { name: '', ref: '' }])}
                >
                  <Plus className="size-3.5" aria-hidden />
                  Add binding
                </Button>
              </div>
              {checkBindings && bindingError && (
                <p role="alert" className="m-0 text-[13px] text-bad">
                  {bindingError}
                </p>
              )}
            </fieldset>
          )}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
            <Button type="submit" variant="primary" busy={busy} disabled={!canPreview || missing}>
              Preview {updateId ? 'update' : kind}
            </Button>
            {busy ? (
              <span role="status" className="text-[13px] text-ink2">
                Fetching and checking the source…
              </span>
            ) : (
              <span className="text-[13px] text-ink3">
                {!canPreview
                  ? 'An administrator, operator or author can preview a source'
                  : missing
                    ? kind === 'agent'
                      ? 'Enter the repository URL and the agent ID to preview it'
                      : 'Enter the repository URL to preview it'
                    : updateId
                      ? 'Compare the selected ref with the installed version before applying it'
                      : 'Preview the exact version, tools and access before installing'}
              </span>
            )}
          </div>
        </form>
      ) : (
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{name}</span>
              {trust && <Badge tone={trust.tone}>{trust.label}</Badge>}
            </div>
            <dl className="m-0 grid gap-3 sm:grid-cols-2">
              <Fact label="Pinned commit">
                <span className="measured" title={preview!.sha}>
                  {preview!.sha.slice(0, 12)}
                </span>
              </Fact>
              <Fact label="Review expires">
                <span className="measured">
                  {new Date(preview!.expiresAt).toLocaleTimeString()}
                </span>
              </Fact>
            </dl>
            {result.kind === 'agent' && result.preview.definition && (
              <div className="flex flex-col gap-1 text-sm">
                <span className="text-ink2">
                  <span className="measured text-ink">
                    {result.preview.definition.backend.wrapper}
                  </span>
                  {result.preview.definition.backend.model &&
                    `, ${result.preview.definition.backend.model}`}
                </span>
                {result.preview.definition.description && (
                  <p className="m-0 text-ink2">{result.preview.definition.description}</p>
                )}
                {result.preview.declaredSubAgents.length > 0 && (
                  <p className="m-0 text-[13px] text-ink3">
                    Declared peers: {result.preview.declaredSubAgents.map((p) => p.name).join(', ')}
                    . The run’s team determines the active peers
                  </p>
                )}
              </div>
            )}
            <Disclosure title="Source and review digest">
              <div className="measured text-xs break-all text-ink2">
                {draft.url}@{draft.ref || 'HEAD'}
                {draft.path && `#${draft.path}`}
                <br />
                {preview!.manifestDigest}
              </div>
            </Disclosure>
          </div>
          {result.kind === 'pack' && !invalid && (
            <div className={block}>
              <TeamPanel pack={result.preview.manifest} flat setup />
            </div>
          )}
          {preview!.issues.length > 0 && (
            <section className={block}>
              <h3 className={blockTitle}>Validation</h3>
              <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-control border border-line p-0">
                {preview!.issues.map((issue, i) => (
                  <li key={i} className="flex flex-col gap-0.5 p-3">
                    <span className="measured text-xs text-ink3">{issue.path}</span>
                    <span
                      className={cn(
                        'text-[13px]',
                        issue.severity === 'error' ? 'text-bad' : 'text-ink2',
                      )}
                    >
                      {issue.message}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {preview!.diff && (
            <section className={block}>
              <h3 className={blockTitle}>What changes</h3>
              {!preview!.diff.added.length &&
              !preview!.diff.removed.length &&
              !preview!.diff.changed.length ? (
                <p className="m-0 text-[13px] text-ink3">No configuration changes reported</p>
              ) : (
                <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-[13px] text-ink2">
                  {preview!.diff.added.map((p) => (
                    <li key={`a${p}`}>Added: {p}</li>
                  ))}
                  {preview!.diff.removed.map((p) => (
                    <li key={`r${p}`}>Removed: {p}</li>
                  ))}
                  {preview!.diff.changed.map((p, i) => (
                    <li key={i}>
                      {p.path}: {p.summary}
                    </li>
                  ))}
                </ul>
              )}
              <p className="m-0 text-[13px] text-ink3">
                {preview!.diff.permissionChanges.length} new or changed permission requests. Review
                the full list below
              </p>
            </section>
          )}
          {preview!.secretsToBind.length > 0 && (
            <section className={block}>
              <h3 className={blockTitle}>Secret availability</h3>
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {preview!.secretsToBind.map((s) => (
                  <li key={s.ref} className="flex flex-wrap items-center gap-2">
                    <span className="measured text-[13px]">{s.ref}</span>
                    <Badge tone={s.bound ? 'ok' : 'warn'}>{s.bound ? 'Bound' : 'Not bound'}</Badge>
                    {!s.bound && stored && !stored.items.some((k) => k.name === s.ref) && (
                      <span className="flex flex-col gap-1 text-[13px] text-warn">
                        No stored key is named {s.ref}.
                        <AddKeyLink refresh={stored.refresh} />
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              <p className="m-0 text-[13px] text-ink3">
                Missing references must be configured on the server before running the agent
              </p>
            </section>
          )}
          <section className={block}>
            <div className="flex items-center gap-2">
              <ShieldCheck className="size-4 text-ink3" aria-hidden />
              <h3 className={blockTitle}>Review access</h3>
            </div>
            {preview!.permissions.length > 1 && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] text-ink2">
                  <span className="measured">{granted.length}</span> of{' '}
                  <span className="measured">{preview!.permissions.length}</span> permissions
                  allowed
                </span>
                <Button
                  size="sm"
                  disabled={answered}
                  onClick={() => setGranted(preview!.permissions.map((p) => p.id))}
                >
                  Allow all
                </Button>
              </div>
            )}
            <Permissions
              permissions={preview!.permissions}
              granted={granted}
              onChange={setGranted}
              inset
            />
            <p className="m-0 text-[13px] text-ink3">
              {oneConfirm && preview!.permissions.length === 0
                ? 'This pack asks for no permissions.'
                : oneConfirm
                  ? `These are what the pack asks for. ${updateId ? 'Applying' : 'Installing'} allows all of them; nothing else is allowed.`
                  : 'Each requested permission needs your consent. A declined request prevents installation.'}
            </p>
          </section>
          <div className="flex flex-col gap-2 border-t border-line pt-5 sm:flex-row sm:items-center">
            <Button
              disabled={saving}
              onClick={() => {
                setResult(undefined);
                setGranted([]);
                setError('');
                setConflict(false);
              }}
            >
              <ArrowLeft className="size-3.5" aria-hidden />
              {expired || conflict ? 'Preview again' : 'Edit source'}
            </Button>
            <Button
              variant="primary"
              busy={saving}
              disabled={!!why}
              onClick={() =>
                void install(oneConfirm ? preview!.permissions.map((p) => p.id) : undefined)
              }
            >
              {actionLabel}
            </Button>
            {why === 'expired' ? (
              <p role="alert" className="m-0 text-[13px] text-bad">
                This preview has expired. Preview the source again.
              </p>
            ) : (
              why && <p className="m-0 text-[13px] text-ink2">{why}</p>
            )}
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="m-0 text-[13px] break-words text-bad">
          {error}
        </p>
      )}
    </Card>
  );
}
