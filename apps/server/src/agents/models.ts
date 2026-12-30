import type { RunnerBackendModels } from '@kramahq/runner-protocol';

/** The models a provider listed on a machine (see `MachineHealthService.listed`). */
export type ListedModels = Pick<RunnerBackendModels, 'items' | 'default'>;

/** The names to choose from without waiting: the provider's own list once there is one, else the suggestions. */
export function modelNames(
  suggested: readonly string[],
  listed: ListedModels | undefined,
): string[] {
  if (!listed?.items.length) return [...suggested];
  return [...suggested.filter(leavesItToTheProvider), ...listed.items.map((m) => m.id)];
}

/** Whether the provider lists a model an agent names: by its own name, or by the one a moving name stands for. */
export function lists(listed: ListedModels, model: string): boolean {
  if (leavesItToTheProvider(model)) return true;
  // Claude's `[1m]` asks for a longer context, not for another model.
  const name = model.trim().replace(/\[[^\]]*\]$/, '');
  return (
    listed.default === name || listed.items.some((m) => m.id === name || m.resolvesTo === name)
  );
}

const leavesItToTheProvider = (model: string): boolean => /^(auto|default)?$/i.test(model.trim());
