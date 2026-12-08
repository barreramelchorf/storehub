// Builds the Open Graph image of the landing (1200x630) from the card preview (PassPreview) captured by landing-screenshots.mjs
// into RAW_DIR. Run after landing-screenshots.mjs.
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const sharp = createRequire(new URL('../apps/api/package.json', import.meta.url))('sharp')
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/web/public/landing')
const raw = process.env.RAW_DIR ?? '/tmp/landing-raw'
const card = await sharp(path.join(raw, 'wallet-apple.png')).resize({ height: 470 }).png().toBuffer()
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0A2540"/><stop offset="1" stop-color="#635BFF"/></linearGradient></defs>
<rect width="1200" height="630" fill="url(#g)"/>
<text x="70" y="120" font-family="Helvetica, Arial, sans-serif" font-size="34" font-weight="700" fill="#ffffff" opacity="0.9">StoreHub</text>
<text x="70" y="250" font-family="Helvetica, Arial, sans-serif" font-size="64" font-weight="800" fill="#ffffff">Que tus clientes</text>
<text x="70" y="326" font-family="Helvetica, Arial, sans-serif" font-size="64" font-weight="800" fill="#ffffff">vuelvan, con una</text>
<text x="70" y="402" font-family="Helvetica, Arial, sans-serif" font-size="64" font-weight="800" fill="#ffffff">tarjeta en su celular</text>
<text x="70" y="480" font-family="Helvetica, Arial, sans-serif" font-size="28" fill="#ffffff" opacity="0.85">Apple Wallet y Google Wallet. Pruébala ahora.</text>
</svg>`
await sharp(Buffer.from(svg)).composite([{ input: card, left: 800, top: 80 }]).jpeg({ quality: 82, mozjpeg: true }).toFile(path.join(dir, 'og.jpg'))
console.log('og.jpg listo')

// Icons of the landing (the platform root has no favicon of its own): a brand square with an "S".
const icon = (size) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${Math.round(size * 0.22)}" fill="#635BFF"/><text x="50%" y="50%" dy="${Math.round(size * 0.12)}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="${Math.round(size * 0.62)}" font-weight="800" fill="#ffffff">S</text></svg>`)
for (const size of [32, 180]) await sharp(icon(size)).png({ compressionLevel: 9 }).toFile(path.join(dir, `icon-${size}.png`))
console.log('iconos listos')
