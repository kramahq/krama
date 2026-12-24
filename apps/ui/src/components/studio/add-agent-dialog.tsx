import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/base/input';
import { Checkbox } from '@/components/ui/primitives';
import { Textarea } from '@/components/ui/base/textarea';
import { Link, useNavigate } from '@tanstack/react-router';
import type {
  CatalogueAgent,
  StudioChange,
  StudioDocument,
  StudioOptions,
} from '@kramahq/contract';
import { Bot, GitBranch, Globe, Search, UserPlus } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { useGitHome } from '@/api/git-home';
import type { StudioChanges } from '@/api/studio';
import { ChoiceList } from '@/components/ui/choice-list';
import { AgentPicker } from './agent-picker';
import { Dialog } from '@/components/ui/overlay';
import { Button, Disclosure, Field, Notice } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import {
  agentIdFrom,
  agentIdProblem,
  possibleCallees,
  roleOf,
  capitalise,
  studioFieldErrors,
} from '@/lib/studio';

export interface AddAgentDialogProps {
  open: boolean;
  onClose: () => void;
  /** The pack's name: a new agent's page is `/studio/p/$name/agent/$id`. */
  name: string;
  /** The draft: who is on the team, so "an agent already on this team" offers only those that make no loop. */
  document: StudioDocument;
  /** `secrets` for an agent someone else runs. */
  options: StudioOptions;
  /** The pack's change queue; the dialog awaits `send` to show the server's errors. */
  changes: StudioChanges;
  /** The agent that will call the new one. */
  caller: string;
}

type Kind = 'new' | 'team' | 'catalogue' | 'git' | 'external';

/** "Add an agent <caller> can call" (UI-SPEC 5.1.2). */
export function AddAgentDialog(props: AddAgentDialogProps) {
  if (!props.open) return null;
  // A new form each time it opens.
  return <AddAgentForm key={props.caller} {...props} />;
}

/** An id for an agent from git: the last folder of `repo@ref#dir`, else the repository's name. */
function idFromGit(address: string): string {
  const [repo = '', dir = ''] = address.split('#');
  const folder = dir.split('/').filter(Boolean).pop();
  const name = folder ?? repo.split('@')[0]?.split('/').filter(Boolean).pop() ?? '';
  return agentIdFrom(name.replace(/\.git$/, ''));
}

/** An id for an agent someone else runs: the first words of what it does. */
const idFromWords = (text: string): string =>
  agentIdFrom(text.split(/\s+/).filter(Boolean).slice(0, 3).join(' '));

function AddAgentForm({ onClose, name, document, options, changes, caller }: AddAgentDialogProps) {
  const id = useId();
  const toast = useToast();
  const navigate = useNavigate();
  const outline = document.outline;
  const callerRole = roleOf(outline, caller);
  const team = possibleCallees(outline, caller);

  const [kind, setKind] = useState<Kind>('new');
  const [role, setRole] = useState('');
  const [description, setDescription] = useState('');
  const [teamAgent, setTeamAgent] = useState<string | undefined>(team[0]?.id);
  const [catalogueAgent, setCatalogueAgent] = useState<CatalogueAgent>();
  const [gitAddress, setGitAddress] = useState('');
  const [cardUrl, setCardUrl] = useState('');
  const [externalWhat, setExternalWhat] = useState('');
  const [tokenSecret, setTokenSecret] = useState('');
  const [hint, setHint] = useState('');
  const gitHome = useGitHome();
  const hasHome = (gitHome.data?.repositories.length ?? 0) > 0;
  const [independent, setIndependent] = useState(false);
  // The id follows what the person wrote until they open it and write their own.
  const [ownId, setOwnId] = useState<string>();
  const [editId, setEditId] = useState(false);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ fields: Record<string, string>; other?: string }>({
    fields: {},
  });

  const madeId =
    kind === 'new'
      ? agentIdFrom(role)
      : kind === 'catalogue'
        ? agentIdFrom(catalogueAgent?.name ?? '')
        : kind === 'git'
          ? idFromGit(gitAddress)
          : kind === 'external'
            ? idFromWords(externalWhat)
            : '';
  const agentId = ownId ?? madeId;
  const taken = outline.agents.some((a) => a.id === agentId);

  // What is wrong before anything is sent, said as what to do. Shown after the first try.
  const local: Record<string, string | undefined> = {
    role: kind === 'new' && !role.trim() ? 'Say what it is called' : undefined,
    id:
      kind === 'team' || (!agentId && ownId === undefined)
        ? undefined
        : taken
          ? `There is already an agent called ${agentId}`
          : agentIdProblem(agentId),
    source: kind === 'git' && !gitAddress.trim() ? 'Give the address of its folder' : undefined,
    agentCardUrl:
      kind === 'external' && !/^https:\/\/\S+$/.test(cardUrl.trim())
        ? 'Give the https address of its agent card'
        : undefined,
    description:
      kind === 'external' && !externalWhat.trim() ? 'Say in a sentence what it does' : undefined,
    agent:
      (kind === 'team' && !teamAgent) || (kind === 'catalogue' && !catalogueAgent)
        ? 'Choose an agent'
        : undefined,
  };
  const problem = (field: string) => errors.fields[field] ?? (tried ? local[field] : undefined);

  function change(): StudioChange | undefined {
    const calledBy = [{ agent: caller, ...(hint.trim() ? { hint: hint.trim() } : {}) }];
    switch (kind) {
      case 'team':
        return teamAgent
          ? {
              op: 'connect',
              caller,
              agent: teamAgent,
              ...(hint.trim() ? { hint: hint.trim() } : {}),
            }
          : undefined;
      case 'new':
        return {
          op: 'addAgent',
          id: agentId,
          agent: {
            kind: 'new',
            role: role.trim(),
            ...(description.trim() ? { description: description.trim() } : {}),
          },
          calledBy,
        };
      case 'catalogue':
        return catalogueAgent
          ? {
              op: 'addAgent',
              id: agentId,
              agent: { kind: 'catalogue', agent: catalogueAgent.id },
              calledBy,
            }
          : undefined;
      case 'git':
        return {
          op: 'addAgent',
          id: agentId,
          agent: { kind: 'git', source: gitAddress.trim() },
          calledBy,
        };
      case 'external':
        return {
          op: 'addAgent',
          id: agentId,
          agent: {
            kind: 'external',
            agentCardUrl: cardUrl.trim(),
            description: externalWhat.trim(),
            ...(tokenSecret ? { tokenSecret, auth: 'bearer' as const } : {}),
          },
          calledBy,
        };
    }
  }

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    setTried(true);
    if (busy || Object.values(local).some(Boolean)) return;
    const c = change();
    if (!c) return;
    setBusy(true);
    setErrors({ fields: {} });
    try {
      const alone = kind === 'new' && hasHome && independent;
      const result = await changes.send(alone ? [c, { op: 'makeIndependent', agent: agentId }] : c);
      const shown =
        kind === 'team'
          ? roleOf(outline, teamAgent)
          : kind === 'new'
            ? role.trim()
            : kind === 'catalogue'
              ? (catalogueAgent?.name ?? agentId)
              : agentId;
      const write = alone ? result.home?.[0] : undefined;
      if (write && write.push.state !== 'pushed')
        toast.ok(
          'Added. It is saved here and not pushed yet.',
          'Settings, Git home shows where it stands.',
        );
      else toast.ok(`${capitalise(shown)} added`);
      onClose();
      if (kind === 'new')
        void navigate({ to: '/studio/p/$name/agent/$agentId', params: { name, agentId } });
    } catch (err) {
      const r = studioFieldErrors(err);
      // The server names the source's fields by their place in the change (`agent.agent` is `agent`); the form has one
      // field for each.
      const fields = { ...r.fields };
      setErrors({ fields, ...(r.other ? { other: r.other } : {}) });
      // A refusal of a field the form does not show goes to the top.
      const shownFields = ['role', 'id', 'source', 'agentCardUrl', 'description', 'agent', 'hint'];
      const unshown = Object.entries(fields).filter(([k]) => !shownFields.includes(k));
      if (unshown.length > 0)
        setErrors({
          fields,
          other: [r.other, ...unshown.map(([, m]) => m)].filter(Boolean).join(' '),
        });
    } finally {
      setBusy(false);
    }
  }

  const choices = [
    {
      value: 'new' as const,
      title: 'A new agent',
      help: 'Describe what it does; you can write its instructions next.',
      icon: <UserPlus />,
    },
    ...(team.length > 0
      ? [
          {
            value: 'team' as const,
            title: 'An agent already on this team',
            help: `One ${callerRole} does not call yet.`,
            icon: <Bot />,
          },
        ]
      : []),
    {
      value: 'catalogue' as const,
      title: 'An agent from the catalogue',
      help: 'Find one by what it does.',
      icon: <Search />,
    },
  ];
  const more = [
    {
      value: 'git' as const,
      title: 'An agent in a git repository',
      help: 'Its folder in a repository, at a version.',
      icon: <GitBranch />,
    },
    {
      value: 'external' as const,
      title: 'An agent someone else runs',
      help: 'Reached at the address of its agent card.',
      icon: <Globe />,
    },
  ];

  /** The id the agent gets, made from what was written, with a way to write it yourself. */
  const idRow = kind !== 'team' && (agentId || editId) && (
    <div className="flex flex-col gap-1.5">
      {editId ? (
        <Field
          label="Its id"
          htmlFor={`${id}-id`}
          hint="Start with a letter; use lowercase letters, digits and hyphens."
          error={problem('id')}
        >
          <Input
            id={`${id}-id`}
            value={agentId}
            maxLength={63}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => setOwnId(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))}
            aria-invalid={!!problem('id')}
            className="measured w-full"
          />
        </Field>
      ) : (
        <>
          <p className="m-0 flex flex-wrap items-center gap-x-2 text-[13px] text-ink3">
            <span>Its id</span>
            <span className="measured break-all text-ink2">{agentId}</span>
            <Button
              variant="ghost"
              size="sm"
              className="hit -my-1 px-2"
              onClick={() => {
                setOwnId(agentId);
                setEditId(true);
              }}
            >
              Edit
            </Button>
          </p>
          {problem('id') && (
            <p role="alert" className="m-0 text-[13px] text-bad">
              {problem('id')}
            </p>
          )}
        </>
      )}
    </div>
  );

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title={`Add an agent ${callerRole} can call`}
      width="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void submit()}>
            Add agent
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-5 pb-2" onSubmit={(e) => void submit(e)} noValidate>
        {errors.other && <Notice tone="bad">{errors.other}</Notice>}
        <div className="flex flex-col gap-2">
          <ChoiceList
            label="What to add"
            value={kind}
            onChange={(k) => {
              setKind(k);
              setOwnId(undefined);
              setEditId(false);
              setErrors({ fields: {} });
            }}
            options={choices}
          />
          <Disclosure
            title="More options"
            summary="From git, or run by someone else"
            defaultOpen={kind === 'git' || kind === 'external'}
          >
            <ChoiceList
              label="More kinds of agent"
              value={kind}
              onChange={(k) => {
                setKind(k);
                setOwnId(undefined);
                setEditId(false);
                setErrors({ fields: {} });
              }}
              options={more}
            />
          </Disclosure>
        </div>

        <div className="flex flex-col gap-4 border-t border-line pt-4">
          {kind === 'new' && (
            <>
              <div className="flex flex-col gap-1.5">
                <Field label="What is it called?" htmlFor={`${id}-role`} error={problem('role')}>
                  <Input
                    id={`${id}-role`}
                    value={role}
                    maxLength={80}
                    placeholder="Fact checker"
                    onChange={(e) => setRole(e.target.value)}
                    aria-invalid={!!problem('role')}
                    className="w-full"
                  />
                </Field>
                {idRow}
              </div>
              <Field
                label="What does it do?"
                htmlFor={`${id}-what`}
                optional
                error={problem('description')}
              >
                <Textarea
                  id={`${id}-what`}
                  rows={2}
                  maxLength={500}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full"
                />
              </Field>
              {hasHome && (
                <label className="flex min-h-11 cursor-pointer items-center gap-3 self-start text-sm">
                  <Checkbox
                    checked={independent}
                    onChange={(e) => setIndependent(e.target.checked)}
                  />
                  Make it independent, so other packs can use it too
                </label>
              )}
            </>
          )}

          {kind === 'team' && (
            <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
              <legend className="mb-1.5 p-0 text-[13px] font-medium text-ink">Which agent</legend>
              <ChoiceList
                label="Which agent"
                value={teamAgent}
                onChange={setTeamAgent}
                options={team.map((a) => ({
                  value: a.id,
                  title: a.role || a.id,
                  help: a.description || undefined,
                }))}
              />
              {problem('agent') && (
                <p role="alert" className="m-0 text-[13px] text-bad">
                  {problem('agent')}
                </p>
              )}
            </fieldset>
          )}

          {kind === 'catalogue' && (
            <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
              <legend className="mb-1.5 p-0 text-[13px] font-medium text-ink">Which agent</legend>
              <AgentPicker
                chosen={catalogueAgent}
                onChoose={(a) => {
                  setCatalogueAgent(a);
                  setOwnId(undefined);
                  setEditId(false);
                }}
                error={problem('agent')}
              />
              {idRow}
            </fieldset>
          )}

          {kind === 'git' && (
            <div className="flex flex-col gap-1.5">
              <Field
                label="Address"
                htmlFor={`${id}-git`}
                hint="repository@version#folder"
                error={problem('source')}
              >
                <Input
                  id={`${id}-git`}
                  value={gitAddress}
                  placeholder="github.com/acme/agents@v1.2.0#workers/reviewer"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setGitAddress(e.target.value)}
                  aria-invalid={!!problem('source')}
                  className="measured w-full"
                />
              </Field>
              {idRow}
            </div>
          )}

          {kind === 'external' && (
            <>
              <Field
                label="Address of its agent card"
                htmlFor={`${id}-card`}
                error={problem('agentCardUrl')}
              >
                <Input
                  id={`${id}-card`}
                  type="url"
                  inputMode="url"
                  value={cardUrl}
                  placeholder="https://"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setCardUrl(e.target.value)}
                  aria-invalid={!!problem('agentCardUrl')}
                  className="measured w-full"
                />
              </Field>
              <div className="flex flex-col gap-1.5">
                <Field label="What it does" htmlFor={`${id}-ext`} error={problem('description')}>
                  <Textarea
                    id={`${id}-ext`}
                    rows={2}
                    maxLength={500}
                    value={externalWhat}
                    onChange={(e) => setExternalWhat(e.target.value)}
                    aria-invalid={!!problem('description')}
                    className="w-full"
                  />
                </Field>
                {idRow}
              </div>
              <Disclosure
                quiet
                title="It needs a token"
                defaultOpen={!!tokenSecret}
                summary={tokenSecret ? `From ${tokenSecret}` : undefined}
              >
                <Field
                  label="The secret that holds its token"
                  htmlFor={`${id}-secret`}
                  hint={
                    options.secrets.length === 0 ? (
                      <>
                        No secrets are kept here yet. Add one in{' '}
                        <Link to="/settings/credentials">Credentials</Link>.
                      </>
                    ) : (
                      "The secret's value is never entered here or stored in the pack."
                    )
                  }
                  error={problem('tokenSecret')}
                >
                  <Select
                    id={`${id}-secret`}
                    value={tokenSecret}
                    onChange={(e) => setTokenSecret(e.target.value)}
                    className="w-full"
                    disabled={options.secrets.length === 0}
                  >
                    <option value="">No token</option>
                    {options.secrets.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </Select>
                </Field>
              </Disclosure>
            </>
          )}

          <Field
            label={`When should ${callerRole} call it?`}
            htmlFor={`${id}-hint`}
            optional
            error={problem('hint')}
          >
            <Textarea
              id={`${id}-hint`}
              rows={2}
              maxLength={500}
              value={hint}
              onChange={(e) => setHint(e.target.value)}
              className="w-full"
            />
          </Field>
        </div>
      </form>
    </Dialog>
  );
}
