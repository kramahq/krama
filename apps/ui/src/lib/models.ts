import type { BackendModel, BackendModels } from '@kramahq/contract';
import { relativeTime } from './format';

/** The words for the models a provider lists (`GET /backends/{id}/models`). */

/** Not set, `auto` and `default` all leave the choice to the provider. */
export const isAuto = (model: string): boolean => /^(auto|default)?$/i.test(model.trim());

const plain = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** The provider's name, where it says more than the name an agent is given. */
const telling = (m: BackendModel): string | undefined =>
  m.name && plain(m.name) !== plain(m.id) ? m.name : undefined;

/** A model in a list: the provider's name for it, and the name Krama gives the agent where that says something else. */
export function modelLabel(m: BackendModel, all: Pick<BackendModels, 'machines'>): string {
  const name = telling(m);
  const label = m.resolvesTo
    ? `${m.id.charAt(0).toUpperCase()}${m.id.slice(1)}, always the newest (now ${name ?? m.resolvesTo})`
    : name
      ? `${name} (${m.id})`
      : (m.name ?? m.id);
  // With one machine there is nothing to tell apart.
  const listing = all.machines.filter((x) => x.at);
  const on = listing.filter((x) => m.machines.includes(x.id));
  return listing.length > 1 && on.length > 0 && on.length < listing.length
    ? `${label}, only on ${on.map(machine).join(' and ')}`
    : label;
}

/** The choice that leaves the model to the provider. */
export function autoLabel(data: BackendModels | undefined, backend: string): string {
  const now = data?.auto?.model;
  if (!now) return `Automatic: ${backend} chooses`;
  const known = data.models.find((m) => m.id === now)?.name;
  const moving = data.models.find((m) => m.resolvesTo === now);
  return `Automatic (now ${known ?? (moving && telling(moving)) ?? now})`;
}

/** Whether the provider lists a model, by its own name or by the one a moving name stands for. */
export function isListed(data: BackendModels, model: string): boolean {
  const name = model.trim().replace(/\[[^\]]*\]$/, '');
  return (
    data.auto?.model === name || data.models.some((m) => m.id === name || m.resolvesTo === name)
  );
}

const machine = (m: BackendModels['machines'][number]): string =>
  m.kind === 'server' ? 'this server' : m.name;

/** Where a list comes from, or why there is none; and whether System health is where a person puts that right. */
export function modelsNote(
  data: BackendModels,
  backend: string,
): { text: string; fixable: boolean } {
  const listing = data.machines.filter((m) => m.at);
  if (listing.length > 0) {
    const oldest = listing.map((m) => m.at!).sort()[0];
    const where = data.machines.length > 1 ? ` on ${listing.map(machine).join(' and ')}` : '';
    const failed = listing.find((m) => m.problem);
    return {
      text:
        `Listed by ${backend}${where}, ${relativeTime(oldest)}.` +
        (failed ? ` It could not be asked again: ${failed.problem!.message}` : ''),
      fixable: false,
    };
  }
  const problem = data.machines.find((m) => m.problem)?.problem;
  return {
    text: problem?.message ?? `No machine is here to ask ${backend} for its models.`,
    fixable: ['signed-out', 'not-installed', 'too-old'].includes(problem?.code ?? ''),
  };
}

/** Whether asking again can bring anything: not where the provider has no way to list models. */
export const canAskAgain = (data: BackendModels): boolean =>
  data.machines.some((m) => m.problem?.code !== 'unsupported');
