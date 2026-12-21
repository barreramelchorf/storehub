import { defineConfig } from 'vitest/config'

// Browser e2e suite: real Chrome against the Docker Compose stack running the PRODUCTION images
// (docker-compose.prod-image.yml). See docs/local-testing.md. Not part of `pnpm test` (vitest.config.ts excludes this folder).
export default defineConfig({
  test: {
    root: __dirname,
    include: ['*.spec.ts'],
    globalSetup: ['./global-setup.ts'],
    environment: 'node',
    // One shared set of stores and an in-memory API rate limiter: run one file at a time.
    fileParallelism: false,
    testTimeout: 90_000,
    hookTimeout: 120_000,
    reporters: ['verbose'],
  },
})
