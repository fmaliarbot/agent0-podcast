import { defineConfig } from 'vitest/config';

/**
 * Integration test configuration for Claude CLI runner tests.
 *
 * These tests spawn actual Claude CLI processes and require:
 * - Claude CLI installed and in PATH
 * - CLAUDE_CODE_OAUTH_TOKEN environment variable set
 *
 * Run with: npm run test:integration
 */
export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['src/__tests__/runners/**/*.test.ts'],
    // Long timeout for CLI operations (3 minutes per test)
    testTimeout: 180000,
    // Run tests sequentially to avoid resource contention
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
  },
});
