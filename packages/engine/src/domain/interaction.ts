import { titleFromText } from './title.js';
import type { DecisionKind, DecisionOption } from '@kramahq/contract';
import type {
  AgentInteraction,
  AgentInteractionOption,
  InteractionAnswer,
} from '../ports/index.js';
import type { EffectKind } from './decision.js';

/** Krama expires its Decision this long before the wrapper gives up on the prompt, so the decline still gets through. */
export const INTERACTION_MARGIN_MS = 30_000;
/** Prompts one step may raise before it is failed; stops an agent that asks forever. */
export const MAX_INTERACTIONS_PER_STEP = 25;

type Body = Omit<InteractionAnswer, 'taskId' | 'contextId' | 'interactionId'>;

/** What a prompt becomes as a Decision, and how a person's choice (or its expiry) becomes the answer. */
export interface InteractionPlan {
  kind: DecisionKind;
  title: string;
  question: string;
  summary: string;
  options: DecisionOption[];
  /** Every option goes through `proceed` or `decline`: they only resume the run, nothing else happens to it. */
  effects: Record<string, EffectKind>;
  /** The wrapper's own deadline less the margin; absent when the prompt has none. */
  deadline?: string;
  answer(optionId: string, input?: string): Body;
  /** For expiry and cancel: a reject option when there is one, else a plain decline. */
  decline(why: string): Body;
}

const FREEFORM = 'freeform';
const isReject = (o: AgentInteractionOption) => o.kind?.startsWith('reject') ?? false;
const clip = (s: string, n: number) =>
  s.length > n ? `${s.slice(0, n)}… (${s.length - n} more)` : s;

const show = (v: unknown): string => {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2) ?? '';
  } catch {
    return String(v);
  }
};

/**
 * Works out the Decision for a prompt, or `undefined` when this version cannot answer it faithfully (a form, a sign-in,
 * several questions at once, a secret answer): the step then ends `input_required` as it always did.
 */
export function planInteraction(
  it: AgentInteraction,
  ctx: { role: string; now: Date },
): InteractionPlan | undefined {
  const deadline = (() => {
    const t = it.expiresAt ? Date.parse(it.expiresAt) : NaN;
    if (Number.isNaN(t)) return undefined;
    return new Date(Math.max(t - INTERACTION_MARGIN_MS, ctx.now.getTime())).toISOString();
  })();

  if (it.kind === 'permission' || it.kind === 'confirm') {
    if (it.options.length === 0) return undefined;
    const reject = it.options.find((o) => o.kind === 'reject_once') ?? it.options.find(isReject);
    const effects: Record<string, EffectKind> = {};
    const options: DecisionOption[] = it.options.map((o) => {
      const no = isReject(o);
      effects[o.id] = no ? 'decline' : 'proceed';
      return {
        id: o.id,
        label: o.label,
        style: no ? 'danger' : o.kind?.startsWith('allow') ? 'primary' : 'neutral',
        ...(o.description ? { effect: o.description } : {}),
        ...(o.allowsFeedback
          ? { input: { required: false, label: 'Note for the agent', kind: 'text' as const } }
          : {}),
      };
    });
    const lines = [
      `Agent **${ctx.role}** asks permission${it.tool ? ` to use \`${it.tool.name}\`` : ''}.`,
    ];
    if (it.text) lines.push('', it.text);
    if (it.tool?.input !== undefined)
      lines.push('', 'Input:', '```', clip(show(it.tool.input), 1500), '```');
    if (it.risk) lines.push('', `Risk: ${it.risk}`);
    const tool = it.tool
      ? `${it.tool.name}${it.tool.input !== undefined ? `: ${clip(show(it.tool.input).replace(/\s+/g, ' '), 160)}` : ''}`
      : '';
    return {
      kind: 'consent',
      title: it.title ?? (it.tool ? `Use ${it.tool.name}` : 'Permission needed'),
      question: lines.join('\n'),
      summary: `${ctx.role}${tool ? ` · ${tool}` : ''}`,
      options,
      effects,
      ...(deadline ? { deadline } : {}),
      answer: (optionId, input) => ({
        optionId,
        ...(input?.trim() ? { text: input.trim() } : {}),
      }),
      decline: (why) =>
        reject ? { optionId: reject.id, text: why } : { declined: true, text: why },
    };
  }

  if (it.kind === 'question') {
    const q = it.questions?.length === 1 ? it.questions[0] : undefined;
    if (!q || q.secret) return undefined;
    const taken = new Set(q.options.map((o) => o.id));
    let free = FREEFORM;
    while (taken.has(free)) free += '_';
    const withText = q.allowFreeform || q.options.length === 0;
    const effects: Record<string, EffectKind> = {};
    const options: DecisionOption[] = q.options.map((o) => {
      effects[o.id] = 'proceed';
      return {
        id: o.id,
        label: o.label,
        style: 'neutral',
        ...(o.description ? { effect: o.description } : {}),
      };
    });
    if (withText) {
      effects[free] = 'proceed';
      options.push({
        id: free,
        label: q.options.length ? 'Something else' : 'Answer',
        style: 'primary',
        input: { required: true, label: 'Your answer', kind: 'text' },
      });
    }
    const lines = [`Agent **${ctx.role}** asks${q.header ? ` (${q.header})` : ''}:`, '', q.prompt];
    if (it.text) lines.push('', it.text);
    return {
      kind: 'input',
      title: it.title ?? q.header ?? titleFromText(q.prompt.replace(/\s+/g, ' ')) ?? 'Question',
      question: lines.join('\n'),
      summary: `${ctx.role} · ${clip(q.prompt.replace(/\s+/g, ' '), 160)}`,
      options,
      effects,
      ...(deadline ? { deadline } : {}),
      answer: (optionId, input) => ({
        answers: {
          [q.id]: optionId === free ? { text: (input ?? '').trim() } : { optionIds: [optionId] },
        },
      }),
      decline: (why) => ({ declined: true, text: why }),
    };
  }
  return undefined;
}
