import { describe, it, expect, vi, afterEach } from 'vitest'
import { stepTimer, warnIfSlowSteps } from '../lib/slow-log'

afterEach(() => vi.restoreAllMocks())

describe('aviso de venta lenta por pasos', () => {
  it('anota cuánto tardó cada paso y avisa solo si el total pasa del límite', () => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const t = stepTimer()
    now += 20; t.mark('validar')
    now += 900; t.mark('precio')
    now += 300; t.mark('lealtad')
    expect(t.steps).toEqual({ validar: 20, precio: 900, lealtad: 300 })
    const warn = vi.fn()
    warnIfSlowSteps({ warn }, 'ventas: venta lenta', { saleId: 's1' }, t)
    expect(warn).toHaveBeenCalledWith({ saleId: 's1', ms: 1220, steps: { validar: 20, precio: 900, lealtad: 300 } }, 'ventas: venta lenta')
  })
  it('una venta normal no deja nada en el log', () => {
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const t = stepTimer()
    now += 80; t.mark('guardar')
    const warn = vi.fn()
    warnIfSlowSteps({ warn }, 'ventas: venta lenta', {}, t)
    expect(warn).not.toHaveBeenCalled()
  })
})
