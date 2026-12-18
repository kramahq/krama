import { toolDefinition, type ToolDefinition, type ToolOrigin } from '@kramahq/contract';

/** A tool that ships with Krama, the same for every organisation. */
export interface ShippedTool {
  origin: Extract<ToolOrigin, 'krama' | 'reviewed'>;
  /** Krama gives it to the agents that need it; it cannot be blocked or taken from them. */
  required: boolean;
  definition: ToolDefinition;
}

const npx = (pkg: string, version: string, ...rest: string[]) => ({
  kind: 'stdio' as const,
  command: 'npx',
  args: ['-y', `${pkg}@${version}`, ...rest],
});

/**
 * Krama's own tools (ADR-0039). The address and the token are variables: Krama fills them in when it starts the agent,
 * the address from the instance's setting for its tool endpoint and the token made for that one run. Neither is ever in a
 * pack or an agent's config.
 */
const own = (version: string): ShippedTool[] => [
  {
    origin: 'krama',
    required: true,
    definition: toolDefinition.parse({
      id: 'krama',
      name: 'Krama orchestration',
      purpose:
        'Lets the lead agent of a run hand work to the others, ask a person and keep the results.',
      description:
        'The tools Krama gives the agent that leads a run: hand a task to another agent, record how a step went, ask a person to decide, tell them something, keep and read files of the run, and look at the budget. The other agents of a run get only the tools that read the files a person attached. Krama checks every call itself.',
      purposes: [
        'orchestration',
        'delegate',
        'approval',
        'decision',
        'artifacts',
        'files',
        'budget',
      ],
      version,
      runs: 'server',
      server: {
        kind: 'http',
        url: '${KRAMA_MCP_URL}/mcp',
        headers: { Authorization: 'Bearer ${KRAMA_MCP_TOKEN}' },
      },
      needs: {},
      risk: 'write',
      riskNote:
        'Can start work for other agents and keep files in the run. It reaches nothing outside Krama.',
    }),
  },
];

/**
 * The reviewed set. Each entry was read against its package and its own documentation when it was added, at the version
 * pinned here: what it is started with, the variables it reads, the hosts it calls and what it is able to do. The risk is
 * Krama's reading of that, not the author's word. An entry is still only a candidate in an organisation until an
 * administrator there allows it.
 */
const reviewed: ShippedTool[] = [
  {
    origin: 'reviewed',
    required: false,
    definition: toolDefinition.parse({
      id: 'web-search',
      name: 'Web search',
      purpose: 'Search the web and read what comes back.',
      description:
        'Searches the web, news, images and places with Brave Search and gives the agent the results. It changes nothing anywhere. The words the agent searches for are sent to Brave.',
      purposes: ['search', 'web', 'internet', 'news', 'research', 'look up'],
      version: '2.2.0',
      runs: 'agent',
      server: {
        ...npx('@brave/brave-search-mcp-server', '2.2.0', '--transport', 'stdio'),
        env: { BRAVE_API_KEY: '${BRAVE_API_KEY}' },
      },
      needs: {
        secrets: [
          {
            variable: 'BRAVE_API_KEY',
            description: 'A Brave Search API key, from the Brave Search API dashboard.',
            required: true,
          },
        ],
        hosts: ['api.search.brave.com', 'registry.npmjs.org'],
        runtime: { node: 20, binaries: ['npx'] },
      },
      risk: 'read',
      riskNote: 'Only reads. What the agent searches for leaves this machine and goes to Brave.',
      homepage: 'https://github.com/brave/brave-search-mcp-server',
    }),
  },
  {
    origin: 'reviewed',
    required: false,
    definition: toolDefinition.parse({
      id: 'library-docs',
      name: 'Library documentation',
      purpose: 'Look up current documentation and examples for a code library.',
      description:
        'Finds a programming library by name and gives the agent its up-to-date documentation and code examples from Context7. It changes nothing. The library names and questions the agent asks are sent to Context7. Works without a key, at a lower rate.',
      purposes: ['documentation', 'docs', 'library', 'code', 'api reference', 'programming'],
      version: '4.9.14',
      runs: 'agent',
      server: npx('@upstash/context7-mcp', '4.9.14'),
      needs: {
        hosts: ['context7.com', 'mcp.context7.com', 'registry.npmjs.org'],
        runtime: { node: 20, binaries: ['npx'] },
      },
      risk: 'read',
      riskNote: 'Only reads. The questions the agent asks go to Context7.',
      homepage: 'https://github.com/upstash/context7',
    }),
  },
  {
    origin: 'reviewed',
    required: false,
    definition: toolDefinition.parse({
      id: 'library-docs-hosted',
      name: 'Library documentation (hosted)',
      purpose: 'Look up current documentation for a code library, with nothing to install.',
      description:
        'The same documentation lookup as Library documentation, reached at Context7’s own address, so nothing is downloaded or started on the agent’s machine. It changes nothing. The questions the agent asks are sent to Context7.',
      purposes: ['documentation', 'docs', 'library', 'code', 'api reference', 'programming'],
      version: '2026-12',
      runs: 'remote',
      server: { kind: 'http', url: 'https://mcp.context7.com/mcp' },
      needs: { hosts: ['mcp.context7.com'] },
      risk: 'read',
      riskNote: 'Only reads. The questions the agent asks go to Context7.',
      homepage: 'https://github.com/upstash/context7',
    }),
  },
  {
    origin: 'reviewed',
    required: false,
    definition: toolDefinition.parse({
      id: 'step-by-step-thinking',
      name: 'Step-by-step thinking',
      purpose: 'Helps an agent work through a hard problem one step at a time.',
      description:
        'Gives the agent a place to write its reasoning as numbered steps, revise them and branch. It reads and changes nothing outside itself and calls no other service once it has started.',
      purposes: ['thinking', 'reasoning', 'planning', 'problem solving'],
      version: '2.2.2',
      runs: 'agent',
      server: npx('@modelcontextprotocol/server-sequential-thinking', '2.2.2'),
      needs: {
        hosts: ['registry.npmjs.org'],
        runtime: { node: 24, binaries: ['npx'] },
      },
      risk: 'read',
      riskNote: 'Touches nothing: no files, no other service.',
      homepage: 'https://github.com/modelcontextprotocol/servers',
    }),
  },
  {
    origin: 'reviewed',
    required: false,
    definition: toolDefinition.parse({
      id: 'browser',
      name: 'Web browser',
      purpose: 'Open web pages, read them, click and fill in forms like a person would.',
      description:
        'Drives a real browser with Playwright: opens pages, reads them, clicks, types and submits forms, and can save files a page offers. It can act on any site the machine can reach, so it can change things there and send out whatever the agent types. The browser is downloaded the first time it runs.',
      purposes: ['browser', 'web', 'website', 'forms', 'click', 'automation', 'scrape'],
      version: '0.0.88',
      runs: 'agent',
      server: npx('@playwright/mcp', '0.0.88', '--headless', '--isolated'),
      needs: {
        hosts: ['registry.npmjs.org'],
        anyHost: true,
        files: 'Saves downloads and the browser itself on the machine.',
        runtime: { node: 20, binaries: ['npx'] },
      },
      risk: 'send',
      riskNote:
        'Can reach any website, submit forms there and send out whatever the agent gives it. A person is asked before each use.',
      homepage: 'https://github.com/microsoft/playwright-mcp',
    }),
  },
];

/** Everything that ships with this build, Krama's own first. */
export const shippedTools = (engineVersion: string): ShippedTool[] => [
  ...own(engineVersion || '0.0.0'),
  ...reviewed,
];
