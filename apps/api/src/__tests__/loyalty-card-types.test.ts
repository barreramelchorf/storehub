import { describe, it, expect } from 'vitest'
import {
  parseMoneyToCents, parseSignedMoneyToCents, formatMoney, formatMoneyShort, percentOfCents, amountProblem, validateTypeConfig,
  giftConfigOf, allowsPublicEnrollment, cardTypeOf, isMoneyType, resolveNotifications, renderNotification, notificationVariablesFor,
  DEFAULT_NOTIFICATIONS, loyaltyProgramSchema, parsePercentToBp, formatPercentBp, cashbackOutcome, cashbackConfigOf, maxOperationOf, publicCardCopy,
} from '@storehub/schemas'
import { resolveProgramType } from '../lib/loyalty/program-type.js'

describe('dinero en centavos', () => {
  it('lee montos válidos', () => {
    const cases: Array<[unknown, number]> = [['150', 15000], ['150.5', 15050], ['150.50', 15050], ['$ 1,250.50', 125050], ['1,250', 125000], ['0.01', 1], ['0', 0], [12.5, 1250]]
    for (const [input, cents] of cases) expect(parseMoneyToCents(input), String(input)).toBe(cents)
  })
  it('rechaza lo ambiguo o inválido', () => {
    for (const bad of ['', 'abc', '12,50', '1.234', '1,25', '-5', '5-', '1e3', ' ', '12.345', '1234567890', null, undefined, NaN, -1, 1.005, Infinity, {}]) {
      expect(parseMoneyToCents(bad as unknown), String(bad)).toBeNull()
    }
  })
  it('montos con signo para ajustes', () => {
    expect(parseSignedMoneyToCents('-50')).toBe(-5000)
    expect(parseSignedMoneyToCents('+ 50.25')).toBe(5025)
    expect(parseSignedMoneyToCents('50')).toBe(5000)
    expect(parseSignedMoneyToCents(-12.5)).toBe(-1250)
    expect(parseSignedMoneyToCents('--5')).toBeNull()
    expect(parseSignedMoneyToCents('-')).toBeNull()
  })
  it('formato en pesos', () => {
    expect(formatMoney(0)).toBe('$0.00')
    expect(formatMoney(1)).toBe('$0.01')
    expect(formatMoney(125050)).toBe('$1,250.50')
    expect(formatMoney(100000000)).toBe('$1,000,000.00')
    expect(formatMoneyShort(125000)).toBe('$1,250')
    expect(formatMoneyShort(125050)).toBe('$1,250.50')
  })
  it('porcentaje siempre hacia abajo al centavo', () => {
    expect(percentOfCents(20000, 500)).toBe(1000) // 5 % de $200
    expect(percentOfCents(99, 500)).toBe(4) // 4.95 centavos -> 4
    expect(percentOfCents(1, 500)).toBe(0)
    expect(percentOfCents(10, 250)).toBe(0)
  })
  it('límite por operación y mensajes en español', () => {
    expect(amountProblem(5000, 500000)).toBeNull()
    expect(amountProblem(null, 500000)).toMatch(/monto válido/)
    expect(amountProblem(0, 500000)).toMatch(/mayor a cero/)
    expect(amountProblem(500001, 500000)).toBe('El monto máximo por operación es $5,000.00')
  })
})

describe('tipos de tarjeta', () => {
  it('un valor desconocido o vacío es sellos', () => {
    expect(cardTypeOf(undefined)).toBe('stamps')
    expect(cardTypeOf('otra')).toBe('stamps')
    expect(cardTypeOf('gift')).toBe('gift')
    expect(isMoneyType('gift') && isMoneyType('cashback') && !isMoneyType('stamps') && !isMoneyType('coupon')).toBe(true)
  })
  it('la tarjeta de regalo no se inscribe desde la página pública', () => {
    expect(allowsPublicEnrollment('stamps')).toBe(true)
    expect(allowsPublicEnrollment(null)).toBe(true)
    expect(allowsPublicEnrollment('gift')).toBe(false)
  })
  it('reglas: sellos sin reglas, regalo con topes por defecto, tipos no construidos rechazados', () => {
    expect(validateTypeConfig('stamps', { loQueSea: 1 })).toEqual({ ok: true, config: {} })
    expect(validateTypeConfig('gift', undefined)).toEqual({ ok: true, config: { maxOperationCents: 500000, allowTopUp: true } })
    expect(validateTypeConfig('gift', { maxOperationCents: 100000, allowTopUp: false })).toEqual({ ok: true, config: { maxOperationCents: 100000, allowTopUp: false } })
    expect(validateTypeConfig('gift', { maxOperationCents: 5 }).ok).toBe(false)
    expect(validateTypeConfig('gift', { maxOperationCents: 1.5 }).ok).toBe(false)
    for (const t of ['coupon', 'discount'] as const) expect(validateTypeConfig(t, {}).ok).toBe(false)
    expect(giftConfigOf({ maxOperationCents: 'x' })).toEqual({ maxOperationCents: 500000, allowTopUp: true })
  })
  it('el programa acepta el tipo y lo deja opcional (programas existentes siguen igual)', () => {
    expect(loyaltyProgramSchema.parse({ name: 'P' }).cardType).toBeUndefined()
    expect(loyaltyProgramSchema.parse({ name: 'P', cardType: 'gift' }).cardType).toBe('gift')
    expect(loyaltyProgramSchema.safeParse({ name: 'P', cardType: 'otro' }).success).toBe(false)
  })
})

describe('tipo de un programa al crear y editar', () => {
  const stampsBody = { welcomePoints: 1, rewardThreshold: 10, rewardDescription: 'Café' }
  it('crear sin tipo = sellos, conserva meta y puntos de bienvenida', () => {
    expect(resolveProgramType(null, stampsBody)).toEqual({ ok: true, cardType: 'stamps', typeConfig: {}, welcomePoints: 1, rewardThreshold: 10, rewardDescription: 'Café' })
  })
  it('crear regalo: sin sellos ni meta aunque el cuerpo los traiga', () => {
    const r = resolveProgramType(null, { ...stampsBody, cardType: 'gift', typeConfig: { maxOperationCents: 20000 } })
    expect(r).toEqual({ ok: true, cardType: 'gift', typeConfig: { maxOperationCents: 20000, allowTopUp: true }, welcomePoints: 0, rewardThreshold: null, rewardDescription: null })
  })
  it('crear un tipo que aún no existe: 400', () => {
    expect(resolveProgramType(null, { ...stampsBody, cardType: 'cashback' })).toMatchObject({ ok: false, status: 400 })
  })
  it('editar: el tipo no cambia (409) ni de sellos a regalo ni al revés', () => {
    expect(resolveProgramType({ cardType: 'stamps', typeConfig: {} }, { ...stampsBody, cardType: 'gift' })).toMatchObject({ ok: false, status: 409 })
    expect(resolveProgramType({ cardType: 'gift', typeConfig: {} }, { ...stampsBody, cardType: 'stamps' })).toMatchObject({ ok: false, status: 409 })
  })
  it('editar sin mandar el tipo (clientes viejos) lo conserva, y las reglas no enviadas también', () => {
    expect(resolveProgramType({ cardType: 'stamps', typeConfig: {} }, stampsBody)).toMatchObject({ ok: true, cardType: 'stamps' })
    expect(resolveProgramType({ cardType: null, typeConfig: null }, stampsBody)).toMatchObject({ ok: true, cardType: 'stamps' })
    const r = resolveProgramType({ cardType: 'gift', typeConfig: { maxOperationCents: 30000, allowTopUp: false } }, stampsBody)
    expect(r).toMatchObject({ ok: true, cardType: 'gift', typeConfig: { maxOperationCents: 30000, allowTopUp: false } })
  })
})

describe('avisos de tarjetas de saldo', () => {
  const ctx = { customerName: 'ana lópez', businessName: 'Café Demo', points: 0, cardType: 'gift', balanceCents: 25000 }
  it('textos propios de regalo; las tarjetas de sellos siguen con los suyos', () => {
    const gift = resolveNotifications({}, 'gift')
    expect(gift.earn.enabled).toBe(true)
    expect(gift.redeem.enabled).toBe(true)
    expect(gift.prize.enabled).toBe(false)
    expect(resolveNotifications({}, 'stamps')).toEqual(DEFAULT_NOTIFICATIONS)
    expect(resolveNotifications({})).toEqual(DEFAULT_NOTIFICATIONS)
  })
  it('{saldo} y {monto}', () => {
    expect(renderNotification(resolveNotifications({}, 'gift').redeem.message, { ...ctx, amountCents: 5000 })).toBe('Usaste $50.00. Te quedan $250.00.')
    expect(renderNotification(resolveNotifications({}, 'gift').earn.message, { ...ctx, amountCents: 10000, balanceCents: 35000 })).toBe('¡Cargamos $100.00 a tu tarjeta! Tu saldo es $350.00.')
    expect(renderNotification('{nombre}, tienes {saldo}', ctx)).toBe('Ana, tienes $250.00')
  })
  it('las variables de sellos no dejan texto suelto en tarjetas de saldo', () => {
    expect(renderNotification('{nombre} {faltan} {premio} {progreso}', ctx)).toBe('Ana $250.00')
    expect(renderNotification('Cargo {monto}', ctx)).toBe('Cargo')
  })
  it('sellos: el texto no cambia y {saldo} queda como se escribió', () => {
    const stamps = { customerName: 'Ana López', businessName: 'Café Demo', points: 3, rewardThreshold: 10, rewardDescription: 'Café gratis' }
    expect(renderNotification('{progreso} {saldo}', stamps)).toBe('3 de 10 sellos {saldo}')
  })
  it('el panel ofrece las variables del tipo', () => {
    expect(notificationVariablesFor('gift').map((v) => v.key)).toEqual(['{nombre}', '{negocio}', '{saldo}', '{monto}'])
    expect(notificationVariablesFor('stamps').map((v) => v.key)).toContain('{faltan}')
  })
})

describe('cashback', () => {
  it('porcentaje: se lee con hasta 2 decimales y se muestra corto', () => {
    expect(parsePercentToBp('5')).toBe(500)
    expect(parsePercentToBp('2.5')).toBe(250)
    expect(parsePercentToBp('12.75 %')).toBe(1275)
    expect(parsePercentToBp('100')).toBe(10000)
    for (const bad of ['', 'abc', '1.234', '-5', '5,5', '1000', null, undefined]) expect(parsePercentToBp(bad as unknown), String(bad)).toBeNull()
    expect(formatPercentBp(500)).toBe('5 %')
    expect(formatPercentBp(250)).toBe('2.5 %')
    expect(formatPercentBp(1275)).toBe('12.75 %')
    expect(formatPercentBp(1)).toBe('0.01 %')
  })
  it('reglas: el porcentaje es obligatorio (1 a 10000), el resto tiene valores por defecto', () => {
    expect(validateTypeConfig('cashback', { percentBp: 500 })).toEqual({ ok: true, config: { percentBp: 500, minPurchaseCents: 0, maxOperationCents: 200000 } })
    expect(validateTypeConfig('cashback', undefined).ok).toBe(false)
    for (const bad of [0, -1, 10001, 2.5]) expect(validateTypeConfig('cashback', { percentBp: bad }).ok, String(bad)).toBe(false)
    expect(validateTypeConfig('cashback', { percentBp: 500, maxOperationCents: 5 }).ok).toBe(false)
    expect(cashbackConfigOf({}).percentBp).toBe(500)
    expect(maxOperationOf('cashback', { percentBp: 500, maxOperationCents: 30000 })).toBe(30000)
    expect(maxOperationOf('gift', { maxOperationCents: 70000 })).toBe(70000)
  })
  it('compra: el cashback se gana sobre lo que NO se paga con saldo, hacia abajo, y respeta el mínimo', () => {
    const cfg = { percentBp: 500, minPurchaseCents: 5000 }
    expect(cashbackOutcome(cfg, 20000)).toEqual({ baseCents: 20000, earnedCents: 1000, toPayCents: 20000 })
    expect(cashbackOutcome(cfg, 10000, 1000)).toEqual({ baseCents: 9000, earnedCents: 450, toPayCents: 9000 })
    expect(cashbackOutcome(cfg, 4999).earnedCents).toBe(0) // bajo el mínimo
    expect(cashbackOutcome(cfg, 5000).earnedCents).toBe(250)
    expect(cashbackOutcome(cfg, 8000, 4000)).toMatchObject({ baseCents: 4000, earnedCents: 0 }) // la parte pagada en efectivo ya no llega al mínimo
    expect(cashbackOutcome(cfg, 1000, 1000)).toEqual({ baseCents: 0, earnedCents: 0, toPayCents: 0 })
    expect(cashbackOutcome({ percentBp: 500, minPurchaseCents: 0 }, 99).earnedCents).toBe(4)
    expect(cashbackOutcome({ percentBp: 500, minPurchaseCents: 0 }, 10).earnedCents).toBe(0)
  })
  it('avisos propios de cashback y textos de las páginas públicas', () => {
    const n = resolveNotifications({}, 'cashback')
    expect(renderNotification(n.earn.message, { customerName: 'ana', businessName: 'X', points: 0, cardType: 'cashback', balanceCents: 1000, amountCents: 1000 })).toBe('¡Ganaste $10.00 de cashback! Tu saldo es $10.00.')
    expect(n.redeem.message).toMatch(/Usaste \{monto\} de tu saldo/)
    expect(publicCardCopy('cashback').tagline).toBe('Gana cashback en cada compra.')
    expect(publicCardCopy('gift').recovered).toBe('Aquí está tu tarjeta de regalo.')
    expect(publicCardCopy(null).use).toBe('Muéstrala en el negocio para acumular puntos en cada visita.')
  })
  it('el programa de cashback se crea sin sellos ni meta, con sus reglas', () => {
    const r = resolveProgramType(null, { welcomePoints: 3, rewardThreshold: 10, rewardDescription: 'x', cardType: 'cashback', typeConfig: { percentBp: 300 } })
    expect(r).toEqual({ ok: true, cardType: 'cashback', typeConfig: { percentBp: 300, minPurchaseCents: 0, maxOperationCents: 200000 }, welcomePoints: 0, rewardThreshold: null, rewardDescription: null })
    expect(resolveProgramType(null, { welcomePoints: 1, cardType: 'cashback' })).toMatchObject({ ok: false, status: 400 }) // sin porcentaje
    expect(resolveProgramType({ cardType: 'cashback', typeConfig: { percentBp: 300 } }, { welcomePoints: 1, cardType: 'gift' })).toMatchObject({ ok: false, status: 409 })
  })
})
