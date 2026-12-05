import { describe, it, expect } from 'vitest'
import { as, call, publicOf, world } from './helpers'

// An id from the URL that is not a UUID (a typo, a bot, an old link): 'not found' or 400, never a 500 with the
// database message (prod 2026-12-05: /loyalty?program=x logged "invalid input syntax for type uuid").

describe('ids que no son UUID', () => {
  it('página de registro con ?program=x: 404 "no disponible", no 500', async () => {
    const r = await publicOf(world().a).get('/api/public/loyalty/enroll?program=x')
    expect(r.status).toBe(404)
    expect(JSON.stringify(r.body)).not.toMatch(/uuid|syntax/i)
  })

  it('descarga de pase con un id inválido: 404 (o 503 si Wallet no está configurado), no 500', async () => {
    for (const path of ['/api/public/loyalty/card/x/apple.pkpass', '/api/public/loyalty/card/x/google']) {
      const r = await call('GET', path)
      expect([404, 503]).toContain(r.status)
    }
  })

  it('cualquier otra ruta con un id inválido: 400 "Dato inválido" sin el mensaje de la base', async () => {
    const r = await as(world().a).get('/api/admin/loyalty/cards/x')
    expect(r.status).toBe(400)
    expect(r.body).toEqual({ error: 'Dato inválido' })
  })
})
