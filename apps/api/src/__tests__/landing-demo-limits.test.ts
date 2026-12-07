import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { DEMO_ACTION_IP_LIMIT, DEMO_CREATE_IP_LIMIT, DEMO_STATUS_IP_LIMIT, ENROLL_IP_LIMIT } from '../lib/rate-limits.js'

// The demo limits per client IP, with the production defaults (the env knobs are only raised in docker-compose.yml).
describe('límites por IP de la demo', () => {
  it('valores de producción: 20 tarjetas por hora, más estricto que el alta real de 60', () => {
    expect(DEMO_CREATE_IP_LIMIT).toEqual({ max: 20, timeWindow: '1 hour' })
    expect(DEMO_CREATE_IP_LIMIT.max).toBeLessThan(ENROLL_IP_LIMIT.max)
    expect(DEMO_ACTION_IP_LIMIT.max).toBe(120)
    expect(DEMO_STATUS_IP_LIMIT.max).toBe(600)
  })

  it('la tarjeta número 21 de la misma IP recibe 429 y otra IP no se ve afectada', async () => {
    const app = Fastify({ trustProxy: true })
    await app.register(rateLimit, { global: false })
    app.post('/demo', { config: { rateLimit: DEMO_CREATE_IP_LIMIT } }, async () => ({ ok: true }))
    const call = (ip: string) => app.inject({ method: 'POST', url: '/demo', headers: { 'x-forwarded-for': ip } })
    for (let i = 0; i < 20; i++) expect((await call('203.0.113.9')).statusCode).toBe(200)
    expect((await call('203.0.113.9')).statusCode).toBe(429)
    expect((await call('203.0.113.10')).statusCode).toBe(200)
    await app.close()
  })
})
