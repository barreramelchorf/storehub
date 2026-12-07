import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { DEMO_CREATE_RATE, ipLimitKey } from '../lib/rate-limits.js'

describe('clave del límite por IP: IPv6 por prefijo /64', () => {
  it('IPv4 igual que antes', () => {
    expect(ipLimitKey('203.0.113.9')).toBe('203.0.113.9')
    expect(ipLimitKey('10.42.0.7')).toBe('10.42.0.7')
  })
  it('IPv4 dentro de IPv6 cuenta como esa IPv4', () => {
    expect(ipLimitKey('::ffff:203.0.113.9')).toBe('203.0.113.9')
  })
  it('direcciones distintas del mismo /64 comparten clave, de otro /64 no', () => {
    const a = ipLimitKey('2001:db8:abcd:12::1')
    expect(ipLimitKey('2001:db8:abcd:12:ffff:ffff:ffff:ffff')).toBe(a)
    expect(ipLimitKey('2001:0db8:abcd:0012:1:2:3:4')).toBe(a)
    expect(ipLimitKey('2001:DB8:ABCD:12::beef')).toBe(a)
    expect(ipLimitKey('2001:db8:abcd:13::1')).not.toBe(a)
    expect(ipLimitKey('2001:db8:abce:12::1')).not.toBe(a)
  })
  it('formas comprimidas y especiales', () => {
    expect(ipLimitKey('::1')).toBe('0:0:0:0::/64')
    expect(ipLimitKey('::')).toBe('0:0:0:0::/64')
    expect(ipLimitKey('2001:db8::')).toBe('2001:db8:0:0::/64')
    expect(ipLimitKey('2001:db8:0:0:1::1')).toBe('2001:db8:0:0::/64')
    expect(ipLimitKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
  })
  it('un valor vacío no truena', () => {
    expect(ipLimitKey('')).toBe('')
    expect(ipLimitKey(undefined as never)).toBe('')
  })
})

describe('el límite de la demo usa esa clave (mismo plugin de límites del resto del API)', () => {
  async function app() {
    const a = Fastify({ trustProxy: true })
    await a.register(rateLimit, { global: false })
    a.post('/demo', { config: { rateLimit: DEMO_CREATE_RATE } }, async () => ({ ok: true }))
    return a
  }
  const call = (a: Awaited<ReturnType<typeof app>>, ip: string) => a.inject({ method: 'POST', url: '/demo', headers: { 'x-forwarded-for': ip } })

  it('20 direcciones IPv6 distintas del mismo /64 agotan UN solo límite: la 21 recibe 429', async () => {
    const a = await app()
    for (let i = 0; i < 20; i++) expect((await call(a, `2001:db8:1:2::${i + 1}`)).statusCode).toBe(200)
    expect((await call(a, '2001:db8:1:2:aaaa:bbbb:cccc:dddd')).statusCode).toBe(429)
    expect((await call(a, '2001:db8:1:3::1')).statusCode).toBe(200)
    await a.close()
  })
  it('IPv4: cada dirección con su propio límite', async () => {
    const a = await app()
    for (let i = 0; i < 20; i++) expect((await call(a, '203.0.113.9')).statusCode).toBe(200)
    expect((await call(a, '203.0.113.9')).statusCode).toBe(429)
    expect((await call(a, '203.0.113.10')).statusCode).toBe(200)
    await a.close()
  })
})
