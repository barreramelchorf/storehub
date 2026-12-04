// Bundle the API server and the worker to plain JS so production starts with `node` instead of compiling
// TypeScript at boot with tsx.
//
// npm dependencies are bundled too. Profiling the start on the staging node showed that most of the boot
// CPU was Node's module loader walking thousands of node_modules files (package.json lookups, stat,
// realpath, per-file compile), not our code. Bundling them cut the boot from ~7.5 s to ~2 s of CPU there
// (see TECH_DEBT, "Pre-compilar TypeScript del API").
//
// Kept external (resolved from node_modules at runtime):
// - sharp: native addon, cannot be bundled.
// - pino-pretty, pg-native: optional, never installed in production; leaving them external keeps
//   esbuild from failing on their optional requires.
//
// Checked before bundling: no bundled dependency reads files next to its own code on our paths
// (passkit gets buffers, not a model folder; pino transports are not used; pg-boss only reads /proc).
// If a new dependency needs __dirname-relative files, add it to EXTERNAL and test with
// docker-compose.prod-image.yml.
import { build } from 'esbuild'

const EXTERNAL = ['sharp', 'pino-pretty', 'pg-native']

await build({
  entryPoints: { server: 'src/server.ts', worker: 'src/worker.ts' },
  outdir: 'dist',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  external: EXTERNAL,
  // Bundled CJS dependencies call require() and use __dirname/__filename; ESM output has neither.
  banner: {
    js: [
      "import { createRequire as __sh_createRequire } from 'node:module';",
      "import { fileURLToPath as __sh_fileURLToPath } from 'node:url';",
      "import { dirname as __sh_dirname } from 'node:path';",
      'const require = __sh_createRequire(import.meta.url);',
      'const __filename = __sh_fileURLToPath(import.meta.url);',
      'const __dirname = __sh_dirname(__filename);',
    ].join(' '),
  },
  logLevel: 'info',
})
