import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      // client.js is a hand-written browser factory exercised by the smoke test
      // (loaded via new Function, not v8-instrumented); gate the host TS logic.
      exclude: ['src/client.js'],
      thresholds: { lines: 90, branches: 85, functions: 90, statements: 90 },
    },
  },
})
