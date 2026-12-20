import { describe, it, expect, vi } from 'vitest'

// pass-builder imports the database client; resolveProgramPassData itself does not touch it.
vi.mock('@storehub/db', () => ({ db: {} }))
import { normalizeHexColor, hexColorOr, normalizeHref, safeHref, resolveStampColors } from '@storehub/schemas'
import { parseConfigUpdate, parseNewTenantConfig, publicTenantConfig } from '../lib/tenant-config.js'
const { resolveProgramPassData } = await import('../lib/loyalty/pass-builder.js')

describe('normalizeHexColor / hexColorOr', () => {
  it('normaliza a #rrggbb en minúsculas', () => {
    expect(normalizeHexColor('#635BFF')).toBe('#635bff')
    expect(normalizeHexColor(' ABC ')).toBe('#aabbcc')
    expect(normalizeHexColor('0A2540')).toBe('#0a2540')
  })
  it('rechaza todo lo demás', () => {
    for (const bad of ['red', 'rgb(1,2,3)', 'url(x)', '#12345', '#1234567', 'red;}</style><script>', '#fff"onload="x', '', null, undefined, 5, {}]) expect(normalizeHexColor(bad)).toBeNull()
    expect(hexColorOr('red', '#111111')).toBe('#111111')
  })
  it('resolveStampColors no confía en el color de respaldo', () => {
    const c = resolveStampColors({}, '"><script>alert(1)</script>')
    expect(c.background).toBe('#1f2937')
    expect(JSON.stringify(c)).not.toContain('script')
  })
})

describe('normalizeHref / safeHref', () => {
  it('antepone https:// a un dominio y sube http a https', () => {
    expect(normalizeHref('facebook.com/xalli')).toBe('https://facebook.com/xalli')
    expect(normalizeHref('www.facebook.com/x')).toBe('https://www.facebook.com/x')
    expect(normalizeHref('http://facebook.com/x')).toBe('https://facebook.com/x')
    expect(normalizeHref('  https://facebook.com/x  ')).toBe('https://facebook.com/x')
    expect(normalizeHref('facebook.com:443/x')).toBe('https://facebook.com/x')
  })
  it('rechaza esquemas peligrosos y formas raras', () => {
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\nscript:alert(1)', 'java\tscript:alert(1)', ' javascript:alert(1)', 'data:text/html,<script>', 'vbscript:x', 'file:///etc/passwd',
      'https://user:pw@evil.com', 'https://x', 'localhost', '//evil.com@', 'https://a.com/"onmouseover="x', 'https://a.com/\\evil', 'ftp://a.com', '', '   ', null, 5]) {
      expect(normalizeHref(bad), String(bad)).toBeNull()
    }
    expect(safeHref('javascript:alert(1)')).toBeUndefined()
  })
})

describe('parseConfigUpdate', () => {
  const stored = { demo: undefined, branding: { primaryColor: '#111111', logoUrl: '/api/x.png', extra: 'k' }, social: { facebook: 'facebook.com/old' }, modules: { pos: true, loyalty: true, cashSessions: false }, payments: { pointAccessToken: 'tok' }, legacyKey: 1 }
  const form = {
    branding: { primaryColor: '#635BFF', secondaryColor: '#0A2540' },
    contact: { address: 'Calle 1', phone: '55', whatsapp: '55', email: 'a@b.invalid', hours: '9-5' },
    social: { instagram: '@xalli', facebook: 'facebook.com/xalli', tiktok: '', website: '' },
    meta: { title: 'Xalli', description: '' },
    weekStart: 1,
    modules: { multicomanda: true, modifiers: false, requireCashAmount: false, tipReminder: false, cashSessions: true },
    payments: { pointTerminalId: 'T1' },
  }
  it('el formulario normal pasa y se normaliza', () => {
    const r = parseConfigUpdate(form, stored)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.sections.branding).toEqual({ primaryColor: '#635bff', secondaryColor: '#0a2540', logoUrl: '/api/x.png', extra: 'k' })
    expect(r.sections.social).toEqual({ instagram: '@xalli', facebook: 'https://facebook.com/xalli', tiktok: '', website: '' })
    expect(r.weekStart).toBe(1)
    expect(r.notes).toEqual([])
  })
  it('rechaza demo y productos del plan, pero tolera que una página vieja los repita igual', () => {
    expect(parseConfigUpdate({ ...form, demo: true }, stored).ok).toBe(false)
    expect(parseConfigUpdate({ ...form, demo: false }, stored).ok).toBe(false)
    expect(parseConfigUpdate({ ...form, modules: { pos: false } }, stored).ok).toBe(false)
    expect(parseConfigUpdate({ ...form, modules: { loyaltyMultiProgram: true } }, stored).ok).toBe(false)
    expect(parseConfigUpdate({ ...form, modules: { pos: true, loyalty: true, cashSessions: true } }, stored).ok).toBe(true)
  })
  it('descarta claves desconocidas y lo avisa', () => {
    const r = parseConfigUpdate({ ...form, evil: { a: 1 }, branding: { ...form.branding, hack: 'x' } }, stored)
    expect(r.ok && r.notes).toEqual(expect.arrayContaining(['dropped key evil', 'dropped key branding.hack']))
    expect(r.ok && JSON.stringify(r.sections)).not.toContain('hack')
  })
  it('rechaza valores nuevos inválidos con mensaje en español', () => {
    const bad = (patch: any) => parseConfigUpdate({ ...form, ...patch }, stored)
    for (const [patch, text] of [
      [{ branding: { primaryColor: 'red' } }, 'color primario'],
      [{ branding: { secondaryColor: 'red;}</style>' } }, 'color secundario'],
      [{ social: { facebook: 'javascript:alert(1)' } }, 'Facebook'],
      [{ social: { website: 'data:text/html,x' } }, 'sitio web'],
      [{ contact: { email: 'no-es-correo' } }, 'correo'],
      [{ contact: { address: 'x'.repeat(501) } }, 'dirección'],
      [{ weekStart: 7 }, 'semana'],
      [{ meta: 'x' }, 'no es válida'],
      [{ branding: [] }, 'no es válida'],
    ] as const) {
      const r = bad(patch)
      expect(r.ok, JSON.stringify(patch)).toBe(false)
      if (!r.ok) expect(r.error).toContain(text)
    }
  })
  it('un valor viejo inválido que el formulario reenvía igual se limpia en vez de bloquear el guardado', () => {
    const legacy = { ...stored, branding: { primaryColor: 'azul', logoUrl: '/api/x.png' }, social: { facebook: 'javascript:alert(1)' } }
    const r = parseConfigUpdate({ ...form, branding: { primaryColor: 'azul', secondaryColor: '#0A2540' }, social: { ...form.social, facebook: 'javascript:alert(1)' } }, legacy)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect((r.sections.branding as any).primaryColor).toBeUndefined()
    expect((r.sections.social as any).facebook).toBeUndefined()
    expect(r.notes.join()).toContain('cleared stored value social.facebook')
  })
  it('descuento máximo del cajero: entero de 0 a 100; cualquier otra cosa se rechaza con mensaje claro', () => {
    for (const ok of [0, 1, 20, 100]) {
      const r = parseConfigUpdate({ ...form, cashierDiscountMaxPercent: ok }, stored)
      expect(r.ok, String(ok)).toBe(true)
      if (r.ok) expect(r.cashierDiscountMaxPercent).toBe(ok)
    }
    for (const bad of [-1, 101, 2.5, 'x', '20', null, Number.NaN, [], {}, true]) {
      const r = parseConfigUpdate({ ...form, cashierDiscountMaxPercent: bad }, stored)
      expect(r.ok, JSON.stringify(bad)).toBe(false)
      if (!r.ok) expect(r.error).toBe('El descuento máximo del cajero debe ser un número entero de 0 a 100.')
    }
  })
  it('sin el campo (página vieja): no se toca el valor guardado', () => {
    const r = parseConfigUpdate({ ...form }, { ...stored, cashierDiscountMaxPercent: 20 })
    expect(r.ok && r.cashierDiscountMaxPercent).toBeFalsy()
  })
  it('una tienda nueva puede traerlo desde la plataforma y se valida igual', () => {
    const ok = parseNewTenantConfig({ cashierDiscountMaxPercent: 30 })
    expect(ok.ok && ok.config.cashierDiscountMaxPercent).toBe(30)
    expect(parseNewTenantConfig({ cashierDiscountMaxPercent: 101 }).ok).toBe(false)
  })
  it('no pierde lo que el formulario no edita (merge sobre lo guardado)', () => {
    const r = parseConfigUpdate({ meta: { title: 'Nuevo' } }, stored)
    expect(r.ok && Object.keys(r.sections)).toEqual(['meta'])
  })
})

describe('parseNewTenantConfig (plataforma)', () => {
  it('permite productos y switches, descarta demo/llaves desconocidas', () => {
    const r = parseNewTenantConfig({ branding: { primaryColor: '#ABCDEF' }, modules: { pos: true, loyalty: true, demo: true, evil: true, cashSessions: 'x' }, payments: { pointAccessToken: 'tok', other: 1 }, junk: 1 })
    expect(r.ok && r.config).toEqual({ branding: { primaryColor: '#abcdef' }, modules: { pos: true, loyalty: true }, payments: { pointAccessToken: 'tok' } })
    expect(parseNewTenantConfig({ demo: true }).ok).toBe(false)
    expect(parseNewTenantConfig({ social: { facebook: 'javascript:1' } }).ok).toBe(false)
  })
})

describe('lo ya guardado no llega como CSS ni como enlace', () => {
  it('publicTenantConfig limpia colores y enlaces viejos', () => {
    const pub: any = publicTenantConfig({ branding: { primaryColor: 'red;}', secondaryColor: '#ABCDEF' }, social: { facebook: 'javascript:alert(1)', website: 'x.com', instagram: 'a' } })
    expect(pub.branding).toEqual({ secondaryColor: '#ABCDEF' })
    expect(pub.social).toEqual({ website: 'https://x.com/', instagram: 'a' })
  })
  it('el pase usa colores válidos o los de respaldo', () => {
    const d = resolveProgramPassData({ name: 'p', branding: { bgColor: 'url(x)', stampFilledColor: '"><script>' } }, { name: 't', config: { branding: { primaryColor: 'EEE', secondaryColor: 'nope' } } })
    expect(d.branding.bgColor).toBe('#eeeeee')
    expect(resolveProgramPassData({ name: 'p', branding: { bgColor: '#ABCDEF' } }, null).branding.bgColor).toBe('#ABCDEF') // valid colors keep their case (pass image versions)
    expect(d.branding.labelColor).toBeUndefined()
    expect(d.branding.stampFilledColor).toBeUndefined()
  })
})
