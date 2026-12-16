import { z } from 'zod';
import { backendAuthMode } from './backends.js';

// ---- Placement (ADR-0035) ---------------------------------------------------------
//
// Every agent of a run, the orchestrator included, runs hosted (a sandbox, with credentials the organisation gave) or on a
// runner (a person's machine, with their own sign-ins). A target says what is wanted; a decision says what the engine
// chose and why.

/** A runner label, as runners report them (`laptop`, `gpu`, `team-a`). */
const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/);

/**
 * Where an agent should run. `auto`: the engine chooses (a subscription login on the owner's machine, an API key
 * hosted). `hosted`: a sandbox of the service. `{ runner }`: that runner. `{ labels }`: a runner that has every label.
 */
export const placementTarget = z.union([
  z.enum(['auto', 'hosted']),
  z.object({ runner: z.string().min(1).max(128) }).strict(),
  z.object({ labels: z.array(label).min(1).max(16) }).strict(),
]);
export type PlacementTarget = z.infer<typeof placementTarget>;

/**
 * What a pack or a run asks for: a target for every agent (`default`), one for the orchestrator, and one per agent id.
 * The most specific wins: the run's `agents`, the run's `orchestrator`, the run's `default`, then the pack's the same way,
 * then the server's own default, then `auto`.
 */
export const placementRequest = z
  .object({
    default: placementTarget.optional(),
    orchestrator: placementTarget.optional(),
    agents: z.record(z.string(), placementTarget).optional(),
  })
  .strict();
export type PlacementRequest = z.infer<typeof placementRequest>;

export const placementWhere = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hosted') }),
  z.object({
    type: z.literal('runner'),
    runnerId: z.string(),
    /** What the runner is called, for people. */
    name: z.string().optional(),
    kind: z.enum(['inprocess', 'client', 'hosted']),
  }),
]);
export type PlacementWhere = z.infer<typeof placementWhere>;

/** What the engine chose for one agent, and why. `reason` is for anyone; `considered` and `warnings` are for administrators. */
export const agentPlacement = z.object({
  /** The agent's id in the pack's graph (`orchestrator` for a run without one). */
  agentId: z.string(),
  requested: placementTarget,
  where: placementWhere,
  /** One plain sentence: where it runs and why. */
  reason: z.string(),
  /** How the agent signs in there, when that was part of the decision. */
  mode: backendAuthMode.optional(),
  /** Every place that was looked at, in the order of preference, and why each was or was not used. */
  considered: z.array(z.object({ place: z.string(), ok: z.boolean(), why: z.string() })),
  warnings: z.array(z.string()),
});
export type AgentPlacement = z.infer<typeof agentPlacement>;

/** The placement recorded on a run. */
export const runPlacement = z.object({
  /** What was asked for, after the run's, the pack's and the server's wishes were put together. */
  request: placementRequest,
  agents: z.record(z.string(), agentPlacement),
  decidedAt: z.string(),
});
export type RunPlacement = z.infer<typeof runPlacement>;
