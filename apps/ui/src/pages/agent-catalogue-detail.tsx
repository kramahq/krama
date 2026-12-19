import type { CatalogueAgentDetail, ToolPlace, ToolStatus } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { Link, useParams } from '@tanstack/react-router';
import { Check, CircleHelp, SearchX, X } from 'lucide-react';
import { useState } from 'react';
import { useCatalogueAgent, useUpdateCatalogueAgent } from '@/api/agent-catalogue';
import { useMe } from '@/api/queries';
import { GitHomeAgentPanel } from '@/components/git-home-agent-panel';
import { ConfirmDialog } from '@/components/ui/overlay';
import {
  BackLink,
  Badge,
  Button,
  Card,
  Disclosure,
  EmptyState,
  Notice,
  Page,
  PageHeader,
  Section,
  Skeleton,
  buttonStyle,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { AGENT_RISK, COST, WRITES } from '@/lib/agent-words';
import { relativeTime } from '@/lib/format';
import { isAdmin } from '@/lib/roles';
import { STATUS, VERDICT } from '@/lib/tool-words';
import { CatalogueAgentBadges } from './agent-catalogue';
import { LoadError } from './errors';

const said = (e: unknown) =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Try again in a moment.';

const back = (
  <BackLink>
    <Link to="/agent-catalogue">Find an agent</Link>
  </BackLink>
);

/** `repo@commit#dir` into its three parts, when it splits safely: the last `@` before the `#`. */
function splitGit(ref: string): { repository: string; commit: string; directory?: string } | null {
  const hash = ref.indexOf('#');
  const head = hash < 0 ? ref : ref.slice(0, hash);
  const at = head.lastIndexOf('@');
  if (at <= 0 || at === head.length - 1) return null;
  const directory = hash < 0 ? undefined : ref.slice(hash + 1);
  return {
    repository: head.slice(0, at),
    commit: head.slice(at + 1),
    ...(directory ? { directory } : {}),
  };
}

const VERDICT_ICON: Record<ToolPlace['verdict'], typeof Check> = {
  yes: Check,
  no: X,
  unknown: CircleHelp,
};

/**
 * One agent of the catalogue. The top is for a person choosing an agent: what it does, what it can change, what it
 * needs and whether it can run here. Below it, for an administrator: allow or block it, and where it is used.
 */
export function AgentCatalogueDetailPage() {
  const { id } = useParams({ from: '/agent-catalogue/$id' });
  const query = useCatalogueAgent(id);
  const me = useMe();
  const admin = isAdmin(me.data?.roles);

  if (query.isError) {
    const missing = query.error instanceof ApiError && query.error.status === 404;
    return (
      <Page width="narrow">
        <PageHeader title="Agent" back={back} />
        {missing ? (
          <EmptyState
            icon={<SearchX aria-hidden />}
            title="There is no such agent"
            action={
              <Link to="/agent-catalogue" className={buttonStyle()}>
                Find an agent
              </Link>
            }
          >
            The link may be old, or the agent may have been removed.
          </EmptyState>
        ) : (
          <LoadError error={query.error} retry={() => void query.refetch()} />
        )}
      </Page>
    );
  }
  if (!query.data)
    return (
      <Page width="narrow">
        <PageHeader title="Agent" back={back} />
        <div className="flex flex-col gap-6" aria-busy="true">
          <Skeleton className="h-16 rounded-card" />
          <Skeleton className="h-28 rounded-card" />
          <Skeleton className="h-28 rounded-card" />
        </div>
      </Page>
    );
  return <AgentView key={query.data.id} agent={query.data} admin={admin} />;
}

function AgentView({ agent, admin }: { agent: CatalogueAgentDetail; admin: boolean }) {
  const part = agent.kind === 'part_of_pack';
  const risk = AGENT_RISK[agent.risk];
  const toolsWaiting = agent.tools.some((t) => t.status && t.status !== 'allowed');
  // The person's one action, unless an administrator has a decision to make first.
  const adminAsked = admin && (agent.status !== 'allowed' || !!agent.update);

  return (
    <Page width="narrow">
      <PageHeader title={agent.name} sub={agent.purpose} back={back} />

      <div className="flex flex-col gap-8">
        {part && <PartOfPackNotice agent={agent} />}
        <div className="flex flex-col gap-2">
          <CatalogueAgentBadges agent={agent} />
          <OriginLine agent={agent} />
        </div>

        {agent.description && (
          <Section title="What it does">
            <p className="m-0 text-sm break-words whitespace-pre-line text-ink">
              {agent.description}
            </p>
          </Section>
        )}

        <Section title="What it can change">
          <div className="flex flex-col gap-2">
            <div>
              <Badge tone={risk.tone}>{risk.label}</Badge>
            </div>
            <p className="m-0 text-sm break-words text-ink">
              {risk.sentence}
              {agent.riskNote && <> {agent.riskNote}</>}
            </p>
          </div>
        </Section>

        <Section title="What it needs">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <h3 className="m-0 text-sm font-medium">Tools</h3>
              {agent.tools.length === 0 ? (
                <p className="m-0 text-sm text-ink2">It carries no tools.</p>
              ) : (
                <Card className="overflow-hidden">
                  <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
                    {agent.tools.map((t) => {
                      const words = (
                        <>
                          <span className="min-w-0 text-sm break-words">{t.label}</span>
                          {t.status && (
                            <Badge tone={STATUS[t.status].tone}>{STATUS[t.status].label}</Badge>
                          )}
                        </>
                      );
                      const row =
                        'flex min-h-12 flex-wrap items-center justify-between gap-2 p-3 text-ink';
                      return (
                        <li key={t.name}>
                          {t.tool ? (
                            <Link
                              to="/tools/$id"
                              params={{ id: t.tool }}
                              className={`${row} no-underline transition-colors duration-150 hover:bg-hover`}
                            >
                              {words}
                            </Link>
                          ) : (
                            <div className={row}>{words}</div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </Card>
              )}
              {toolsWaiting && (
                <p className="m-0 text-[13px] text-ink2">
                  A tool it carries is not allowed here. It has to be allowed before this agent can
                  be added to a team.
                </p>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <h3 className="m-0 text-sm font-medium">Secrets</h3>
              {agent.secrets.length === 0 ? (
                <p className="m-0 text-sm text-ink2">It needs no key or password.</p>
              ) : (
                <>
                  <Card className="overflow-hidden">
                    <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
                      {agent.secrets.map((s) => (
                        <li key={s.variable} className="flex flex-col gap-0.5 p-3">
                          <span className="measured text-sm break-all">{s.variable}</span>
                          {s.description && (
                            <span className="text-[13px] break-words text-ink2">
                              {s.description}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </Card>
                  <p className="m-0 text-[13px] text-ink3">
                    Names only. A value is never shown here.
                  </p>
                </>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <h3 className="m-0 text-sm font-medium">Cost</h3>
              <p className="m-0 text-sm break-words text-ink">
                {COST[agent.cost.level]}
                {agent.cost.note && <span className="text-ink2">. {agent.cost.note}</span>}
              </p>
            </div>
          </div>
        </Section>

        <Section title="Can it run here">
          {agent.places.length === 0 ? (
            <p className="m-0 text-sm text-ink2">Krama has nowhere to check yet.</p>
          ) : (
            <Card className="overflow-hidden">
              <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
                {agent.places.map((p) => {
                  const v = VERDICT[p.verdict];
                  const Icon = VERDICT_ICON[p.verdict];
                  return (
                    <li key={`${p.kind}:${p.id ?? p.label}`} className="flex flex-col gap-1 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="min-w-0 text-sm break-words">{p.label}</span>
                        <Badge tone={v.tone}>
                          <Icon className="size-3.5" aria-hidden />
                          {v.label}
                        </Badge>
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

        {!part && <SourceDetails agent={agent} />}

        <div className="flex flex-col gap-3">
          <p className="m-0 text-sm text-ink2">{WRITES[agent.source.kind]}</p>
          {!part && agent.status === 'allowed' && (
            <Link
              to="/studio"
              className={`${buttonStyle({ variant: adminAsked ? 'secondary' : 'primary', size: 'lg' })} w-full sm:w-auto sm:self-start`}
            >
              Add it to a team in the Studio
            </Link>
          )}
        </div>

        {agent.origin === 'home' && !part && <GitHomeAgentPanel id={agent.id} />}

        {part ? null : admin ? (
          <AdminPart agent={agent} />
        ) : (
          <p className="m-0 border-t border-line pt-4 text-[13px] text-ink3">
            An administrator allows or blocks agents.
          </p>
        )}
      </div>
    </Page>
  );
}

/** An agent that is part of a pack: read only, and what to do to use it elsewhere. */
function PartOfPackNotice({ agent }: { agent: CatalogueAgentDetail }) {
  const of = agent.partOf;
  const pack = of?.pack ?? 'a pack';
  return (
    <Notice>
      <p className="m-0 break-words">
        This agent is part of the pack {pack}. It belongs to that pack and cannot be added to
        another one.
      </p>
      {of?.where === 'installed' ? (
        <p className="m-0 mt-2">Copy the pack into the Studio to change it.</p>
      ) : (
        <p className="m-0 mt-2">
          To use it elsewhere, open the pack and make the agent independent.
        </p>
      )}
      {of?.where === 'studio' && (
        <Link
          to="/studio/p/$name"
          params={{ name: of.pack }}
          className={`${buttonStyle({ variant: 'secondary' })} mt-3 max-w-full`}
        >
          <span className="truncate">Open {of.pack}</span>
        </Link>
      )}
    </Notice>
  );
}

/** Where an independent agent was made or found. */
function OriginLine({ agent }: { agent: CatalogueAgentDetail }) {
  if (agent.kind !== 'independent') return null;
  if (agent.origin === 'home')
    return <p className="m-0 text-sm text-ink2">Made here and kept in the git home.</p>;
  if (agent.origin === 'pack') {
    const n = agent.foundIn?.length ?? 0;
    if (n > 0)
      return (
        <p className="m-0 text-sm text-ink2">{`Found in ${n} ${n === 1 ? 'pack' : 'packs'} here.`}</p>
      );
  }
  return null;
}

/** For an administrator, one tap away: where the agent is kept, and the commit each pack pins. */
function SourceDetails({ agent }: { agent: CatalogueAgentDetail }) {
  const src = agent.source;
  const pins = agent.usedBy.filter((u) => u.ref);
  const commits = new Set(pins.map((u) => u.ref));
  const differs = (agent.origin === 'home' || agent.origin === 'pack') && commits.size > 1;
  const parts = src.kind === 'git' ? splitGit(src.git) : null;
  const code = 'measured m-0 block max-w-full text-xs break-all whitespace-pre-wrap text-ink';
  if (src.kind !== 'git' && src.kind !== 'external' && pins.length === 0) return null;
  return (
    <Disclosure title="Details">
      <div className="flex flex-col gap-4">
        {src.kind === 'git' && (
          <div className="flex flex-col gap-2">
            <p className="m-0 text-sm font-medium">Kept in git</p>
            {parts ? (
              <dl className="m-0 flex flex-col gap-1.5 text-[13px]">
                <div>
                  <dt className="text-ink3">Repository</dt>
                  <dd className="m-0">
                    <code className={code}>{parts.repository}</code>
                  </dd>
                </div>
                <div>
                  <dt className="text-ink3">Commit</dt>
                  <dd className="m-0">
                    <code className={code}>{parts.commit}</code>
                  </dd>
                </div>
                {parts.directory && (
                  <div>
                    <dt className="text-ink3">Directory</dt>
                    <dd className="m-0">
                      <code className={code}>{parts.directory}</code>
                    </dd>
                  </div>
                )}
              </dl>
            ) : (
              <code className={code}>{src.git}</code>
            )}
            {src.perBackend && (
              <p className="m-0 text-[13px] text-ink2">
                One directory for each backend; a pack is given the one for the backend it chooses.
              </p>
            )}
          </div>
        )}
        {src.kind === 'external' && (
          <div className="flex flex-col gap-2">
            <p className="m-0 text-sm font-medium">Run by someone else</p>
            <code className={code}>{src.agentCardUrl}</code>
            <p className="m-0 text-[13px] text-ink2">What is sent to it leaves this instance.</p>
          </div>
        )}
        {pins.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <p className="m-0 text-sm font-medium">Commit each pack uses</p>
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
              {pins.map((u) => (
                <li key={`${u.where}:${u.pack}:${u.agent}`} className="break-words">
                  {u.pack} ({u.agent}):{' '}
                  <span className="measured break-all">{(u.ref ?? '').slice(0, 8)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {differs && (
          <p className="m-0 text-[13px] text-ink2">
            These packs use different versions of this agent.
          </p>
        )}
      </div>
    </Disclosure>
  );
}

/** The administrator's part: allow or block, where it is used, and the way to its versions or its instructions. */
function AdminPart({ agent }: { agent: CatalogueAgentDetail }) {
  const toast = useToast();
  const update = useUpdateCatalogueAgent();
  const [blocking, setBlocking] = useState(false);
  const status = STATUS[agent.status];

  const decide = (to: ToolStatus, done: string) =>
    update.mutate(
      { id: agent.id, body: { status: to } },
      {
        onSuccess: () => {
          toast.ok(done);
          setBlocking(false);
        },
      },
    );

  const allowLabel =
    agent.status === 'allowed' ? (agent.update ? 'Allow again' : undefined) : 'Allow';

  return (
    <div className="flex flex-col gap-8 border-t border-line pt-6">
      <Section title="Allowed here?">
        <Card className="flex flex-col gap-3 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={status.tone}>{status.label}</Badge>
            {(agent.allowedBy || agent.allowedAt) && (
              <span className="text-[13px] break-words text-ink2">
                {agent.status === 'allowed' ? 'Allowed' : 'Decided'}
                {agent.allowedBy && (
                  <>
                    {' by '}
                    <span className="measured break-all">{agent.allowedBy}</span>
                  </>
                )}
                {agent.allowedAt && `, ${relativeTime(agent.allowedAt)}`}
              </span>
            )}
          </div>
          {agent.update && (
            <Notice tone="warn">
              A newer version (<span className="measured break-all">{agent.update.version}</span>)
              is available. Allow again to take it.
            </Notice>
          )}
          {update.isError && (
            <Notice tone="bad" title="That was not changed">
              {said(update.error)}
            </Notice>
          )}
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {allowLabel && (
              <Button
                variant="primary"
                size="lg"
                className="w-full sm:w-auto"
                busy={update.isPending && update.variables?.body.status === 'allowed'}
                disabled={update.isPending}
                onClick={() => decide('allowed', `${agent.name} is allowed`)}
              >
                {allowLabel}
              </Button>
            )}
            {agent.status !== 'blocked' && (
              <Button
                variant="secondary"
                size="lg"
                className="w-full sm:w-auto"
                disabled={update.isPending}
                onClick={() => setBlocking(true)}
              >
                Block
              </Button>
            )}
            {agent.status !== 'candidate' && (
              <Button
                variant="ghost"
                size="lg"
                className="w-full sm:w-auto"
                busy={update.isPending && update.variables?.body.status === 'candidate'}
                disabled={update.isPending}
                onClick={() => decide('candidate', `${agent.name} is not allowed`)}
              >
                Back to not allowed
              </Button>
            )}
          </div>
        </Card>
      </Section>

      <Section title="Where it is used">
        {agent.usedBy.length === 0 ? (
          <p className="m-0 text-sm text-ink2">
            {agent.usesTracked
              ? 'No team uses it yet.'
              : 'Krama cannot list the teams that have a copy. A copy in a pack has no link back to this agent.'}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            <Card className="overflow-hidden">
              <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
                {agent.usedBy.map((u) => {
                  const words = (
                    <>
                      <span className="text-sm break-words">
                        {u.agent} in {u.pack}
                      </span>
                      <span className="text-[13px] text-ink2">
                        {u.where === 'studio' ? 'In the Studio' : 'In use'}
                      </span>
                    </>
                  );
                  return (
                    <li key={`${u.where}:${u.pack}:${u.agent}`}>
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
            {!agent.usesTracked && (
              <p className="m-0 text-[13px] text-ink2">This list may be incomplete.</p>
            )}
          </div>
        )}
      </Section>

      {agent.origin === 'installed' ? (
        <Section title="Where it comes from">
          <div className="flex flex-col gap-3">
            {agent.source.kind === 'git' && (
              <p className="measured m-0 text-xs break-all text-ink">{agent.source.git}</p>
            )}
            <Link
              to="/agents/$definitionId"
              params={{ definitionId: agent.id }}
              className={`${buttonStyle({ variant: 'secondary', size: 'lg' })} w-full sm:w-auto sm:self-start`}
            >
              Versions, update and roll back
            </Link>
          </div>
        </Section>
      ) : (
        agent.instructions && (
          <Disclosure title="Its instructions" summary={`Version ${agent.version}`}>
            <pre className="measured m-0 rounded-control border border-line bg-panel p-3 text-xs break-words whitespace-pre-wrap text-ink">
              {agent.instructions}
            </pre>
          </Disclosure>
        )
      )}

      <ConfirmDialog
        open={blocking}
        title={`Block ${agent.name}?`}
        confirmLabel="Block agent"
        busy={update.isPending}
        onCancel={() => !update.isPending && setBlocking(false)}
        onConfirm={() => decide('blocked', `${agent.name} is blocked`)}
      >
        <p className="m-0">It can no longer be added to a team here.</p>
        <p className="m-0 mt-2">Teams that already have it keep their own copy.</p>
      </ConfirmDialog>
    </div>
  );
}
