import type { SandboxTier } from '../ports/provisioner.js';

/**
 * The dense tier (ADR-0035, M13.6c): one long-lived sandbox of an organisation that hosts several of that organisation's
 * runs as separate processes and workspaces. It trades isolation between the organisation's own runs for start-up time and
 * cost. It never holds another organisation's run, and it is chosen by the organisation's policy, never by a run.
 */

/** What the platform offers. Absent or `enabled: false`: no organisation can have the tier. */
export interface DensePlatformPolicy {
  enabled: boolean;
  /** Runs one dense sandbox hosts at once. */
  runsPerPod: number;
  /** Dense sandboxes one organisation may have ("a small fixed set"). */
  maxPods: number;
  /** Organisations that may choose it: `*` (all) or a list of ids. */
  orgs: '*' | readonly string[];
}

export const DEFAULT_DENSE_POLICY: DensePlatformPolicy = {
  enabled: false,
  runsPerPod: 8,
  maxPods: 1,
  orgs: '*',
};

/** What an organisation's administrator chose. Everything off until they change it. */
export interface OrgSandboxChoice {
  tier: SandboxTier;
  /** The named resource set of its sandboxes. */
  sandboxClass?: string | undefined;
}

export const DEFAULT_SANDBOX_CHOICE: OrgSandboxChoice = { tier: 'run' };

/** Whether the platform lets this organisation choose the dense tier. */
export function denseAllowedFor(orgId: string, platform: DensePlatformPolicy | undefined): boolean {
  if (!platform?.enabled) return false;
  return platform.orgs === '*' || platform.orgs.includes(orgId);
}

/** The tier a new run gets: dense only when the platform allows it for the organisation and the organisation chose it. */
export function tierFor(
  orgId: string,
  choice: OrgSandboxChoice | undefined,
  platform: DensePlatformPolicy | undefined,
): SandboxTier {
  return choice?.tier === 'dense' && denseAllowedFor(orgId, platform) ? 'dense' : 'run';
}

export interface DensePodLoad {
  name: string;
  index: number;
  /** Runs it holds now. */
  runs: number;
  /** `ready`: running, with time left. `starting`: asked for, not running yet. `draining`: near its end or failed; no new runs. */
  state: 'ready' | 'starting' | 'draining';
}

export type DensePlacement =
  /** Put the run in this existing pod. */
  | { action: 'use'; pod: string }
  /** Start a pod (one of the organisation's `maxPods`) and put the run there. */
  | { action: 'create'; index: number }
  /** Every pod is full and no more may start: the run gets a sandbox of its own. */
  | { action: 'full' };

/**
 * Where a run goes. A pod that is ready and has room takes it, the fullest first, so pods fill before another starts (and an
 * emptied one can go). A pod that is starting counts toward `maxPods`. `indexes` are the
 * indexes of the pods that exist, so a new one never takes a taken name.
 */
export function placeInDense(
  pods: readonly DensePodLoad[],
  policy: Pick<DensePlatformPolicy, 'runsPerPod' | 'maxPods'>,
): DensePlacement {
  const roomy = pods
    .filter((p) => p.state === 'ready' && p.runs < policy.runsPerPod)
    .sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
  if (roomy[0]) return { action: 'use', pod: roomy[0].name };
  // A pod that is still starting will take runs soon: do not start a second one for the same demand.
  const starting = pods.find((p) => p.state === 'starting' && p.runs < policy.runsPerPod);
  if (starting) return { action: 'use', pod: starting.name };
  // A draining pod still counts: it is a pod of the organisation until it is gone.
  if (pods.length >= policy.maxPods) return { action: 'full' };
  const taken = new Set(pods.map((p) => p.index));
  let index = 0;
  while (taken.has(index)) index++;
  return { action: 'create', index };
}
