import { describe, it, expect } from 'vitest'
import { CUSTOM_DOMAIN_UNAVAILABLE_TEXT, customDomainFailure } from '../custom-domain-fallback'

describe('dominio propio sin tienda cargada', () => {
  it('una tienda que no existe (404 de la API) es 404', () => {
    expect(customDomainFailure(Object.assign(new Error('x'), { status: 404 }))).toBe('not-found')
  })
  it('cualquier otra falla (API caída, 500, red) muestra un mensaje neutro, nunca la landing', () => {
    for (const err of [Object.assign(new Error('x'), { status: 500 }), Object.assign(new Error('x'), { status: 502 }), new TypeError('fetch failed'), null, undefined, 'boom']) {
      expect(customDomainFailure(err)).toBe('unavailable')
    }
  })
  it('el mensaje neutro no tiene la marca StoreHub ni la demo ni WhatsApp', () => {
    expect(CUSTOM_DOMAIN_UNAVAILABLE_TEXT).not.toMatch(/StoreHub|demo|WhatsApp|tarjeta de prueba/i)
    expect(CUSTOM_DOMAIN_UNAVAILABLE_TEXT).toMatch(/tienda/)
  })
})
