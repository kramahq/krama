import type { PackSandboxSetting } from '@kramahq/contract';

/**
 * Where an agent runs, as far as the sandbox is concerned.
 *
 * - `this_server`: a process on the machine the server runs on (a person's own computer in a local install).
 * - `remote_runner`: a runner somebody attached from their own machine.
 * - `hosted_run`: a container or pod the provisioner made for this run alone, and removes with it.
 * - `hosted_shared`: a hosted runner whose sandbox is not this run's alone (the dense tier), or one the server cannot
 *   tell is. Other runs' files are next to the agent's, so it does not count as a sandbox of the run.
 */
export type SandboxPlace = 'this_server' | 'remote_runner' | 'hosted_run' | 'hosted_shared';

export const SANDBOX_PLACES: readonly SandboxPlace[] = [
  'this_server',
  'hosted_run',
  'hosted_shared',
  'remote_runner',
];

export interface SandboxResolution {
  enabled: boolean;
  /** A sentence for a person: why. */
  reason: string;
}

/**
 * What a pack's sandbox setting comes to for an agent in `place`. For a `remote_runner` this is what the server asks
 * for: that machine's own policy can still keep the sandbox on.
 */
export function resolveSandbox(
  setting: PackSandboxSetting,
  place: SandboxPlace,
): SandboxResolution {
  if (setting === 'on') return { enabled: true, reason: 'The sandbox of this pack is set to On.' };
  if (setting === 'off')
    return { enabled: false, reason: 'The sandbox of this pack is set to Off.' };
  switch (place) {
    case 'hosted_run':
      return {
        enabled: false,
        reason:
          'Automatic: the agent runs in a sandbox made for this run alone, so it is not sandboxed twice.',
      };
    case 'hosted_shared':
      return {
        enabled: true,
        reason: 'Automatic: the agent shares its hosted sandbox with other runs.',
      };
    case 'remote_runner':
      return { enabled: true, reason: "Automatic: the agent runs on a person's computer." };
    case 'this_server':
      return {
        enabled: true,
        reason: 'Automatic: the agent runs directly on the computer Krama runs on.',
      };
  }
}
