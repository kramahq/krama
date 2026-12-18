import { describe, expect, it } from 'vitest';
import {
  API_BASE_PATH,
  RUNNER_RESCUE_REASONS,
  agent,
  gitStatus,
  treeEntry,
} from '@kramahq/contract';
import { RESCUE_REASONS, primitives } from '@kramahq/runner-protocol';
import { z } from 'zod';

/** The runner protocol keeps its own copies of these shapes (it may import nothing internal); they must not drift. */
describe('runner protocol primitives match the API contract', () => {
  const shape = (s: z.ZodType): unknown => z.toJSONSchema(s);

  it('uses the same API base path', () => {
    expect(primitives.API_BASE_PATH).toBe(API_BASE_PATH);
  });
  it('knows the same agent states', () => {
    expect(shape(primitives.agentStatus)).toEqual(shape(agent.shape.status));
  });
  it('lists workspace entries the same way', () => {
    expect(shape(primitives.treeEntry)).toEqual(shape(treeEntry));
  });
  it('reports git state the same way', () => {
    expect(shape(primitives.gitStatus)).toEqual(shape(gitStatus));
  });
  it('names the same reasons a runner reaches Krama through the fallback', () => {
    expect([...RUNNER_RESCUE_REASONS]).toEqual([...RESCUE_REASONS]);
  });
});
