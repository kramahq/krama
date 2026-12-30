import { Input } from '@/components/ui/base/input';
import type { StudioOutlineAgent, Tool } from '@kramahq/contract';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useMe } from '@/api/queries';
import type { StudioChanges } from '@/api/studio';
import { useTools, useUpdateTool } from '@/api/tools';
import { ToolAllowDialog } from '@/components/tool-allow-dialog';
import { ChoiceList } from '@/components/ui/choice-list';
import { Dialog } from '@/components/ui/overlay';
import { Badge, Button, Notice, Skeleton } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { isAdmin } from '@/lib/roles';
import { studioFieldErrors } from '@/lib/studio';
import { APPROVAL, RISK, listWords } from '@/lib/tool-words';

const useDebounced = <T,>(value: T, ms: number): T => {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
};

/** The secrets a tool needs, by variable: the required ones, which a person has to give the agent. */
const needed = (t: Tool): string[] =>
  t.needs.secrets.filter((s) => s.required).map((s) => s.variable);

/**
 * "Add a tool" on an agent: the tools allowed here, found by what they are for, added with one tap. Krama writes the
 * entry for the agent's backend from the catalogue. An administrator allows one that is not allowed yet right here; other
 * people are told to ask. Writing one by hand stays one step away.
 */
export function ToolPicker({
  agent,
  changes,
  onClose,
  onNeeds,
  onByHand,
}: {
  agent: StudioOutlineAgent;
  changes: StudioChanges;
  onClose: () => void;
  /** Told, once it is added, which variables of the tool the agent has no secret for yet. */
  onNeeds: (variables: string[]) => void;
  /** Opens the hand-written form instead. */
  onByHand: () => void;
}) {
  const toast = useToast();
  const [text, setText] = useState('');
  const q = useDebounced(text.trim(), 250);
  const tools = useTools(q ? { q } : {});
  const [chosen, setChosen] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string>();
  const me = useMe();
  const admin = isAdmin(me.data?.roles);
  const update = useUpdateTool();
  const [allowing, setAllowing] = useState<Tool>();

  const items = tools.data?.items ?? [];
  const has = new Set(agent.tools.map((t) => t.name));
  const allowed = items.filter((t) => t.status === 'allowed' && !t.required);
  const offered = allowed.filter((t) => !has.has(t.id));
  const waiting = items.filter((t) => t.status === 'candidate');
  const pick = offered.find((t) => t.id === chosen);

  const allow = (t: Tool) => {
    setRefused(undefined);
    update.mutate(
      { id: t.id, body: { status: 'allowed' } },
      {
        onSuccess: () => {
          toast.ok(`${t.name} is allowed`);
          // It moves up into the list, already chosen: allowing it here is on the way to adding it.
          if (!has.has(t.id)) setChosen(t.id);
        },
        onError: (e) =>
          setRefused(e instanceof Error ? e.message : 'It was not allowed. Try again.'),
        onSettled: () => setAllowing(undefined),
      },
    );
  };

  const add = async () => {
    if (!pick || busy) return;
    setBusy(true);
    setRefused(undefined);
    try {
      await changes.send({ op: 'useTool', agent: agent.id, tool: pick.id });
      const given = new Set(agent.secrets.map((s) => s.variable));
      const vars = needed(pick).filter((v) => !given.has(v));
      toast.ok(`${pick.name} added`, vars.length ? `It needs ${listWords(vars)}` : undefined);
      onClose();
      if (vars.length) onNeeds(vars);
    } catch (e) {
      const r = studioFieldErrors(e);
      setRefused(r.other ?? Object.values(r.fields)[0] ?? 'It was not added. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title="Add a tool"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={busy}
            disabled={!pick}
            aria-describedby={pick ? undefined : 'tool-picker-why'}
            onClick={() => void add()}
          >
            Add tool
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 pb-2">
        <label className="relative">
          <span className="sr-only">Search by what you need</span>
          <Input
            type="search"
            value={text}
            data-autofocus
            placeholder="Search, for example web search"
            autoCapitalize="none"
            autoCorrect="off"
            onChange={(e) => setText(e.target.value)}
          />
        </label>

        {refused && <Notice tone="bad">{refused}</Notice>}

        {tools.isPending ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            <Skeleton className="h-14 rounded-control" />
            <Skeleton className="h-14 rounded-control" />
            <Skeleton className="h-14 rounded-control" />
          </div>
        ) : tools.isError ? (
          <Notice
            tone="bad"
            title="The tools did not load"
            action={
              <Button size="sm" onClick={() => void tools.refetch()}>
                Try again
              </Button>
            }
          >
            {tools.error instanceof Error ? tools.error.message : 'Try again in a moment.'}
          </Notice>
        ) : offered.length > 0 ? (
          <div className="flex flex-col gap-3">
            <ChoiceList
              label="Tools allowed here"
              value={chosen}
              onChange={setChosen}
              options={offered.map((t) => ({
                value: t.id,
                title: (
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="break-words">{t.name}</span>
                    <Badge tone={RISK[t.risk].tone}>{RISK[t.risk].label}</Badge>
                  </span>
                ),
                help: t.purpose,
              }))}
            />
            {pick ? (
              <div
                className="flex flex-col gap-1 well p-3 text-[13px] text-ink2"
                aria-live="polite"
              >
                <span className="text-sm font-medium text-ink">{pick.name}</span>
                <span>{RISK[pick.risk].sentence}</span>
                <span>
                  {needed(pick).length > 0 ? (
                    <>
                      Needs: <span className="measured break-all">{needed(pick).join(', ')}</span>
                    </>
                  ) : (
                    'Needs nothing from you'
                  )}
                </span>
                <span>{APPROVAL[pick.approval]}</span>
              </div>
            ) : (
              <p id="tool-picker-why" className="m-0 text-[13px] text-ink3">
                Choose a tool to add
              </p>
            )}
          </div>
        ) : q && items.length === 0 ? (
          <p className="m-0 py-4 text-center text-sm text-ink">No tool fits &quot;{q}&quot;</p>
        ) : allowed.length > 0 ? (
          <p className="m-0 py-4 text-center text-sm text-ink">
            It already has every tool allowed here{q ? ' that fits this search' : ''}.
          </p>
        ) : (
          <div className="flex flex-col items-center gap-1 py-4 text-center">
            <p className="m-0 text-sm font-medium text-ink">
              {admin && waiting.length > 0
                ? 'Allow a tool below to add it'
                : 'No tool is allowed here yet'}
            </p>
            {!(admin && waiting.length > 0) && (
              <Link to="/tools" className="text-[13px]">
                See the tools
              </Link>
            )}
          </div>
        )}

        {!tools.isPending && !tools.isError && waiting.length > 0 && (
          <section className="flex flex-col gap-2" aria-labelledby="tool-picker-waiting">
            <h3 id="tool-picker-waiting" className="m-0 text-sm font-medium text-ink">
              {admin ? "You haven't allowed these yet" : 'Not allowed here yet'}
            </h3>
            <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-control border border-line p-0">
              {waiting.map((t) => (
                <li key={t.id} className="flex items-center gap-3 px-3 py-2">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    {admin ? (
                      <>
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="text-sm break-words text-ink">{t.name}</span>
                          <Badge tone={RISK[t.risk].tone}>{RISK[t.risk].label}</Badge>
                        </span>
                        <span className="text-[13px] break-words text-ink2">{t.purpose}</span>
                      </>
                    ) : (
                      <>
                        <span className="text-sm break-words text-ink">{t.name}</span>
                        {me.data && (
                          <span className="text-[13px] text-ink3">
                            An administrator has to allow it
                          </span>
                        )}
                      </>
                    )}
                  </div>
                  <Link
                    to="/tools/$id"
                    params={{ id: t.id }}
                    aria-label={`See ${t.name}`}
                    className="hit inline-flex min-h-10 shrink-0 items-center text-[13px]"
                  >
                    See it
                  </Link>
                  {admin && (
                    <Button
                      size="sm"
                      className="shrink-0 pointer-coarse:h-11"
                      aria-label={`Allow ${t.name}`}
                      disabled={busy || update.isPending}
                      onClick={() => setAllowing(t)}
                    >
                      Allow
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-3">
          <Button variant="ghost" size="sm" onClick={onByHand} disabled={busy}>
            Write one by hand
          </Button>
          <Link to="/tools" className="text-[13px]">
            See all tools
          </Link>
        </div>
      </div>
      {allowing && (
        <ToolAllowDialog
          tool={allowing}
          open
          busy={update.isPending}
          onCancel={() => !update.isPending && setAllowing(undefined)}
          onConfirm={() => allow(allowing)}
        />
      )}
    </Dialog>
  );
}
