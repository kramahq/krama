import type { StudioPack, StudioPublishPreview, StudioPublishResult } from '@kramahq/contract';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useId, useState, type ReactNode } from 'react';
import {
  usePublishStudioPack,
  useStudioChanges,
  useStudioOptions,
  useStudioPack,
  useStudioPublishPreview,
  useUseStudioVersion,
  useStudioQueueSent,
} from '@/api/studio';
import { GitHomePushLine } from '@/components/git-home-push';
import { ChangeList } from '@/components/studio/change-list';
import { PermissionList } from '@/components/studio/permission-list';
import {
  BackLink,
  Button,
  Disclosure,
  Field,
  Notice,
  Page,
  PageHeader,
  Section,
  Segmented,
  Skeleton,
  buttonStyle,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { publishNoteFrom } from '@/lib/studio';
import { cn } from '@/lib/cn';
import { LoadError } from '../errors';

/** The row at the bottom of the form: on a phone it stays in reach, above the app's bottom bar. */
function ActionRow({ children, reason }: { children: ReactNode; reason?: string | undefined }) {
  return (
    <div className="sticky bottom-0 z-10 -mx-4 flex flex-col gap-2 border-t border-line bg-bg px-4 py-3 md:-mx-6 md:px-6 lg:-mx-8 lg:px-8">
      {reason && <p className="m-0 text-[13px] text-ink3">{reason}</p>}
      <div className="flex items-center gap-2">{children}</div>
    </div>
  );
}

/** What the page was built from when a publish or an allow started. */
interface Held {
  pack: StudioPack;
  preview: StudioPublishPreview | undefined;
}

type Bump = 'keep' | 'patch' | 'minor' | 'major';

function PublishForm({
  name,
  preview,
  next,
  back,
  hold,
}: {
  name: string;
  preview: StudioPublishPreview;
  /** The number the version gets. */
  next: number;
  back: () => void;
  /** Keeps the page as it is while publishing changes what it is built from. */
  hold: () => void;
}) {
  const id = useId();
  const toast = useToast();
  const publish = usePublishStudioPack(name);
  const [note, setNote] = useState(() =>
    next === 1 ? 'First version' : publishNoteFrom(preview.diff.entries),
  );
  const [noteLeft, setNoteLeft] = useState(false);
  const [bump, setBump] = useState<Bump>('keep');
  const [keepOut, setKeepOut] = useState(false);
  const [granted, setGranted] = useState<string[]>([]);
  const [done, setDone] = useState<StudioPublishResult>();
  const asks = preview.permissions.length > 0;
  const allTicked = preview.permissions.every((p) => granted.includes(p.id));
  const noteMissing = note.trim() === '';
  const blocked = asks && preview.mayAllow && !allTicked;

  if (done)
    return (
      <div className="flex flex-col gap-4">
        {done.needs ? (
          <>
            <Notice tone="warn" title={`Version ${done.version.number} is published`}>
              It is not in use yet: it asks for the access below. An administrator can allow it from
              this pack&apos;s page.
            </Notice>
            <PermissionList permissions={done.needs.permissions} />
          </>
        ) : (
          <p className="m-0 text-sm">
            {done.inUse
              ? `Version ${done.version.number} is published and in use.`
              : `Version ${done.version.number} is published.`}
          </p>
        )}
        {done.home && (
          <div className="flex flex-col gap-1.5 text-sm">
            <span>Kept in the git home</span>
            <GitHomePushLine
              push={done.home.push}
              repository={done.home.repository}
              retry
              size="compact"
            />
          </div>
        )}
        {done.homeProblem && <Notice tone="warn">{done.homeProblem}</Notice>}
        <div>
          <Link to="/studio/p/$name" params={{ name }} className={buttonStyle({})}>
            Back to {name}
          </Link>
        </div>
      </div>
    );

  const submit = () => {
    setNoteLeft(true);
    if (noteMissing || blocked) return;
    hold();
    publish.mutate(
      {
        note: note.trim(),
        ...(bump !== 'keep' ? { version: bump } : {}),
        ...(keepOut ? { use: false } : {}),
        ...(asks && preview.mayAllow ? { consent: { granted } } : {}),
      },
      {
        onSuccess: (r) => {
          if (r.needs) {
            setDone(r);
            window.scrollTo({ top: 0 });
            return;
          }
          toast.ok(
            r.inUse
              ? `Version ${r.version.number} is published and in use`
              : `Version ${r.version.number} is published`,
          );
          // What the git home did is told here, so the page stays until the person has seen it.
          if (r.home || r.homeProblem) {
            setDone(r);
            window.scrollTo({ top: 0 });
            return;
          }
          back();
        },
      },
    );
  };

  const keepLabel = preview.currentVersion ? `Keep ${preview.currentVersion}` : 'Keep it';
  return (
    <form
      className="flex flex-col gap-8"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Section title="What changes">
        <ChangeList diff={preview.diff} empty="Nothing has changed." details />
      </Section>

      {asks && (
        <Section title="New access">
          <Notice tone="warn">
            This version asks for access no version of this pack has had. Someone who may allow it
            has to.
          </Notice>
          {preview.mayAllow ? (
            <PermissionList
              permissions={preview.permissions}
              value={granted}
              onChange={setGranted}
            />
          ) : (
            <>
              <PermissionList permissions={preview.permissions} />
              <p className="m-0 text-sm text-ink2">
                You can publish it. It will not be in use until an administrator allows this.
              </p>
            </>
          )}
        </Section>
      )}

      <Field
        label="What changed, in a sentence"
        htmlFor={`${id}-note`}
        hint="Shown in the list of versions."
        error={noteLeft && noteMissing ? 'Say in a sentence what changed' : undefined}
      >
        <textarea
          id={`${id}-note`}
          rows={2}
          className="w-full"
          value={note}
          maxLength={2000}
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => setNoteLeft(true)}
        />
      </Field>

      <Disclosure
        title="More options"
        summary={[
          bump === 'keep' ? keepLabel : `${bump.charAt(0).toUpperCase()}${bump.slice(1)} version`,
          keepOut ? 'not put into use' : 'put into use',
        ].join(', ')}
      >
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium" id={`${id}-bump`}>
              Pack version
            </span>
            <Segmented
              label="Pack version"
              value={bump}
              onChange={setBump}
              options={[
                { value: 'keep', label: keepLabel },
                { value: 'patch', label: 'Patch' },
                { value: 'minor', label: 'Minor' },
                { value: 'major', label: 'Major' },
              ]}
            />
            <p className="m-0 text-[13px] text-ink3">
              The pack&apos;s own version number, for people who install it from git. The Studio
              counts its versions separately.
            </p>
          </div>
          <label className="flex min-h-11 cursor-pointer items-center gap-3 self-start text-sm">
            <input
              type="checkbox"
              checked={keepOut}
              onChange={(e) => setKeepOut(e.target.checked)}
            />
            Publish without putting it into use here
          </label>
        </div>
      </Disclosure>

      {publish.isError && (
        <Notice tone="bad" title="It was not published">
          {publish.error.message}
        </Notice>
      )}

      <ActionRow
        reason={
          blocked ? 'Tick each new access above to allow it. Then it can be published.' : undefined
        }
      >
        <Button
          type="submit"
          variant="primary"
          size="lg"
          busy={publish.isPending}
          disabled={blocked}
          className="max-sm:flex-1"
        >
          Publish version {next}
        </Button>
        <Button variant="ghost" size="lg" onClick={back}>
          Cancel
        </Button>
      </ActionRow>
    </form>
  );
}

/** A published version that is not in use: allow what it asks for and put it into use. */
function AllowForm({
  name,
  version,
  pack,
  mayAllow,
  back,
  hold,
}: {
  name: string;
  version: number;
  pack: StudioPack;
  mayAllow: boolean;
  back: () => void;
  hold: () => void;
}) {
  const toast = useToast();
  const use = useUseStudioVersion(name);
  const permissions = pack.waiting?.version === version ? pack.waiting.permissions : [];
  const [granted, setGranted] = useState<string[]>([]);
  const asks = permissions.length > 0;
  const blocked = asks && (!mayAllow || !permissions.every((p) => granted.includes(p.id)));

  const submit = () => {
    hold();
    use.mutate(
      { version, ...(asks ? { consent: { granted } } : {}) },
      {
        onSuccess: (r) => {
          if (r.inUse) {
            toast.ok(`Version ${version} is in use`);
            back();
          }
        },
      },
    );
  };

  return (
    <div className="flex flex-col gap-8">
      {asks ? (
        <Section title="New access">
          <Notice tone="warn">
            Version {version} is published but not in use yet. It asks for access no version of this
            pack has had. Someone who may allow it has to.
          </Notice>
          {mayAllow ? (
            <PermissionList permissions={permissions} value={granted} onChange={setGranted} />
          ) : (
            <>
              <PermissionList permissions={permissions} />
              <p className="m-0 text-sm text-ink2">
                Only an administrator can allow this. Version {version} stays out of use until one
                does.
              </p>
            </>
          )}
        </Section>
      ) : (
        <p className="m-0 text-sm text-ink2">
          Version {version} is published but runs here still start with{' '}
          {pack.inUse ? `version ${pack.inUse.number}` : 'no version'}. It asks for no new access.
        </p>
      )}
      {use.isError && (
        <Notice tone="bad" title={`Version ${version} was not put into use`}>
          {use.error.message}
        </Notice>
      )}
      {use.data?.needs && (
        <Notice tone="warn" title={`Version ${version} is still not in use`}>
          It still needs access to be allowed.
        </Notice>
      )}
      <ActionRow
        reason={blocked && mayAllow ? 'Tick each new access above to allow it.' : undefined}
      >
        <Button
          variant="primary"
          size="lg"
          busy={use.isPending}
          disabled={blocked}
          onClick={submit}
          className="max-sm:flex-1"
        >
          {asks ? 'Allow and put into use' : 'Put into use'}
        </Button>
        <Button variant="ghost" size="lg" onClick={back}>
          Cancel
        </Button>
      </ActionRow>
    </div>
  );
}

/** Review and publish (UI-SPEC 6.2), and allow a version that waits (its "allow" mode). */
export function StudioPublishPage() {
  const { name } = useParams({ from: '/studio/p/$name/publish' });
  const navigate = useNavigate();
  const changes = useStudioChanges(name);
  const sent = useStudioQueueSent(changes);
  const pack = useStudioPack(name);
  const options = useStudioOptions();
  const preview = useStudioPublishPreview(name, sent);
  // While a publish or an allow is on its way, the page stays as it was: what it is built from changes under it.
  const [held, setHeld] = useState<Held>();
  const backLink = (
    <BackLink>
      <Link to="/studio/p/$name" params={{ name }}>
        {name}
      </Link>
    </BackLink>
  );
  const back = () => void navigate({ to: '/studio/p/$name', params: { name } });

  const failed = pack.error ?? options.error ?? preview.error;
  if (failed)
    return (
      <Page width="narrow">
        <PageHeader title={`Publish ${name}`} back={backLink} />
        <LoadError
          error={failed}
          retry={() => {
            void pack.refetch();
            void options.refetch();
            void preview.refetch();
          }}
        />
      </Page>
    );

  const p = held?.pack ?? pack.data;
  const latest = p?.latest?.number ?? 0;
  // A version that is published and not in use, with nothing new in the draft: the page allows it instead.
  const waiting =
    p?.waiting?.version ?? (p?.latest && !p.latest.inUse ? p.latest.number : undefined);
  const allow = p !== undefined && waiting !== undefined && p.state !== 'changed';
  const currentPreview = held ? held.preview : preview.data;

  if (!sent || !p || !options.data || (!allow && !currentPreview))
    return (
      <Page width="narrow">
        <PageHeader title={`Publish ${name}`} back={backLink} />
        <div className="flex flex-col gap-4" aria-busy="true">
          {!sent && <p className="m-0 text-sm text-ink2">Sending your last changes</p>}
          <Skeleton className="h-32 rounded-card" />
          <Skeleton className="h-20 rounded-card" />
        </div>
      </Page>
    );

  if (allow)
    return (
      <Page width="narrow">
        <PageHeader
          title={`Allow version ${waiting}`}
          sub="Put the published version into use on this instance."
          back={backLink}
        />
        {options.data.may.publish ? (
          <AllowForm
            name={name}
            version={waiting}
            pack={p}
            mayAllow={preview.data?.mayAllow ?? options.data.may.allow}
            back={back}
            hold={() => setHeld({ pack: p, preview: preview.data })}
          />
        ) : (
          <Notice>You can edit this pack. Publishing it takes a person who may publish.</Notice>
        )}
      </Page>
    );

  const pv = currentPreview!;
  const errors = pv.issues.filter((i) => i.severity === 'error').length;
  return (
    <Page width="narrow">
      <PageHeader title={`Publish ${name}`} sub={`Version ${latest + 1}`} back={backLink} />
      {!pv.mayPublish || !options.data.may.publish ? (
        <Notice>You can edit this pack. Publishing it takes a person who may publish.</Notice>
      ) : !pv.ready ? (
        <Notice
          tone={errors > 0 ? 'bad' : 'info'}
          title={errors > 0 ? 'It cannot be published yet' : 'There is nothing to publish'}
          action={
            errors > 0 ? (
              <Link
                to="/studio/p/$name"
                params={{ name }}
                search={{ tab: 'check' }}
                className={cn(buttonStyle({ size: 'sm' }), 'pointer-coarse:h-11')}
              >
                Fix them
              </Link>
            ) : (
              <Link
                to="/studio/p/$name"
                params={{ name }}
                className={cn(buttonStyle({ size: 'sm' }), 'pointer-coarse:h-11')}
              >
                Back to {name}
              </Link>
            )
          }
        >
          {pv.blockedBy ?? (latest ? `Nothing has changed since version ${latest}.` : undefined)}
        </Notice>
      ) : (
        <PublishForm
          name={name}
          preview={pv}
          next={latest + 1}
          back={back}
          hold={() => setHeld({ pack: p, preview: pv })}
        />
      )}
    </Page>
  );
}
