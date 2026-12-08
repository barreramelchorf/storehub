import { describe, it, expect } from 'vitest'
import QRCode from 'qrcode'
import { MEMBER_CODE_LENGTH } from '@storehub/schemas'
import { SAMPLE_CODE, SAMPLE_QR } from '../sample-qr'

describe('QR de ejemplo de la vista previa', () => {
  it('es el QR real de SAMPLE_CODE (mismo resultado que la librería qrcode)', () => {
    const { modules } = QRCode.create(SAMPLE_CODE, { errorCorrectionLevel: 'M' })
    let d = ''
    for (let y = 0; y < modules.size; y++) for (let x = 0; x < modules.size; x++) if (modules.get(x, y)) d += `M${x} ${y}h1v1h-1z`
    expect(SAMPLE_QR.n).toBe(modules.size)
    expect(SAMPLE_QR.d).toBe(d)
  })
  it('nunca puede ser el código de una tarjeta real', () => {
    expect(SAMPLE_CODE.length).not.toBe(MEMBER_CODE_LENGTH)
  })
})
