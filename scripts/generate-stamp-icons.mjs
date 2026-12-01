// Regenerate packages/schemas/src/stamp-icons.ts (only the icons listed below).
// Usage:  mkdir -p /tmp/icons && cd /tmp/icons \
//   && npm pack @phosphor-icons/core && tar -xzf phosphor-icons-core-*.tgz \
//   && mkdir -p lucide && (cd lucide && npm pack lucide-static && tar -xzf lucide-static-*.tgz) \
//   && node /path/to/repo/scripts/generate-stamp-icons.mjs
import fs from 'node:fs'
const list = [['star','Estrella'],['heart','Corazón'],['gift','Regalo'],['crown','Corona'],['sparkle','Destello'],['smiley','Carita'],['lightning','Rayo'],
 ['coffee','Café'],['coffee-bean','Grano de café'],['cup-soda','Vaso con popote (boba)'],['ice-cream','Helado'],['popsicle','Paleta'],['cake','Pastel'],['cookie','Galleta'],
 ['bread','Pan'],['cheese','Queso'],['pizza','Pizza'],['hamburger','Hamburguesa'],['bowl-food','Tazón'],['bowl-steam','Sopa'],['orange-slice','Naranja'],
 ['beer-bottle','Cerveza'],['pint-glass','Tarro'],['wine','Vino'],['martini','Cóctel'],['paw-print','Mascotas'],['scissors','Barbería'],['sneaker','Tenis'],
 ['barbell','Gimnasio'],['flower','Flor'],['leaf','Hoja'],['drop','Gota'],['pill','Farmacia']]
const inner = (s) => s.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '').replace(/\s*(fill|stroke)="currentColor"/g, '').replace(/\n\s*/g, '').trim()
const rows = list.map(([id, label]) => {
  if (id === 'cup-soda') return { id, label, viewBox: 24, stroke: true, body: inner(fs.readFileSync('lucide/package/icons/cup-soda.svg', 'utf8')) }
  return { id, label, viewBox: 256, stroke: false, body: inner(fs.readFileSync(`package/assets/fill/${id}-fill.svg`, 'utf8')) }
})
for (const r of rows) if (/<(script|image|foreignObject)|on[a-z]+=|href/i.test(r.body)) throw new Error('contenido inesperado en ' + r.id)
const pv = JSON.parse(fs.readFileSync('package/package.json', 'utf8')).version
const lv = JSON.parse(fs.readFileSync('lucide/package/package.json', 'utf8')).version
const out = `/**
 * Icons a program can pick for its stamps. SVG data copied (not imported) from:
 *  - Phosphor Icons ${pv} (@phosphor-icons/core), "fill" weight, viewBox 0 0 256 256 — MIT License,
 *    Copyright (c) 2023 Phosphor Icons. https://github.com/phosphor-icons/core
 *  - Lucide ${lv} (lucide-static), "cup-soda", viewBox 0 0 24 24, stroke icon — ISC License,
 *    Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT);
 *    all other copyright (c) for Lucide are held by Lucide Contributors 2022. https://lucide.dev
 * Generated file (only the listed icons, to keep the bundle small). Do not edit by hand.
 */

export interface StampIcon {
  id: string
  label: string
  viewBox: number
  /** true = outline icon drawn with stroke (Lucide); false = filled shapes (Phosphor fill). */
  stroke: boolean
  /** Inner SVG markup (paths/shapes, no colors). */
  body: string
}

export const STAMP_ICONS: readonly StampIcon[] = ${JSON.stringify(rows, null, 2)} as const

export const DEFAULT_STAMP_ICON = 'star'
export const STAMP_ICON_IDS = STAMP_ICONS.map((i) => i.id) as [string, ...string[]]

export function getStampIcon(id: string | undefined | null): StampIcon {
  return STAMP_ICONS.find((i) => i.id === id) ?? (STAMP_ICONS.find((i) => i.id === DEFAULT_STAMP_ICON) as StampIcon)
}
`
fs.writeFileSync(new URL('../packages/schemas/src/stamp-icons.ts', import.meta.url), out)
console.log('íconos:', rows.length, '| bytes:', out.length)
