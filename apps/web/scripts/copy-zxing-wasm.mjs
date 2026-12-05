// Copies the ZXing reader WebAssembly file into public/ so the scanner loads it from our own origin
// (zxing-wasm would otherwise download it from the jsDelivr CDN). Runs before `next dev` and `next build`.
// Fails the build if the file does not match the SHA-256 the package declares for itself.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ZXING_WASM_SHA256, ZXING_WASM_VERSION } from 'zxing-wasm/reader'

const here = dirname(fileURLToPath(import.meta.url))
const src = fileURLToPath(import.meta.resolve('zxing-wasm/reader/zxing_reader.wasm'))
const wasm = readFileSync(src)
const sha = createHash('sha256').update(wasm).digest('hex')
if (sha !== ZXING_WASM_SHA256) {
  console.error(`zxing_reader.wasm: SHA-256 ${sha} no coincide con el del paquete (${ZXING_WASM_SHA256})`)
  process.exit(1)
}
const out = join(here, '..', 'public', 'vendor', 'zxing', 'zxing_reader.wasm')
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, wasm)
console.log(`zxing-wasm ${ZXING_WASM_VERSION}: ${wasm.length} bytes copiados a public/vendor/zxing (sha256 ok)`)
