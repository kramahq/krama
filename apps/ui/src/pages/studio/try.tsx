import { Input } from '@/components/ui/base/input';
import { Textarea } from '@/components/ui/base/textarea';
import type { Pack, PermissionRequest } from '@kramahq/contract';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  useStudioChanges,
  useStudioDocument,
  useStudioQueueSent,
  useTryStudioPack,
} from '@/api/studio';
import { PackInputs } from '@/components/pack-inputs';
import { PermissionList } from '@/components/studio/permission-list';
import { TrialList } from '@/components/studio/tab-check';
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
  LinkButton,
} from '@/components/ui/primitives';
import { inputModel, readInputs, type InputDraft } from '@/lib/pack-inputs';
import { LoadError } from '../errors';

/** Try the work in progress on a real task (UI-SPEC 6.3). */
export function StudioTryPage() {
  const { name } = useParams({ from: '/studio/p/$name/try' });
  const id = useId();
  const navigate = useNavigate();
  const changes = useStudioChanges(name);
  const sent = useStudioQueueSent(changes);
  const doc = useStudioDocument(name);
  const tryIt = useTryStudioPack(name);

  const [text, setText] = useState('');
  const [textLeft, setTextLeft] = useState(false);
  const [draft, setDraft] = useState<InputDraft>({});
  const [budget, setBudget] = useState('');
  const [budgetLeft, setBudgetLeft] = useState(false);
  const [mode, setMode] = useState<'autopilot' | 'review'>('autopilot');
  const [needs, setNeeds] = useState<{ permissions: PermissionRequest[]; mayAllow: boolean }>();
  const [granted, setGranted] = useState<string[]>([]);
  const [waiting, setWaiting] = useState(false);
  const [tried, setTried] = useState(false);
  const access = useRef<HTMLDivElement>(null);
  // What has to be allowed is shown where the person looks next.
  useEffect(() => {
    if (needs) access.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [needs]);

  const manifest = doc.data?.manifest;
  const schema = useMemo(() => (manifest?.inputsSchema ?? {}) as Pack['inputsSchema'], [manifest]);
  const model = useMemo(() => inputModel(schema), [schema]);
  const inputs = readInputs(model, draft);
  const hasInputs = Object.keys(schema).length > 0;
  const cap = Number(budget);
  const budgetOk = budget.trim() === '' || (Number.isFinite(cap) && cap > 0);
  const textMissing = text.trim() === '';

  const backLink = (
    <BackLink>
      <Link to="/studio/p/$name" params={{ name }}>
        {name}
      </Link>
    </BackLink>
  );
  const header = (
    <PageHeader
      title={`Try ${name}`}
      sub="Runs the work in progress on a real task. Nobody else's runs change, and nothing is published."
      back={backLink}
    />
  );

  if (doc.isError)
    return (
      <Page width="narrow">
        {header}
        <LoadError error={doc.error} retry={() => void doc.refetch()} />
      </Page>
    );
  if (!doc.data)
    return (
      <Page width="narrow">
        {header}
        <div className="flex flex-col gap-4" aria-busy="true">
          <Skeleton className="h-28 rounded-card" />
          <Skeleton className="h-12 rounded-card" />
        </div>
      </Page>
    );

  const errors = doc.data.issues.filter((i) => i.severity === 'error').length;
  const allTicked = needs ? needs.permissions.every((p) => granted.includes(p.id)) : true;
  const blockedByAccess = needs !== undefined && (!needs.mayAllow || !allTicked);

  const start = async () => {
    setTextLeft(true);
    setTried(true);
    setBudgetLeft(true);
    if (textMissing || !budgetOk || inputs.errors.length > 0 || blockedByAccess) return;
    setWaiting(true);
    await changes.flush();
    setWaiting(false);
    tryIt.mutate(
      {
        text: text.trim(),
        ...(Object.keys(inputs.params).length > 0 ? { params: { ...inputs.params } } : {}),
        ...(budget.trim() !== '' ? { budget: { max: cap } } : {}),
        mode,
        ...(needs ? { consent: { granted } } : {}),
      },
      {
        onSuccess: (r) => {
          if (r.run) {
            void navigate({ to: '/runs/$runId', params: { runId: r.run.id } });
            return;
          }
          if (r.needs) {
            setNeeds(r.needs as { permissions: PermissionRequest[]; mayAllow: boolean });
            setGranted([]);
          }
        },
      },
    );
  };

  const reason =
    textMissing && textLeft
      ? 'Write a task to try it on.'
      : needs && !needs.mayAllow
        ? 'This draft asks for access an administrator has to allow before it can be tried.'
        : needs && !allTicked
          ? 'Tick each new access above to allow it.'
          : tried && inputs.errors.length > 0
            ? 'Some of the pack’s questions need a different answer.'
            : undefined;

  return (
    <Page width="narrow">
      {header}
      {errors > 0 ? (
        <Notice
          tone="bad"
          title={
            errors === 1
              ? '1 thing needs fixing before this pack can be tried'
              : `${errors} things need fixing before this pack can be tried`
          }
          action={
            <LinkButton size="sm" className="pointer-coarse:h-11">
              <Link to="/studio/p/$name" params={{ name }} search={{ tab: 'check' }}>
                Show them
              </Link>
            </LinkButton>
          }
        />
      ) : (
        <form
          className="panel flex flex-col gap-6 p-4 md:p-6"
          onSubmit={(e) => {
            e.preventDefault();
            void start();
          }}
        >
          <Field
            label="A task to try it on"
            htmlFor={`${id}-task`}
            hint="Write it as a person who uses this pack would."
            error={textLeft && textMissing ? 'Write a task to try it on' : undefined}
          >
            <Textarea
              id={`${id}-task`}
              rows={4}
              className="w-full"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onBlur={() => setTextLeft(true)}
            />
          </Field>

          {hasInputs && (
            <PackInputs model={model} draft={draft} errors={inputs.errors} onChange={setDraft} />
          )}

          <Disclosure
            title="More options"
            summary={[
              mode === 'review' ? 'Stops for you to approve the result' : 'Runs to the end',
              budget.trim() !== '' && budgetOk ? `at most $${budget.trim()}` : 'no spending cap',
            ].join(', ')}
          >
            <div className="flex flex-col gap-5">
              <Field
                label="Spend at most (USD)"
                htmlFor={`${id}-budget`}
                hint="Leave it empty for the pack's own limit."
                optional
                error={budgetLeft && !budgetOk ? 'Enter an amount above 0' : undefined}
              >
                <Input
                  id={`${id}-budget`}
                  inputMode="decimal"
                  className="measured w-40"
                  value={budget}
                  onChange={(e) => setBudget(e.target.value)}
                  onBlur={() => setBudgetLeft(true)}
                />
              </Field>
              <div className="flex flex-col items-start gap-1.5">
                <span className="text-[13px] font-medium">At the end</span>
                <Segmented
                  label="At the end"
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: 'review', label: 'Stop for me to approve the result' },
                    { value: 'autopilot', label: 'Run to the end' },
                  ]}
                />
              </div>
            </div>
          </Disclosure>

          {needs && (
            <div ref={access} className="scroll-mt-6">
              <Section title="New access">
                <Notice tone="warn">
                  This draft asks for access no version of this pack has had. Someone who may allow
                  it has to, before it can be tried.
                </Notice>
                {needs.mayAllow ? (
                  <PermissionList
                    permissions={needs.permissions}
                    value={granted}
                    onChange={setGranted}
                  />
                ) : (
                  <PermissionList permissions={needs.permissions} />
                )}
              </Section>
            </div>
          )}

          {tryIt.isError && (
            <Notice tone="bad" title="The trial did not start">
              {tryIt.error.message}
            </Notice>
          )}

          <div className="sticky bottom-0 z-10 -mx-4 flex flex-col gap-2 dock -mb-4 rounded-b-[23px] px-4 py-3 md:-mx-6 md:-mb-6 md:px-6">
            {(waiting || (!sent && tryIt.isIdle)) && (
              <p className="m-0 text-[13px] text-ink2">Sending your last changes</p>
            )}
            {reason && <p className="m-0 text-[13px] text-ink3">{reason}</p>}
            <div className="flex items-center gap-2">
              <Button
                type="submit"
                variant="primary"
                size="lg"
                busy={waiting || tryIt.isPending}
                disabled={needs !== undefined && blockedByAccess}
                className="max-sm:flex-1"
              >
                {needs ? 'Allow and start' : 'Start trial run'}
              </Button>
            </div>
          </div>
        </form>
      )}

      <Section title="Earlier trials" className="mt-10">
        <TrialList name={name} />
      </Section>
    </Page>
  );
}
