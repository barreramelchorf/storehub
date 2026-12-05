import { describe, it, expect, vi, beforeEach } from 'vitest'

const buildApplePass = vi.fn()
const isAppleConfigured = vi.fn()
const findPrograms = vi.fn()
const findTenant = vi.fn()

vi.mock('../lib/loyalty/apple-pass', () => ({ buildApplePass: (...a: unknown[]) => buildApplePass(...a) }))
vi.mock('../lib/loyalty/config', () => ({ isAppleConfigured: () => isAppleConfigured() }))
vi.mock('@storehub/db', () => ({
  db: { query: { loyaltyPrograms: { findMany: (...a: unknown[]) => findPrograms(...a) }, tenants: { findFirst: (...a: unknown[]) => findTenant(...a) } } },
}))

import { warmUpWallet } from '../lib/loyalty/warmup'
import { warnIfSlow } from '../lib/loyalty/slow-log'

const log = () => ({ info: vi.fn(), warn: vi.fn() })
const program = (over: Record<string, unknown> = {}) => ({ name: 'Sellos', branding: {}, tenantId: 't1', rewardThreshold: 8, welcomePoints: 1, ...over })

beforeEach(() => {
  buildApplePass.mockReset().mockResolvedValue(Buffer.from('pkpass'))
  isAppleConfigured.mockReset().mockReturnValue(true)
  findPrograms.mockReset().mockResolvedValue([program()])
  findTenant.mockReset().mockResolvedValue({ name: 'Xalli', config: {} })
})

describe('precalentamiento de Wallet', () => {
  it('no hace nada si Apple no está configurado (staging sin certificados, desarrollo)', async () => {
    isAppleConfigured.mockReturnValue(false)
    const l = log(); await warmUpWallet(l)
    expect(buildApplePass).not.toHaveBeenCalled(); expect(findPrograms).not.toHaveBeenCalled(); expect(l.warn).not.toHaveBeenCalled()
  })

  it('arma un pase base y dos por programa (0 sellos y los de bienvenida), con datos sintéticos', async () => {
    const l = log(); await warmUpWallet(l)
    expect(buildApplePass).toHaveBeenCalledTimes(3)
    const calls = buildApplePass.mock.calls.map((c) => c[0] as { points: number; customerName: string; serialNumber: string; businessName: string })
    expect(calls.map((c) => c.points)).toEqual([0, 0, 1])
    expect(calls.every((c) => c.serialNumber === 'warmup' && c.customerName === 'Calentamiento')).toBe(true)
    expect(calls[1].businessName).toBe('Xalli') // marca del programa real
    expect(l.info).toHaveBeenCalledWith(expect.objectContaining({ passes: 3, programs: 1 }), 'wallet warm-up listo')
  })

  it('si los puntos de bienvenida son 0 no repite el mismo pase', async () => {
    findPrograms.mockResolvedValue([program({ welcomePoints: 0 })])
    await warmUpWallet(log()); expect(buildApplePass).toHaveBeenCalledTimes(2)
  })

  it('consulta cada tienda una sola vez aunque tenga varios programas', async () => {
    findPrograms.mockResolvedValue([program(), program({ name: 'Otro' })])
    await warmUpWallet(log()); expect(findTenant).toHaveBeenCalledTimes(1)
  })

  it('nunca lanza: un fallo se registra y el arranque continúa', async () => {
    buildApplePass.mockRejectedValue(new Error('certificado inválido'))
    const l = log(); await expect(warmUpWallet(l)).resolves.toBeUndefined()
    expect(l.warn).toHaveBeenCalledWith({ err: 'certificado inválido' }, expect.stringContaining('falló'))
  })

  it('un error de base de datos tampoco bloquea el arranque', async () => {
    findPrograms.mockRejectedValue(new Error('db caída'))
    const l = log(); await expect(warmUpWallet(l)).resolves.toBeUndefined(); expect(l.warn).toHaveBeenCalled()
  })
})

describe('aviso de operaciones lentas', () => {
  it('no avisa si la operación es rápida y devuelve su resultado', async () => {
    const l = log(); expect(await warnIfSlow(l, 'x', {}, async () => 42)).toBe(42); expect(l.warn).not.toHaveBeenCalled()
  })
  it('avisa con el tiempo y el motivo si pasa del límite, y no se traga el error', async () => {
    const l = log()
    await warnIfSlow(l, 'apple.pkpass', { cardId: 'c1' }, () => new Promise((r) => setTimeout(r, 30)), 5)
    expect(l.warn).toHaveBeenCalledWith(expect.objectContaining({ what: 'apple.pkpass', cardId: 'c1', ms: expect.any(Number) }), 'wallet: operación lenta')
    await expect(warnIfSlow(l, 'x', {}, async () => { throw new Error('boom') })).rejects.toThrow('boom')
  })
})
