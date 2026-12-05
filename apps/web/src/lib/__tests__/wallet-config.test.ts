import { describe, it, expect } from 'vitest'
import { walletPendingMs, WALLET_PENDING_DEFAULT_MS } from '../wallet-config'

describe('tiempo de "Preparando tu tarjeta…" (WALLET_PENDING_MS)', () => {
  it('usa el valor configurado', () => { expect(walletPendingMs('4000')).toBe(4000) })
  it('sin valor, vacío o no numérico usa el predeterminado', () => {
    for (const v of [undefined, '', '  ', 'abc', 'NaN']) expect(walletPendingMs(v)).toBe(WALLET_PENDING_DEFAULT_MS)
  })
  it('limita a 1-30 s para que un error de configuración no deje el botón bloqueado o sin indicador', () => {
    expect(walletPendingMs('0')).toBe(1000); expect(walletPendingMs('-5')).toBe(1000)
    expect(walletPendingMs('600000')).toBe(30000); expect(walletPendingMs('2500.7')).toBe(2501)
  })
})
