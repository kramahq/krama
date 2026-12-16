import type {
  OrgSandboxes as ContractSandboxes,
  OrgUsage as ContractUsage,
  QuotaKey,
} from '@kramahq/contract';

/** The usage report as the client gets it (ids are plain strings there). */
export type OrgUsage = Omit<ContractUsage, 'orgId'> & { orgId: string };

/** The sandboxes report as the client gets it. */
export type OrgSandboxes = Omit<ContractSandboxes, 'orgId'> & { orgId: string };

/** What each quota is called, in the words an administrator reads, with what happens when it is reached. */
export const QUOTA_ROWS: {
  key: QuotaKey;
  label: string;
  unit: 'count' | 'bytes' | 'minutes';
  /** What happens at the limit, said plainly. */
  atLimit: string;
  /** The word after the field in the limits form. */
  unitWord: string;
}[] = [
  {
    key: 'concurrentRuns',
    unitWord: 'runs',
    label: 'Active runs',
    unit: 'count',
    atLimit: 'New runs wait in a queue and start as runs finish.',
  },
  {
    key: 'runsPerDay',
    unitWord: 'runs',
    label: 'Runs today',
    unit: 'count',
    atLimit: 'New runs are refused until tomorrow (UTC).',
  },
  {
    key: 'sandboxMinutesPerMonth',
    unitWord: 'min',
    label: 'Hosted sandbox time this month',
    unit: 'minutes',
    atLimit: 'New runs are refused until next month (UTC).',
  },
  {
    key: 'storageBytes',
    unitWord: 'GB',
    label: 'Storage',
    unit: 'bytes',
    atLimit: 'New runs and uploads are refused until files are removed.',
  },
  {
    key: 'runners',
    unitWord: 'runners',
    label: 'Connected runners',
    unit: 'count',
    atLimit: 'Another runner cannot connect until one disconnects.',
  },
];

/** "1.5 GB": decimal units, as storage is sold and as the server words its messages. */
export function formatBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = n;
  let u = -1;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${v >= 100 ? Math.round(v) : Math.round(v * 10) / 10} ${units[u]}`;
}

export function formatQuota(unit: 'count' | 'bytes' | 'minutes', n: number): string {
  if (unit === 'bytes') return formatBytes(n);
  if (unit === 'minutes') return `${n.toLocaleString('en-US')} min`;
  return n.toLocaleString('en-US');
}

/** Share of a limit used, or undefined when there is no limit (a bar for "no limit" would say nothing). */
export function percentOf(used: number, limit: number | null): number | undefined {
  if (limit === null) return undefined;
  if (limit === 0) return 100;
  return Math.min(100, Math.round((used / limit) * 100));
}

/** Where a quota's value comes from, for the details view. */
export const sourceOf = (u: OrgUsage, key: QuotaKey): 'set for this organisation' | 'default' =>
  u.overrides[key] !== undefined ? 'set for this organisation' : 'default';

type QuotaUnit = (typeof QUOTA_ROWS)[number]['unit'];

/** A limit as the limits form shows it: storage in GB (decimal, as it is sold), everything else as the number it is. */
export function limitToField(unit: QuotaUnit, n: number): string {
  return unit === 'bytes' ? String(Math.round(n / 1e6) / 1000) : String(n);
}

/**
 * What a person typed in the limits form, as the server takes it: whole bytes for storage (typed in GB, decimals
 * allowed), a whole number for everything else. `empty` follows the default; `invalid` is not a limit at all.
 */
export function fieldToLimit(unit: QuotaUnit, text: string): number | 'empty' | 'invalid' {
  const t = text.trim();
  if (t === '') return 'empty';
  if (unit === 'bytes')
    return /^\d+(\.\d+)?$|^\.\d+$/.test(t) ? Math.round(Number(t) * 1e9) : 'invalid';
  return /^\d+$/.test(t) ? Number(t) : 'invalid';
}
