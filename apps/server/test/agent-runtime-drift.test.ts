import { describe, expect, it } from 'vitest';
import * as runtime from '@kramahq/agent-runtime';
import {
  COMMON_CONFIG_SECTIONS,
  agent,
  backendCheckResult,
  backendDescriptor,
} from '@kramahq/contract';
import { z } from 'zod';

/**
 * The agent runtime keeps its own copies of the backend descriptor and the agent's states (it may import nothing of the
 * control plane, ADR-0037). They must not drift from the API contract. The server's adapter checks the TypeScript side
 * when it compiles; this checks the schemas.
 */
describe('agent runtime copies match the API contract', () => {
  const shape = (s: z.ZodType): unknown => z.toJSONSchema(s, { unrepresentable: 'any' });

  it('describes a backend the same way', () => {
    expect(shape(runtime.backendDescriptor)).toEqual(shape(backendDescriptor));
  });
  it('knows the same common config sections', () => {
    expect([...runtime.COMMON_CONFIG_SECTIONS]).toEqual([...COMMON_CONFIG_SECTIONS]);
  });
  it('knows the same agent states', () => {
    const states: runtime.AgentStatus[] = ['starting', 'idle', 'busy', 'unhealthy', 'stopped'];
    expect(agent.shape.status.options).toEqual(states);
  });
  it('reports a doctor check in the shape the API returns', async () => {
    const d = runtime.BackendRegistry.withBuiltins().list()[0]!;
    const result = await runtime.checkBackend(d, {
      run: async () => ({ ok: true, output: '' }),
      get: async () => ({ ok: true, output: '' }),
    });
    expect(backendCheckResult.safeParse(result).success).toBe(true);
  });
  it('accepts every built-in descriptor under the contract schema', () => {
    for (const raw of runtime.BUILTIN_BACKENDS)
      expect(backendDescriptor.safeParse(raw).success, String((raw as { id: string }).id)).toBe(
        true,
      );
  });
});
