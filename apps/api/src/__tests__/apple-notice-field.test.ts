import { describe, it, expect } from 'vitest'
import { noticeBackField } from '../lib/loyalty/apple-pass.js'

describe('campo "Último aviso" del pase de Apple', () => {
  it('no se manda mientras la tarjeta no tenga aviso (una re-emisión no debe notificar)', () => {
    expect(noticeBackField(null)).toBeNull()
    expect(noticeBackField(undefined)).toBeNull()
    expect(noticeBackField('  ')).toBeNull()
  })
  it('con aviso: el valor es el texto y changeMessage es %@ (iOS solo muestra texto propio así)', () => {
    expect(noticeBackField('Llevas 5 de 10 sellos')).toEqual({ key: 'notice', label: 'Último aviso', value: 'Llevas 5 de 10 sellos', changeMessage: '%@' })
  })
})
