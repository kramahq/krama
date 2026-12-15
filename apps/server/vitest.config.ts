import { defineConfig } from 'vitest/config';

// These tests start whole servers, databases and timer loops. Alone each takes a second or two; with every package's
// tests running at once they have taken eight, so the default five-second limit failed tests that were not broken.
// The setup file hands tests a pre-migrated embedded database instead of migrating a new one for every server.
export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 60_000,
    setupFiles: ['./test/setup/seed-pglite.ts'],
  },
});
