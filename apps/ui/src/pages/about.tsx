import type { BackendDescriptor } from '@kramahq/contract';
import { useBackends, useCapabilities } from '@/api/queries';
import { ProductLinks, REPOSITORY } from '@/components/product-links';
import {
  Button,
  Card,
  Notice,
  Page,
  PageHeader,
  Section,
  Skeleton,
} from '@/components/ui/primitives';
import logo from '@/assets/logo.svg';

const CONTRIBUTING = 'https://github.com/kramahq/.github/blob/main/CONTRIBUTING.md';
const WRAPPERS = 'https://github.com/shashikanth-gs/a2a-wrapper';

/** What the packages inside the wrappers are for. One without words here is still listed. */
const SHARED: Record<string, { what: string; href: string }> = {
  '@a2a-wrapper/core': { what: 'What every agent wrapper is built on', href: WRAPPERS },
  'a2a-mcp-skillmap': {
    what: 'Lets one agent call another',
    href: 'https://github.com/shashikanth-gs/a2a-mcp-skillmap',
  },
};

interface Part {
  name: string;
  what: string;
  version: string;
  href?: string | undefined;
}

/** The wrapper of each agent, then what the wrappers share: once, or once for each version when they differ. */
export function partsOf(backends: readonly BackendDescriptor[]): {
  agents: Part[];
  shared: Part[];
} {
  const agents = backends.map((b) => ({
    name: b.package.name,
    what: b.label,
    version: b.package.version ?? b.package.minVersion ?? 'Not pinned',
    // Only Krama's own wrappers live there; one an operator added has its own page, or none.
    href:
      b.origin === 'user' || b.origin === 'pack' ? b.package.docs : `${WRAPPERS}/tree/main/${b.id}`,
  }));
  const shared = new Map<string, Part>();
  for (const b of backends)
    for (const [name, version] of Object.entries(b.package.includes ?? {}))
      shared.set(`${name}@${version}`, {
        name,
        version,
        what: SHARED[name]?.what ?? 'Comes with the agent wrappers',
        href: SHARED[name]?.href,
      });
  return { agents, shared: [...shared.values()] };
}

function Parts({ items }: { items: readonly Part[] }) {
  return (
    <Card className="overflow-hidden">
      <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
        {items.map((p) => (
          <li
            key={`${p.name}@${p.version}`}
            className="flex min-h-14 items-center justify-between gap-4 px-4 py-2.5"
          >
            <span className="flex min-w-0 flex-col">
              <span className="text-sm font-medium break-words">{p.what}</span>
              {p.href ? (
                <a
                  href={p.href}
                  target="_blank"
                  rel="noopener"
                  className="measured self-start text-[13px] break-all text-ink2"
                >
                  {p.name}
                </a>
              ) : (
                <span className="measured text-[13px] break-all text-ink2">{p.name}</span>
              )}
            </span>
            <span className="measured shrink-0 text-sm">{p.version}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Which Krama runs here and what it runs with, for whoever is asked "which version is it?". */
export function AboutPage() {
  const caps = useCapabilities();
  const backends = useBackends();
  const { agents, shared } = partsOf(backends.data?.items ?? []);
  return (
    <Page width="narrow">
      <PageHeader title="About Krama" />
      <div className="flex flex-col gap-8">
        <div className="panel flex flex-wrap items-center gap-4 p-4 md:p-6">
          <img src={logo} alt="" className="size-12 shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-[17px] font-semibold tracking-[-0.02em]">Krama</span>
              {caps.data && <span className="measured text-sm">{caps.data.engineVersion}</span>}
            </span>
            <span className="text-[13px] text-ink2">
              Runs the coding agents you already use as one team
            </span>
            <ProductLinks className="text-ink2" />
          </div>
        </div>

        <Section
          title="What it runs with"
          sub="The agent wrappers, at the versions this Krama uses"
        >
          {backends.isPending ? (
            <div className="flex flex-col gap-2" aria-busy="true">
              <Skeleton className="h-14 rounded-control" />
              <Skeleton className="h-14 rounded-control" />
              <Skeleton className="h-14 rounded-control" />
            </div>
          ) : backends.isError ? (
            <Notice
              tone="bad"
              title="The versions did not load"
              action={
                <Button size="sm" onClick={() => void backends.refetch()}>
                  Try again
                </Button>
              }
            >
              {backends.error instanceof Error ? backends.error.message : 'Try again in a moment.'}
            </Notice>
          ) : (
            <Parts items={agents} />
          )}
        </Section>
        {shared.length > 0 && (
          <Section title="Inside the wrappers">
            <Parts items={shared} />
          </Section>
        )}

        <p className="m-0 text-xs text-ink3">
          Created and maintained by Shashi Kanth G S.{' '}
          <a
            href={CONTRIBUTING}
            target="_blank"
            rel="noopener"
            className="underline underline-offset-4"
          >
            Contributions are open
          </a>
          , under the{' '}
          <a
            href={`${REPOSITORY}/blob/main/LICENSE`}
            target="_blank"
            rel="noopener"
            className="underline underline-offset-4"
          >
            Apache 2.0 licence
          </a>
          .
        </p>
      </div>
    </Page>
  );
}
