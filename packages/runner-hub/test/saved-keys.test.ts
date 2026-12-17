import { describe, expect, it } from 'vitest';
import type { SpawnSpec } from '@kramahq/engine';
import { withSavedKeys } from '../src/remote-runtime.js';

const auth = {
  default: 'subscriptionLogin',
  modes: [
    { mode: 'subscriptionLogin', env: [] },
    { mode: 'apiKey', env: ['ANTHROPIC_API_KEY'] },
  ],
} as never;
const spec = (backend: Record<string, unknown>) =>
  ({ definition: { backend: { wrapper: 'a2a-claude', ...backend } } }) as unknown as SpawnSpec;
const has = async (name: string) => name === 'ANTHROPIC_API_KEY';

describe('withSavedKeys', () => {
  it('binds a saved key when the agent binds none', async () => {
    const out = await withSavedKeys(spec({}), auth, has);
    expect(out.definition.backend.secrets).toEqual({ ANTHROPIC_API_KEY: 'ANTHROPIC_API_KEY' });
  });
  it('keeps the agent\'s own binding', async () => {
    const s = spec({ secrets: { ANTHROPIC_API_KEY: 'team-key' } });
    expect(await withSavedKeys(s, auth, has)).toBe(s);
  });
  it('binds nothing when no key is saved', async () => {
    const s = spec({});
    expect(await withSavedKeys(s, auth, async () => false)).toBe(s);
  });
  it('binds nothing when the agent asks for a subscription login', async () => {
    const s = spec({ authMode: 'subscriptionLogin' });
    expect(await withSavedKeys(s, auth, has)).toBe(s);
  });
});