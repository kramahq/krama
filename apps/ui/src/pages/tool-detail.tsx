import { Select } from '@/components/ui/select';
import { Checkbox } from '@/components/ui/primitives';
import type { RenderedTool, ToolDetail } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useId, useState, type ReactNode } from 'react';
import { useMe } from '@/api/queries';
import { useRemoveTool, useRenderTool, useTool, useUpdateTool } from '@/api/tools';
import { ConfirmDialog, Dialog, Menu, type MenuItem } from '@/components/ui/overlay';
import {
  BackLink,
  Badge,
  Button,
  Card,
  Disclosure,
  Fact,
  Notice,
  Page,
  PageHeader,
  Section,
  Skeleton,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { relativeTime } from '@/lib/format';
import { canAuthor, isAdmin } from '@/lib/roles';
import {
  APPROVAL,
  ORIGIN,
  RISK,
  RUNS,
  TOOL_BACKENDS,
  VERDICT,
  listWords,
  usedBySentence,
} from '@/lib/tool-words';
import { LoadError } from './errors';

const said = (e: unknown) =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Try again in a moment.';

const back = (
  <BackLink>
    <Link to="/tools">Tools</Link>
  </BackLink>
);

/** How the tool is started or reached, as one line: the command with its arguments, or the address. */
const startedBy = (t: ToolDetail): string =>
  t.server.kind === 'stdio' ? [t.server.command, ...t.server.args].join(' ') : t.server.url;

/**
 * One tool, read top to bottom: what it can do, what it needs, what it reaches, where it can run and who has it. The
 * way it is started and what Krama writes for each backend sit behind "Details". An administrator allows, blocks or
 * removes it from here.
 */
export function ToolDetailPage() {
  const { id } = useParams({ from: '/tools/$id' });
  const query = useTool(id);
  const me = useMe();
  const admin = isAdmin(me.data?.roles);

  if (query.isError)
    return (
      <Page width="narrow">
        <PageHeader title="Tool" back={back} />
        <LoadError error={query.error} retry={() => void query.refetch()} />
      </Page>
    );
  if (!query.data)
    return (
      <Page width="narrow">
        <PageHeader title="Tool" back={back} />
        <div className="flex flex-col gap-6" aria-busy="true">
          <Skeleton className="h-16 rounded-card" />
          <Skeleton className="h-28 rounded-card" />
          <Skeleton className="h-28 rounded-card" />
        </div>
      </Page>
    );
  return (
    <ToolView
      key={query.data.id}
      tool={query.data}
      admin={admin}
      author={canAuthor(me.data?.roles)}
    />
  );
}

type Asking = 'allow' | 'block' | 'remove';

function ToolView({ tool, admin, author }: { tool: ToolDetail; admin: boolean; author: boolean }) {
  const toast = useToast();
  const navigate = useNavigate();
  const update = useUpdateTool();
  const remove = useRemoveTool();
  const [asking, setAsking] = useState<Asking>();
  const risk = RISK[tool.risk];
  const manage = admin && !tool.required;

  const primary: string | undefined = !manage
    ? undefined
    : tool.status === 'blocked'
      ? 'Allow again'
      : tool.update
        ? 'Review and allow'
        : tool.status === 'candidate'
          ? 'Allow'
          : undefined;

  const decide = (body: Parameters<typeof update.mutate>[0]['body'], done: string) =>
    update.mutate(
      { id: tool.id, body },
      {
        onSuccess: () => {
          toast.ok(done);
          setAsking(undefined);
        },
        onError: (e) => toast.error('That was not changed', said(e)),
      },
    );

  const menu: MenuItem[] = [];
  if (manage) {
    if (tool.origin === 'org')
      menu.push({
        label: 'Edit',
        onSelect: () => void navigate({ to: '/tools/$id/edit', params: { id: tool.id } }),
      });
    if (tool.status === 'allowed' && tool.risk === 'read')
      menu.push(
        tool.approval === 'unattended'
          ? {
              label: 'Ask a person before each use',
              onSelect: () =>
                decide({ approval: 'ask' }, `A person is asked before each use of ${tool.name}`),
            }
          : {
              label: 'Let agents use it without asking',
              onSelect: () =>
                decide({ approval: 'unattended' }, `Agents may use ${tool.name} without asking`),
            },
      );
    if (tool.status !== 'blocked')
      menu.push({ label: 'Block', danger: true, onSelect: () => setAsking('block') });
    if (tool.origin === 'org')
      menu.push({ label: 'Remove', danger: true, onSelect: () => setAsking('remove') });
  }

  return (
    <Page width="narrow">
      <PageHeader title={tool.name} sub={tool.purpose} back={back}>
        {menu.length > 0 && <Menu label="More" items={menu} />}
      </PageHeader>

      <div className="flex flex-col gap-8">
        <div className="flex flex-col gap-3">
          {tool.status === 'allowed' && (
            <div>
              <Badge tone="ok">Allowed</Badge>
            </div>
          )}
          {tool.status === 'candidate' && (
            <Notice>
              Not allowed here yet. An administrator has to allow it before it can be added to an
              agent.
            </Notice>
          )}
          {tool.status === 'blocked' && (
            <Notice tone="bad">
              Blocked here. It cannot be added to an agent, and the agents that have it are told.
            </Notice>
          )}
          {tool.update && (
            <Notice tone="warn">
              {tool.update.version === tool.version ? (
                <p className="m-0">
                  Its description changed since it was allowed. Agents are given the one that was
                  allowed until someone allows the new one.
                </p>
              ) : (
                <p className="m-0">
                  A newer description is waiting (version{' '}
                  <span className="measured">{tool.update.version}</span>).
                </p>
              )}
              {tool.update.newHosts.length > 0 && (
                <p className="m-0 break-words">
                  It also asks to reach:{' '}
                  <span className="measured break-all">{tool.update.newHosts.join(', ')}</span>
                </p>
              )}
              {tool.update.newSecrets.length > 0 && (
                <p className="m-0 break-words">
                  It also needs:{' '}
                  <span className="measured break-all">{tool.update.newSecrets.join(', ')}</span>
                </p>
              )}
              {tool.update.riskRaised && <p className="m-0">It can do more than before</p>}
            </Notice>
          )}
        </div>

        {/* The one thing an administrator is asked here. On a phone it waits at the bottom of the screen. */}
        {primary && (
          <div className="sticky bottom-0 z-10 order-last -mx-4 flex flex-col gap-2 dock px-4 py-3 md:-mx-6 md:px-6 lg:static lg:order-none lg:mx-0 lg:border-0 lg:bg-transparent lg:[backdrop-filter:none] lg:p-0">
            <Button
              variant="primary"
              className="w-full sm:w-auto sm:self-start"
              onClick={() => setAsking('allow')}
            >
              {primary}
            </Button>
          </div>
        )}

        <Section title="What it can do">
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={risk.tone}>{risk.label}</Badge>
            </div>
            <p className="m-0 text-sm text-ink">
              {risk.sentence}
              {tool.riskNote && <> {tool.riskNote}</>}
            </p>
            {tool.description && (
              <p className="m-0 text-sm break-words whitespace-pre-line text-ink2">
                {tool.description}
              </p>
            )}
            <p className="m-0 text-[13px] text-ink2">{APPROVAL[tool.approval]}</p>
          </div>
        </Section>

        <Section title="What it needs from you">
          <div className="flex flex-col gap-2">
            {tool.needs.secrets.length === 0 ? (
              <p className="m-0 text-sm">Nothing. It needs no key or password.</p>
            ) : (
              <Card className="overflow-hidden">
                <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
                  {tool.needs.secrets.map((s) => (
                    <li key={s.variable} className="flex flex-col gap-0.5 p-3">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="measured text-sm break-all">{s.variable}</span>
                        {!s.required && <span className="text-xs text-ink3">Optional</span>}
                      </span>
                      {s.description && (
                        <span className="text-[13px] break-words text-ink2">{s.description}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </Card>
            )}
            {tool.needs.secrets.length > 0 && (
              <p className="m-0 text-[13px] text-ink3">
                Values are kept under Credentials and chosen by name on the agent. They are never
                written into a tool.
              </p>
            )}
          </div>
        </Section>

        <Section title="What it reaches">
          <div className="flex flex-col gap-2 text-sm">
            {tool.needs.hosts.length > 0 && (
              <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                {tool.needs.hosts.map((h) => (
                  <li
                    key={h}
                    className="measured rounded-md border border-line bg-panel px-1.5 py-0.5 text-xs break-all text-ink2"
                  >
                    {h}
                  </li>
                ))}
              </ul>
            )}
            {tool.needs.anyHost && <p className="m-0">Any website the agent sends it to</p>}
            {tool.needs.hosts.length === 0 && !tool.needs.anyHost && (
              <p className="m-0">Nothing over the network once it is running.</p>
            )}
            {tool.needs.files && <p className="m-0 break-words">{tool.needs.files}</p>}
            <p className="m-0 text-[13px] text-ink2">{RUNS[tool.runs]}</p>
          </div>
        </Section>

        <Section title="Can it run here">
          {tool.places.length === 0 ? (
            <p className="m-0 text-sm text-ink2">Krama has nowhere to check yet.</p>
          ) : (
            <Card className="overflow-hidden">
              <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
                {tool.places.map((p) => {
                  const v = VERDICT[p.verdict];
                  return (
                    <li key={`${p.kind}:${p.id ?? p.label}`} className="flex flex-col gap-1 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="min-w-0 text-sm break-words">{p.label}</span>
                        <Badge tone={v.tone}>{v.label}</Badge>
                      </div>
                      {p.reasons.map((r) => (
                        <p key={r} className="m-0 text-[13px] break-words text-ink2">
                          {r}
                        </p>
                      ))}
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}
        </Section>

        <Section title="Used by">
          {tool.usedBy.length === 0 ? (
            <p className="m-0 text-sm text-ink2">No agent has it yet.</p>
          ) : (
            <Card className="overflow-hidden">
              <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
                {tool.usedBy.map((u) => {
                  const words = (
                    <>
                      <span className="text-sm break-words">
                        {u.agent} in {u.pack}
                      </span>
                      <span className="text-[13px] text-ink2">
                        {u.where === 'studio' ? 'Draft in the Studio' : 'Pack in use'}
                        {u.version ? `, version ${u.version}` : ''}
                      </span>
                    </>
                  );
                  return (
                    <li key={`${u.where}:${u.pack}:${u.agent}:${u.entry}`}>
                      {u.where === 'studio' ? (
                        <Link
                          to="/studio/p/$name/agent/$agentId"
                          params={{ name: u.pack, agentId: u.agent }}
                          className="flex min-h-12 flex-col gap-0.5 p-3 text-ink no-underline transition-colors duration-150 hover:bg-hover"
                        >
                          {words}
                        </Link>
                      ) : (
                        <div className="flex flex-col gap-0.5 p-3">{words}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}
        </Section>

        <Details tool={tool} author={author} />
      </div>

      <AllowDialog
        tool={tool}
        open={asking === 'allow'}
        busy={update.isPending}
        onCancel={() => !update.isPending && setAsking(undefined)}
        onConfirm={() => decide({ status: 'allowed' }, `${tool.name} is allowed`)}
      />
      <ConfirmDialog
        open={asking === 'block'}
        title={`Block ${tool.name}?`}
        confirmLabel="Block tool"
        busy={update.isPending}
        onCancel={() => !update.isPending && setAsking(undefined)}
        onConfirm={() => decide({ status: 'blocked' }, `${tool.name} is blocked`)}
      >
        <p className="m-0">{usedBySentence(tool.usedBy)}</p>
        <p className="m-0 mt-2">
          Their packs keep their own copy. The Studio will say it is blocked.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === 'remove'}
        title={`Remove ${tool.name}?`}
        confirmLabel="Remove tool"
        busy={remove.isPending}
        onCancel={() => !remove.isPending && setAsking(undefined)}
        onConfirm={() =>
          remove.mutate(tool.id, {
            onSuccess: () => {
              toast.ok(`${tool.name} removed`);
              setAsking(undefined);
              void navigate({ to: '/tools' });
            },
            onError: (e) => toast.error('It was not removed', said(e)),
          })
        }
      >
        <p className="m-0">
          It is no longer offered here. The agents that have it keep their own copy.
        </p>
      </ConfirmDialog>
    </Page>
  );
}

/** What an administrator agrees to, put in front of them before a tool is allowed. */
function AllowDialog({
  tool,
  open,
  busy,
  onCancel,
  onConfirm,
}: {
  tool: ToolDetail;
  open: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const risk = RISK[tool.risk];
  const hosts = [...tool.needs.hosts, ...(tool.update?.newHosts ?? [])].filter(
    (h, i, all) => all.indexOf(h) === i,
  );
  const secrets = [
    ...tool.needs.secrets.map((s) => s.variable),
    ...(tool.update?.newSecrets ?? []),
  ].filter((s, i, all) => all.indexOf(s) === i);
  const row = (label: string, body: ReactNode) => (
    <div className="flex flex-col gap-0.5">
      <dt className="label">{label}</dt>
      <dd className="m-0 text-sm break-words text-ink">{body}</dd>
    </div>
  );
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={`Allow ${tool.name}?`}
      footer={
        <>
          <Button onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={onConfirm}>
            Allow tool
          </Button>
        </>
      }
    >
      <dl className="m-0 flex flex-col gap-3 pb-2">
        {row(
          'What it can do',
          <>
            {risk.sentence}
            {tool.riskNote && <> {tool.riskNote}</>}
            {tool.update?.riskRaised && <> It can do more than before.</>}
          </>,
        )}
        {row(
          'What it reaches',
          <>
            {hosts.length > 0 && <span className="measured break-all">{hosts.join(', ')}</span>}
            {hosts.length > 0 && tool.needs.anyHost && <br />}
            {tool.needs.anyHost && 'Any website the agent sends it to'}
            {hosts.length === 0 && !tool.needs.anyHost && 'Nothing over the network'}
          </>,
        )}
        {row(
          'What it needs',
          secrets.length > 0 ? (
            <span className="measured break-all">{listWords(secrets)}</span>
          ) : (
            'No key or password'
          ),
        )}
        {row('Where it runs', RUNS[tool.runs])}
        {row(
          'Version',
          <span className="measured break-all">{tool.update?.version ?? tool.version}</span>,
        )}
      </dl>
      <p className="m-0 pb-2 text-[13px] text-ink3">
        This version is kept. A newer one is never taken without being allowed again.
      </p>
    </Dialog>
  );
}

/** The second level: how it is started, what it runs on, and what Krama writes into an agent for each backend. */
function Details({ tool, author }: { tool: ToolDetail; author: boolean }) {
  const runtime = [
    tool.needs.runtime.node ? `Node ${tool.needs.runtime.node} or newer` : undefined,
    tool.needs.runtime.binaries?.length
      ? `Programs: ${tool.needs.runtime.binaries.join(', ')}`
      : undefined,
  ].filter(Boolean);
  const os = { linux: 'Linux', macos: 'macOS', windows: 'Windows' } as const;
  return (
    <Disclosure title="Details" summary={`Version ${tool.version}`}>
      <div className="flex flex-col gap-6">
        <dl className="m-0 grid gap-x-6 gap-y-4 sm:grid-cols-2">
          <Fact label="Version" wrap>
            <span className="measured">{tool.version}</span>
          </Fact>
          <Fact label="Comes from">{ORIGIN[tool.origin]}</Fact>
          {tool.homepage && (
            <Fact label="Home page" wrap>
              <a href={tool.homepage} target="_blank" rel="noreferrer" className="break-all">
                {tool.homepage}
              </a>
            </Fact>
          )}
          <div className="flex min-w-0 flex-col gap-0.5 sm:col-span-2">
            <dt className="label">
              {tool.server.kind === 'stdio' ? 'How it is started' : 'Where it is reached'}
            </dt>
            <dd className="measured m-0 text-xs break-all text-ink">{startedBy(tool)}</dd>
          </div>
          <Fact label="Needs on the machine" wrap>
            {runtime.length > 0 ? runtime.join('. ') : 'Nothing special'}
          </Fact>
          <Fact label="Runs on" wrap>
            {tool.needs.os?.length ? listWords(tool.needs.os.map((o) => os[o])) : 'Any system'}
          </Fact>
          {(tool.allowedBy || tool.allowedAt) && (
            <Fact label="Allowed" wrap>
              {tool.allowedBy && <span className="measured">{tool.allowedBy}</span>}
              {tool.allowedBy && tool.allowedAt && ', '}
              {tool.allowedAt && relativeTime(tool.allowedAt)}
            </Fact>
          )}
          {tool.addedBy && (
            <Fact label="Added by" wrap>
              <span className="measured">{tool.addedBy}</span>
            </Fact>
          )}
        </dl>
        <div className="flex flex-col gap-2 border-t border-line pt-4">
          <h3 className="m-0 text-sm font-medium">What Krama writes for a backend</h3>
          {tool.required ? (
            <p className="m-0 text-[13px] text-ink2">
              Krama gives this tool to the agents that need it when it starts them. It cannot be
              blocked or removed.
            </p>
          ) : tool.status !== 'allowed' ? (
            <p className="m-0 text-[13px] text-ink2">Krama shows this once the tool is allowed.</p>
          ) : !author ? (
            <p className="m-0 text-[13px] text-ink2">
              A person who builds packs or agents can see this.
            </p>
          ) : (
            <RenderFor toolId={tool.id} />
          )}
        </div>
      </div>
    </Disclosure>
  );
}

function RenderFor({ toolId }: { toolId: string }) {
  const id = useId();
  const render = useRenderTool();
  const [backend, setBackend] = useState('');
  const [windows, setWindows] = useState(false);
  const out: RenderedTool | undefined = render.data;
  const ask = (b: string, w: boolean) => {
    if (b) render.mutate({ id: toolId, backend: b, windows: w });
  };
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <label htmlFor={id} className="text-[13px] font-medium text-ink">
          Backend
        </label>
        <Select
          id={id}
          value={backend}
          onChange={(e) => {
            setBackend(e.target.value);
            ask(e.target.value, windows);
          }}
          className="w-full sm:max-w-xs"
        >
          <option value="">Choose a backend</option>
          {TOOL_BACKENDS.map((b) => (
            <option key={b.id} value={b.id}>
              {b.label}
            </option>
          ))}
        </Select>
      </div>
      <label className="flex min-h-11 items-center gap-2.5 text-sm sm:min-h-0">
        <Checkbox
          checked={windows}
          onChange={(e) => {
            setWindows(e.target.checked);
            ask(backend, e.target.checked);
          }}
        />
        The agent runs on a Windows machine
      </label>
      {render.isPending && <Skeleton className="h-24" />}
      {render.isError && (
        <Notice
          tone="bad"
          action={
            <Button size="sm" onClick={() => ask(backend, windows)}>
              Try again
            </Button>
          }
        >
          {said(render.error)}
        </Notice>
      )}
      {out && !render.isPending && (
        <div className="flex flex-col gap-2">
          <pre className="measured m-0 well p-3 text-xs break-all whitespace-pre-wrap text-ink">
            {JSON.stringify({ [out.name]: out.entry }, null, 2)}
          </pre>
          {out.secrets.length > 0 && (
            <p className="m-0 text-[13px] text-ink2">
              Bind a secret for:{' '}
              <span className="measured break-all">{out.secrets.join(', ')}</span>
            </p>
          )}
          {out.notes.map((n) => (
            <p key={n} className="m-0 text-[13px] text-ink2">
              {n}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
