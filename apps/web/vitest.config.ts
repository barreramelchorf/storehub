import { defineConfig, configDefaults } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    // The browser suite (pnpm e2e:browser) needs the Compose stack and has its own config.
    exclude: [...configDefaults.exclude, 'e2e-browser/**'],
  },
  resolve: {
    alias: {
      '@': new URL('./src', import.meta.url).pathname,
    },
  },
})
