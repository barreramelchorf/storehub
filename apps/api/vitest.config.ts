import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    // End-to-end tests need the Docker Compose stack: run them with `pnpm e2e`.
    exclude: ['**/node_modules/**', 'e2e/**'],
  },
})
