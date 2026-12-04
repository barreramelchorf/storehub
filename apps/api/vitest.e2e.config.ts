import { defineConfig } from 'vitest/config'

// End-to-end suite against the local Docker Compose stack (see docs/local-testing.md).
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['e2e/**/*.e2e.test.ts'],
    globalSetup: ['e2e/global-setup.ts'],
    // One shared database and an in-memory Point simulator: run files one after another.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
})
