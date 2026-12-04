// Bundle the API server and the worker to plain JS so production starts with `node` instead of compiling
// TypeScript at boot with tsx (that compile was the CPU spike on every pod start, see TECH_DEBT).
// Workspace packages (@storehub/*) ship TypeScript sources, so they are bundled in. Every other npm package
// stays external and is resolved from node_modules at runtime (native modules like sharp must not be bundled).
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const external = Object.keys(pkg.dependencies ?? {}).filter((d) => !d.startsWith('@storehub/'))
  .flatMap((d) => [d, `${d}/*`])

await build({
  entryPoints: { server: 'src/server.ts', worker: 'src/worker.ts' },
  outdir: 'dist',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  external,
  // Some CJS dependencies call require(); give ESM output a working require.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'info',
})
