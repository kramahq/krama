import { AGENT_BLOCKS, type StudioDiffEntry } from '@kramahq/contract';
import { sameJson } from './edit.js';
import { isObj, outlineOf, str, type BackendInfo, type Obj } from './outline.js';

const list = (xs: readonly string[]): string =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`;

/**
 * What differs between two states of a pack, as sentences a person reads: who joined or left the team, who can now call
 * whom, whose instructions changed. `before` and `after` carry the two texts where a person will want to compare them.
 * It reports what it has words for and says "other settings" for the rest, so nothing that changed goes unmentioned.
 */
export function diffPacks(
  from: unknown,
  to: unknown,
  backends: readonly BackendInfo[],
): StudioDiffEntry[] {
  const a = outlineOf(from, backends);
  const b = outlineOf(to, backends);
  const A = isObj(from) ? from : {};
  const B = isObj(to) ? to : {};
  const out: StudioDiffEntry[] = [];
  const push = (e: StudioDiffEntry) => out.push(e);

  // Against nothing (a pack never published), what the pack says of itself is not a change: only the team is told.
  const fresh = Object.keys(A).length === 0;
  for (const key of ['description', 'version'] as const)
    if (!fresh && str(A[key]) !== str(B[key]))
      push({
        kind: 'pack',
        text:
          key === 'version'
            ? `The version goes from ${str(A[key]) ?? 'none'} to ${str(B[key]) ?? 'none'}`
            : 'What the pack is for was rewritten',
        path: key,
        ...(str(A[key]) !== undefined ? { before: str(A[key])! } : {}),
        ...(str(B[key]) !== undefined ? { after: str(B[key])! } : {}),
      });
  if (a.lead !== b.lead && a.lead && b.lead)
    push({
      kind: 'pack',
      text: `${b.lead} leads the team instead of ${a.lead}`,
      path: 'orchestrator',
    });

  const before = new Map(a.agents.map((x) => [x.id, x]));
  const after = new Map(b.agents.map((x) => [x.id, x]));
  for (const x of b.agents)
    if (!before.has(x.id))
      push({
        kind: 'agent_added',
        agent: x.id,
        text: `${x.id} joins the team${x.calledBy.length ? `, called by ${list(x.calledBy)}` : ''}`,
        path: `agents.${x.id}`,
        ...(x.instructions ? { after: x.instructions.text } : {}),
      });
  for (const x of a.agents)
    if (!after.has(x.id))
      push({
        kind: 'agent_removed',
        agent: x.id,
        text: `${x.id} leaves the team`,
        path: `agents.${x.id}`,
      });

  const rawAgent = (m: Obj, id: string): Obj =>
    isObj(m['agents']) && isObj(m['agents'][id]) ? (m['agents'][id] as Obj) : {};

  for (const y of b.agents) {
    const x = before.get(y.id);
    if (!x) continue;
    const at = `agents.${y.id}`;
    const told = new Set<string>();
    if (x.role !== y.role || x.description !== y.description) {
      told.add('role').add('description');
      push({
        kind: 'agent_changed',
        agent: y.id,
        text: `What ${y.id} does was rewritten`,
        path: at,
        before: x.description,
        after: y.description,
      });
    }
    if (x.kind !== y.kind || x.source !== y.source || !sameJson(x.external, y.external)) {
      told.add('git').add('external').add('config');
      push({
        kind: 'agent_changed',
        agent: y.id,
        text: `${y.id} was replaced by ${y.kind === 'own' ? 'an agent of this pack' : y.kind === 'git' ? `an agent from ${y.source}` : 'an agent someone else runs'}`,
        path: at,
      });
    }
    if (x.instructions?.text !== y.instructions?.text)
      push({
        kind: 'instructions',
        agent: y.id,
        text: `The instructions of ${y.id} changed`,
        path: y.instructions ? `${at}.config.${y.instructions.key}` : at,
        before: x.instructions?.text ?? '',
        after: y.instructions?.text ?? '',
      });
    if (x.backend?.id !== y.backend?.id)
      push({
        kind: 'runs_on',
        agent: y.id,
        text: `${y.id} runs on ${y.backend?.label ?? 'something this instance does not know'} instead of ${x.backend?.label ?? 'nothing'}`,
        path: `${at}.config`,
      });
    else if (x.model !== y.model)
      push({
        kind: 'runs_on',
        agent: y.id,
        text: `${y.id} uses the model ${y.model ?? 'the backend chooses'} instead of ${x.model ?? 'the one the backend chooses'}`,
        path: `${at}.config.${y.backend ? `${y.instructions?.key.split('.')[0] ?? ''}.model` : ''}`,
        ...(x.model ? { before: x.model } : {}),
        ...(y.model ? { after: y.model } : {}),
      });

    const xc = new Map(x.calls.map((c) => [c.agent, c.hint ?? '']));
    const yc = new Map(y.calls.map((c) => [c.agent, c.hint ?? '']));
    for (const [id, hint] of yc)
      if (!xc.has(id)) {
        if (before.has(id))
          push({
            kind: 'calls',
            agent: y.id,
            text: `${y.id} can now call ${id}`,
            path: `${at}.subAgents`,
            ...(hint ? { after: hint } : {}),
          });
      } else if (xc.get(id) !== hint)
        push({
          kind: 'calls',
          agent: y.id,
          text: `When ${y.id} calls ${id} was rewritten`,
          path: `${at}.subAgents`,
          before: xc.get(id)!,
          after: hint,
        });
    for (const id of xc.keys())
      if (!yc.has(id) && after.has(id))
        push({
          kind: 'calls',
          agent: y.id,
          text: `${y.id} can no longer call ${id}`,
          path: `${at}.subAgents`,
        });

    const names = (xs: { name: string }[]) => xs.map((t) => t.name);
    const gained = (p: string[], q: string[]) => q.filter((n) => !p.includes(n));
    for (const [kind, label, p, q] of [
      ['tools', 'tool', names(x.tools), names(y.tools)],
      ['skills', 'skill', names(x.skills), names(y.skills)],
      ['secrets', 'secret', x.secrets.map((s) => s.secret), y.secrets.map((s) => s.secret)],
    ] as const) {
      const plus = gained(p, q);
      const minus = gained(q, p);
      if (plus.length)
        push({
          kind,
          agent: y.id,
          text: `${y.id} is given the ${label}${plus.length > 1 ? 's' : ''} ${list(plus)}`,
          path: at,
        });
      if (minus.length)
        push({
          kind,
          agent: y.id,
          text: `${y.id} loses the ${label}${minus.length > 1 ? 's' : ''} ${list(minus)}`,
          path: at,
        });
    }
    if (!sameJson(x.tools, y.tools) && sameJson(names(x.tools).sort(), names(y.tools).sort()))
      push({
        kind: 'tools',
        agent: y.id,
        text: `A tool of ${y.id} points somewhere else`,
        path: at,
      });

    // Whatever else differs in this agent's entry, by name, so nothing changes unseen.
    const ra = rawAgent(A, y.id);
    const rb = rawAgent(B, y.id);
    const ca = isObj(ra['config']) ? ra['config'] : {};
    const cb = isObj(rb['config']) ? rb['config'] : {};
    const provider = y.instructions?.key.split('.')[0] ?? x.instructions?.key.split('.')[0];
    const promptOf = (k: string | undefined) => k?.split('.')[1];
    const strip = (c: Obj): Obj => {
      const copy: Obj = { ...c };
      delete copy['mcp'];
      for (const name of AGENT_BLOCKS)
        if (isObj(copy[name])) {
          const m = { ...copy[name] };
          delete m['skills'];
          // Skills are told apart above; a block that held nothing else is no difference of its own.
          if (Object.keys(m).length) copy[name] = m;
          else delete copy[name];
        }
      if (provider && isObj(copy[provider])) {
        const s = { ...(copy[provider] as Obj) };
        delete s['model'];
        for (const k of [promptOf(x.instructions?.key), promptOf(y.instructions?.key)])
          if (k) delete s[k];
        copy[provider] = s;
      }
      if (isObj(copy['agentCard'])) {
        const card = { ...copy['agentCard'] };
        delete card['description'];
        delete card['name'];
        delete card['skills'];
        copy['agentCard'] = card;
      }
      return copy;
    };
    const restA: Obj = { ...ra, config: undefined, subAgents: undefined, secrets: undefined };
    const restB: Obj = { ...rb, config: undefined, subAgents: undefined, secrets: undefined };
    for (const k of told) {
      delete restA[k];
      delete restB[k];
    }
    if (
      !told.has('config') &&
      x.backend?.id === y.backend?.id &&
      (!sameJson(strip(ca), strip(cb)) || !sameJson(restA, restB))
    )
      push({
        kind: 'other',
        agent: y.id,
        text: `Other settings of ${y.id} changed`,
        path: at,
      });
  }

  const steps = (o: typeof a) => o.steps.map((s) => s.text);
  if (a.lead === b.lead && !sameJson(steps(a), steps(b)))
    push({
      kind: 'process',
      text: 'The order of work changed',
      before: steps(a)
        .map((s, i) => `${i + 1}. ${s}`)
        .join('\n'),
      after: steps(b)
        .map((s, i) => `${i + 1}. ${s}`)
        .join('\n'),
    });
  const stops = (o: typeof a) => o.stops.map((s) => s.text);
  if (!sameJson(stops(a), stops(b))) {
    const more = stops(b).filter((s) => !stops(a).includes(s)).length;
    const fewer = stops(a).filter((s) => !stops(b).includes(s)).length;
    push({
      kind: 'process',
      text:
        more && !fewer
          ? `A person is asked in ${more === 1 ? 'one more place' : `${more} more places`}`
          : fewer && !more
            ? `A person is asked in ${fewer === 1 ? 'one place fewer' : `${fewer} fewer places`}`
            : 'Where a person is asked changed',
      before: stops(a).join('\n'),
      after: stops(b).join('\n'),
    });
  }
  if (!sameJson(A['inputsSchema'] ?? {}, B['inputsSchema'] ?? {}))
    push({
      kind: 'inputs',
      text: 'What a person is asked for at the start changed',
      path: 'inputsSchema',
    });

  const known = new Set([
    'description',
    'version',
    'orchestrator',
    'agents',
    'inputsSchema',
    'name',
  ]);
  const others = [...new Set([...Object.keys(A), ...Object.keys(B)])].filter(
    (k) => !fresh && !known.has(k) && !sameJson(A[k], B[k]),
  );
  if (str(A['name']) !== str(B['name']) && A['name'] !== undefined)
    push({
      kind: 'pack',
      text: `The pack is called ${str(B['name'])} instead of ${str(A['name'])}`,
      path: 'name',
    });
  if (others.length)
    push({
      kind: 'other',
      text: `Other settings of the pack changed: ${list(others)}`,
      path: others[0]!,
    });
  return out;
}
