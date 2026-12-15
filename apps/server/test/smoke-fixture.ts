import type { AgentDefinition } from '@kramahq/contract';

/** An agent definition for the real-wrapper smoke tests, with the options a test passes. */
export const definition = (
  options: Record<string, unknown> = {},
  over: Partial<AgentDefinition> = {},
): AgentDefinition => ({
  id: 'developer/default',
  role: 'developer',
  variant: 'default',
  name: 'Developer',
  description: 'Dev agent',
  backend: { wrapper: 'a2a-fake', model: 'm-1', options: { fake: options } },
  skills: [],
  mcpServers: [],
  permissions: { tools: {} },
  memory: { enabled: false, scopes: [] },
  capabilities: ['code'],
  source: { type: 'local' },
  links: {},
  ...over,
});
