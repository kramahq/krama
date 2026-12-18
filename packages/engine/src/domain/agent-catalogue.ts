import type { CatalogueAgent, CatalogueAgentRisk, ToolPlace, ToolRisk } from '@kramahq/contract';

// ---- The agent catalogue: the rules that need no storage -------------------------------------------------------------
//
// Finding an agent by what it is for, saying what it can change from the tools it carries, and whether it can run in a
// place. Nothing here starts an agent, reads a secret or calls a model.

/** Words that say nothing about the work: "something that reviews contracts" is asked about `reviews` and `contracts`. */
const FILLER = new Set(
  (
    'a an the and or of for to in on at by with from that this these those it its is are be can could would should ' +
    'will do does did me my i we our you your need needs want wants something someone anything agent agents one ' +
    'which who what when where how some any help helps please find get give make'
  ).split(' '),
);

/** A word as it is compared: lowercase, without the endings that only say number or tense. */
export function stem(word: string): string {
  let w = word.toLowerCase();
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith('es')) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  if (w.length > 4 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** The words of a question that say what the work is. */
export function searchWords(q: string | undefined): string[] {
  return [
    ...new Set(
      wordsOf(q ?? '')
        .filter((w) => !FILLER.has(w))
        .map(stem),
    ),
  ];
}

type Searchable = Pick<CatalogueAgent, 'id' | 'name' | 'purpose' | 'description' | 'purposes'>;

/** Where a word was found, the place a person would look first counting most. */
const FIELDS: readonly {
  weight: number;
  label: string;
  text: (a: Searchable) => string;
}[] = [
  { weight: 3, label: 'its name', text: (a) => `${a.name} ${a.id}` },
  { weight: 3, label: 'what it is for', text: (a) => a.purposes.join(' ') },
  { weight: 2, label: 'its purpose', text: (a) => a.purpose },
  { weight: 1, label: 'its description', text: (a) => a.description },
];

const found = (stems: readonly string[], word: string): boolean =>
  stems.some((s) => s === word || (word.length >= 4 && s.startsWith(word)));

/**
 * How well an agent fits a question asked in plain words. Lexical and cheap on purpose: each word of the question is
 * looked for in the agent's name, the words it is listed under (for an installed agent, its card's skills and tags), its
 * purpose and its description, in that order of weight. The score is between 0 and 1. No model is called.
 */
export function scoreAgent(
  agent: Searchable,
  words: readonly string[],
): { score: number; reasons: string[] } {
  if (!words.length) return { score: 1, reasons: [] };
  const fields = FIELDS.map((f) => ({ ...f, stems: wordsOf(f.text(agent)).map(stem) }));
  let sum = 0;
  const reasons: string[] = [];
  for (const w of words) {
    const hit = fields.find((f) => found(f.stems, w));
    if (!hit) continue;
    sum += hit.weight;
    reasons.push(`"${w}" is in ${hit.label}`);
  }
  return { score: Math.round((sum / (words.length * 3)) * 1000) / 1000, reasons };
}

/**
 * The agents a question fits, best first. An agent that matches no word of the question is left out, so an empty answer
 * means nothing fits. A question with no words that say anything returns every agent, unranked.
 */
export function rankAgents<T extends Searchable>(
  agents: readonly T[],
  q: string | undefined,
): (T & { match?: { score: number; reasons: string[] } })[] {
  const words = searchWords(q);
  if (!words.length) return [...agents];
  return agents
    .map((a) => ({ ...a, match: scoreAgent(a, words) }))
    .filter((a) => a.match.score > 0)
    .sort((a, b) => b.match.score - a.match.score || a.id.localeCompare(b.id));
}

const RISK: Record<ToolRisk, number> = { read: 0, write: 1, send: 2 };

/**
 * What an agent nobody described can change, told from the tools it carries: the most any of them can do. A tool the
 * catalogue does not know, or no tool at all, leaves it `unknown`. That is the honest answer, since what the agent's
 * backend lets it do on its own machine is not written in a tool.
 */
export function riskFromTools(tools: readonly { risk?: ToolRisk | undefined }[]): {
  risk: CatalogueAgentRisk;
  riskNote: string;
} {
  if (!tools.length)
    return {
      risk: 'unknown',
      riskNote:
        'Its author did not say what it can change, and it carries no tools to tell from. Like every agent it can read and write files in the working folder of its own run.',
    };
  if (tools.some((t) => !t.risk))
    return {
      risk: 'unknown',
      riskNote:
        'It carries a tool that is not in this catalogue, so Krama cannot say what it can change. Read its permissions before using it.',
    };
  const top = tools.reduce<ToolRisk>((m, t) => (RISK[t.risk!] > RISK[m] ? t.risk! : m), 'read');
  return {
    risk: top,
    riskNote:
      top === 'read'
        ? 'The tools it carries only read. Like every agent it can read and write files in the working folder of its own run.'
        : top === 'write'
          ? 'It carries a tool that can change things outside its own working folder.'
          : 'It carries a tool that can send what it is given to a place this organisation does not choose.',
  };
}

/**
 * Whether an agent can run in a place, from what is already known: whether this instance has a backend it runs on, and
 * the answer for each catalogue tool it carries (`perTool`, from the tool catalogue's own check). Nothing is started.
 */
export function canRunAgent(
  place: Pick<ToolPlace, 'kind' | 'label' | 'id'>,
  facts: {
    /** The backends the agent runs on, by what a person calls them. */
    backends: readonly { id: string; label: string }[];
    /** The ids of the backends this instance has and allows. */
    usable: readonly string[];
    /** Each carried catalogue tool's answer for this place. */
    perTool: readonly { label: string; place: ToolPlace }[];
    /** Carried tools the catalogue does not know. */
    unknownTools: readonly string[];
  },
): ToolPlace {
  const no: string[] = [];
  const unsure: string[] = [];
  const fine: string[] = [];
  const mine = facts.backends.filter((b) => facts.usable.includes(b.id));
  if (!mine.length)
    no.push(
      facts.backends.length
        ? `It runs on ${facts.backends.map((b) => b.label).join(', ')}, and this instance has none of those switched on.`
        : 'This instance has no backend an agent can run on.',
    );
  else if (place.kind === 'runner')
    unsure.push(
      `That machine must have ${mine.map((b) => b.label).join(' or ')} set up. A machine does not report which it has.`,
    );
  else fine.push(`Runs on ${mine.map((b) => b.label).join(', ')}.`);
  for (const t of facts.perTool) {
    const said = t.place.reasons.map((r) => `${t.label}: ${r}`);
    if (t.place.verdict === 'no') no.push(...said);
    else if (t.place.verdict === 'unknown') unsure.push(...said);
  }
  for (const name of facts.unknownTools)
    unsure.push(`It carries a tool, ${name}, that Krama cannot check from here.`);
  const base = {
    kind: place.kind,
    label: place.label,
    ...(place.id ? { id: place.id } : {}),
  };
  if (no.length) return { ...base, verdict: 'no', reasons: no };
  if (unsure.length) return { ...base, verdict: 'unknown', reasons: unsure };
  return { ...base, verdict: 'yes', reasons: fine };
}
