import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false, // Explicit imports for clarity
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts'],
    exclude: [
      // Exclude integration tests - they require Claude CLI and are long-running
      'src/__tests__/runners/**/*.test.ts',
      // Exclude E2E tests - they require Docker, NATS, and other infrastructure
      'src/__tests__/*e2e*.test.ts',
      'src/__tests__/e2e/**/*.test.ts',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/__tests__/**', 'src/**/*.d.ts'],
    },
    testTimeout: 10000,
  },
});
