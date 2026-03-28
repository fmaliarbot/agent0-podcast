import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['src/__tests__/e2e/**/*.test.ts'],
    // Global setup/teardown for NATS and daemon
    globalSetup: ['src/__tests__/e2e/setup.ts'],
    // Longer timeouts for E2E tests
    testTimeout: 180000,
    hookTimeout: 60000,
    // Run tests sequentially to avoid conflicts
    // Vitest 4: fileParallelism=false ensures files run sequentially
    fileParallelism: false,
    // Run test files sequentially, one at a time
    maxWorkers: 1,
    minWorkers: 1,
  },
});
