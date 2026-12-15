import { defineConfig } from 'vitest/config';

// These tests start whole servers, databases and timer loops. Alone each takes a second or two; with every package's
// tests running at once they have taken eight, so the default five-second limit failed tests that were not broken.
export default defineConfig({ test: { testTimeout: 60_000, hookTimeout: 60_000 } });
