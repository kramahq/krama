import { z } from 'zod';
import { iso } from './common.js';

// ---- System health: which agents each machine can run ------------------------------
//
// A machine is the one the server runs on, or one a person connected (a runner). What is known of its agents is what the
// runner on it reported; the server asks it again for `POST /system-health/check`.

/** One thing that was looked at. `pending`: nothing to do, Krama sees to it. `unknown`: it could not be told. */
export const agentCheck = z.object({
  /** `wrapper` (what connects Krama to the agent), `program` (the provider's own), `sign-in`, or a prerequisite. */
  id: z.string(),
  label: z.string(),
  state: z.enum(['ok', 'problem', 'pending', 'unknown']),
  detail: z.string().optional(),
  /** What a person does about it. */
  fix: z.string().optional(),
  /** The command that does it, for a terminal on that machine. `$HOME` stands for the home folder there. */
  command: z.string().optional(),
});
export type AgentCheck = z.infer<typeof agentCheck>;

/**
 * `ready`: a run can use it now. `first_use`: nothing is wrong and nothing is needed, Krama installs it when the first agent
 * needs it. `needs_sign_in`: it is there, and has no login or key. `problem`: something else a person must fix. `unknown`:
 * it is there, and something about it could not be told.
 */
export const agentHealthState = z.enum([
  'ready',
  'first_use',
  'needs_sign_in',
  'problem',
  'unknown',
]);
export type AgentHealthState = z.infer<typeof agentHealthState>;

export const agentHealth = z.object({
  /** The backend's id, e.g. `a2a-claude`. */
  backend: z.string(),
  /** What it is called, e.g. `Claude`. */
  label: z.string(),
  state: agentHealthState,
  /** The state in one sentence. */
  summary: z.string(),
  /** Being installed right now. */
  installing: z.boolean().optional(),
  /** What was looked at. Left out for someone who may see only whether it is ready. */
  checks: z.array(agentCheck).optional(),
  checkedAt: iso.optional(),
});
export type AgentHealth = z.infer<typeof agentHealth>;

export const machineHealth = z.object({
  /** The runner's id; the server's own machine has one too. */
  id: z.string(),
  name: z.string(),
  /** `server`: the machine Krama itself runs on. `connected`: one a person connected. */
  kind: z.enum(['server', 'connected']),
  ownerName: z.string().optional(),
  /** Whether the caller connected it. */
  mine: z.boolean().optional(),
  os: z.string().optional(),
  online: z.boolean(),
  lastSeenAt: iso.optional(),
  /** Whether the caller can have it looked at again now. */
  canCheck: z.boolean(),
  /** Whether the caller can have an agent installed on it now. */
  canInstall: z.boolean(),
  /** Empty while the machine is offline: what it can run is known only while it is connected. */
  agents: z.array(agentHealth),
});
export type MachineHealth = z.infer<typeof machineHealth>;

export const systemHealth = z.object({ machines: z.array(machineHealth) });
export type SystemHealth = z.infer<typeof systemHealth>;

export const checkMachine = z
  .object({
    machineId: z.string().min(1).max(128),
    /** Only this backend. Absent: all of them. */
    backend: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .optional(),
    /** Install the backend's wrapper now. Needs `backend`. */
    install: z.boolean().optional(),
  })
  .refine((v) => !v.install || v.backend !== undefined, {
    message: 'Say which agent to install',
    path: ['backend'],
  });
export type CheckMachine = z.infer<typeof checkMachine>;

// ---- The models an agent can use -----------------------------------------------------
//
// Providers release models all the time, so Krama keeps no list of them. The machine an agent runs on asks the provider,
// with the sign-in the agent would use.

/** One model, by the name an agent's `model` takes. */
export const backendModel = z.object({
  id: z.string(),
  /** The provider's name for people. */
  name: z.string().optional(),
  /** For a name that moves with the provider's releases (`sonnet`): the model it stands for today. */
  resolvesTo: z.string().optional(),
  /** The machines that list it (`machines[].id`). Empty for a suggestion. */
  machines: z.array(z.string()),
});
export type BackendModel = z.infer<typeof backendModel>;

/** What one machine says about the models of a backend. */
export const machineModels = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['server', 'connected']),
  /** When the provider last answered there. */
  at: iso.optional(),
  /**
   * Why there is no list, or why it could not be asked for again. `code`: `signed-out`, `empty` (the account has no list),
   * `unsupported` (the provider has no way to list), `unreachable`, `failed`, `not-installed` or `too-old`. More can come.
   */
  problem: z.object({ code: z.string(), message: z.string() }).optional(),
});
export type MachineModels = z.infer<typeof machineModels>;

export const backendModels = z.object({
  backend: z.string(),
  /** `provider`: what the provider lists. `suggested`: no machine has a list, so these are names that should work. */
  source: z.enum(['provider', 'suggested']),
  models: z.array(backendModel),
  /**
   * Present when the model `auto` leaves the choice to the provider. It is not one of `models`. `model` is the one it is
   * now, when the provider says.
   */
  auto: z.object({ model: z.string().optional() }).optional(),
  /** The machines that were asked: the server's own first, then those the caller connected. */
  machines: z.array(machineModels),
});
export type BackendModels = z.infer<typeof backendModels>;
