import type { SandboxState } from './sandboxes.js';

/**
 * Prometheus metrics (M13.6c), written by hand in the text exposition format: a few counters, gauges and one histogram,
 * which is all the sandbox pool needs. Nothing here names a run, a person or a secret; the only identifier is the
 * organisation id, which is why the route is behind a token.
 */

const BUCKETS = [0.5, 1, 2, 5, 10, 20, 45, 90, 180];

const esc = (v: string): string =>
  v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labels = (l: Record<string, string>): string => {
  const parts = Object.entries(l).map(([k, v]) => `${k}="${esc(v)}"`);
  return parts.length ? `{${parts.join(',')}}` : '';
};

interface Hist {
  counts: number[];
  sum: number;
  n: number;
}

export class SandboxMetrics {
  private readonly starts = new Map<string, number>();
  private readonly hist = new Map<string, Hist>();
  private leader: () => boolean = () => false;

  constructor(private readonly states: () => Promise<SandboxState[]>) {}

  /** Tells whether this replica is the one sizing the pools. */
  isLeader(fn: () => boolean): void {
    this.leader = fn;
  }

  /** One sandbox was given to a run, or could not be. `seconds` is from asking to a connected runner. */
  record(e: {
    tier: 'run' | 'dense';
    warm: boolean;
    outcome: 'ok' | 'failed';
    seconds: number;
  }): void {
    const key = JSON.stringify({ tier: e.tier, warm: String(e.warm), outcome: e.outcome });
    this.starts.set(key, (this.starts.get(key) ?? 0) + 1);
    if (e.outcome !== 'ok') return;
    const hkey = JSON.stringify({ tier: e.tier, warm: String(e.warm) });
    const h = this.hist.get(hkey) ?? { counts: BUCKETS.map(() => 0), sum: 0, n: 0 };
    BUCKETS.forEach((b, i) => {
      if (e.seconds <= b) h.counts[i]!++;
    });
    h.sum += e.seconds;
    h.n++;
    this.hist.set(hkey, h);
  }

  async render(): Promise<string> {
    const out: string[] = [];
    const gauge = (name: string, help: string, rows: [Record<string, string>, number][]) => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
      for (const [l, v] of rows) out.push(`${name}${labels(l)} ${v}`);
    };
    const states = await this.states().catch(() => [] as SandboxState[]);
    const per = (
      pick: (s: SandboxState) => number | undefined,
    ): [Record<string, string>, number][] =>
      states.flatMap((s) => {
        const v = pick(s);
        return v === undefined ? [] : [[{ org: s.orgId }, v] as [Record<string, string>, number]];
      });
    gauge(
      'krama_sandbox_queue_length',
      'Runs waiting for a free slot, per organisation.',
      per((s) => s.demand?.queuedRuns),
    );
    gauge(
      'krama_sandbox_warm',
      'Warm sandboxes started and not claimed, per organisation.',
      per((s) => s.observation?.warm),
    );
    gauge(
      'krama_sandbox_warm_target',
      'Warm sandboxes the pool is set to keep, per organisation.',
      per((s) => s.observation?.warmTarget),
    );
    gauge(
      'krama_sandbox_active',
      'Sandboxes that hold a run, per organisation.',
      per((s) => s.observation?.active),
    );
    gauge(
      'krama_sandbox_pending',
      'Sandboxes no node has taken yet (what a node autoscaler sees), per organisation.',
      per((s) => s.observation?.pending),
    );
    gauge(
      'krama_sandbox_dense_pods',
      'Dense sandboxes, per organisation.',
      per((s) => s.observation?.dense?.pods),
    );
    gauge(
      'krama_sandbox_dense_runs',
      'Runs placed in dense sandboxes, per organisation.',
      per((s) => s.observation?.dense?.runs),
    );
    gauge(
      'krama_sandbox_dense_capacity',
      'Runs the dense sandboxes may hold at once, per organisation.',
      per((s) =>
        s.observation?.dense
          ? s.observation.dense.runsPerPod * s.observation.dense.maxPods
          : undefined,
      ),
    );
    gauge(
      'krama_pool_controller_leader',
      '1 on the replica that sizes the warm pools, 0 on the others.',
      [[{}, this.leader() ? 1 : 0]],
    );

    out.push(
      '# HELP krama_sandbox_starts_total Sandboxes given to runs, by tier and whether it was warm.',
      '# TYPE krama_sandbox_starts_total counter',
    );
    for (const [k, v] of this.starts)
      out.push(`krama_sandbox_starts_total${labels(JSON.parse(k) as Record<string, string>)} ${v}`);
    out.push(
      '# HELP krama_sandbox_start_seconds Time from asking for a sandbox to its runner being connected.',
      '# TYPE krama_sandbox_start_seconds histogram',
    );
    for (const [k, h] of this.hist) {
      const base = JSON.parse(k) as Record<string, string>;
      BUCKETS.forEach((b, i) =>
        out.push(
          `krama_sandbox_start_seconds_bucket${labels({ ...base, le: String(b) })} ${h.counts[i]}`,
        ),
      );
      out.push(`krama_sandbox_start_seconds_bucket${labels({ ...base, le: '+Inf' })} ${h.n}`);
      out.push(
        `krama_sandbox_start_seconds_sum${labels(base)} ${h.sum}`,
        `krama_sandbox_start_seconds_count${labels(base)} ${h.n}`,
      );
    }
    return `${out.join('\n')}\n`;
  }
}
