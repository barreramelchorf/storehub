import { describe, it, expect } from 'vitest'
import {
  parseMoneyToCents, parseSignedMoneyToCents, formatMoney, formatMoneyShort, percentOfCents, amountProblem, validateTypeConfig,
  giftConfigOf, allowsPublicEnrollment, cardTypeOf, isMoneyType, resolveNotifications, renderNotification, notificationVariablesFor,
  DEFAULT_NOTIFICATIONS, loyaltyProgramSchema, couponConfigOf, couponExpiry, couponClosedReason, couponState, businessDayEnd, businessYmd, formatShortDate, notificationVariablesFor as varsFor, discountConfigOf, discountText, discountSavings, discountExpired, validityEnded, issuedByStaff, IMPLEMENTED_CARD_TYPES, addMonthsYmd, addDaysYmd, balanceExpiryAt, balanceExpiryMonthsOf, expiryApplyProblem, parsePercentToBp, formatPercentBp, cashbackOutcome, cashbackConfigOf, maxOperationOf, publicCardCopy,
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
  it('la tarjeta de regalo no se inscribe desde la página pública; el descuento según su regla', () => {
    expect(allowsPublicEnrollment('stamps')).toBe(true)
    expect(allowsPublicEnrollment(null)).toBe(true)
    expect(allowsPublicEnrollment('gift')).toBe(false)
    expect(allowsPublicEnrollment('discount', { percentBp: 1000 })).toBe(true)
    expect(allowsPublicEnrollment('discount', { percentBp: 1000, enrollment: 'staff' })).toBe(false)
    expect(issuedByStaff('gift')).toBe(true)
    expect(issuedByStaff('discount', { enrollment: 'staff' })).toBe(true)
    expect(issuedByStaff('discount', {})).toBe(false)
    expect(issuedByStaff('coupon')).toBe(false)
    expect([...IMPLEMENTED_CARD_TYPES].sort()).toEqual(['cashback', 'coupon', 'discount', 'gift', 'stamps'])
  })
  it('reglas: sellos sin reglas, regalo con topes por defecto, tipos no construidos rechazados', () => {
    expect(validateTypeConfig('stamps', { loQueSea: 1 })).toEqual({ ok: true, config: {} })
    expect(validateTypeConfig('gift', undefined)).toEqual({ ok: true, config: { maxOperationCents: 500000, allowTopUp: true, expiresMonths: null } })
    expect(validateTypeConfig('gift', { maxOperationCents: 100000, allowTopUp: false })).toEqual({ ok: true, config: { maxOperationCents: 100000, allowTopUp: false, expiresMonths: null } })
    expect(validateTypeConfig('gift', { maxOperationCents: 5 }).ok).toBe(false)
    expect(validateTypeConfig('gift', { maxOperationCents: 1.5 }).ok).toBe(false)
    expect(giftConfigOf({ maxOperationCents: 'x' })).toEqual({ maxOperationCents: 500000, allowTopUp: true, expiresMonths: null })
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
    expect(r).toEqual({ ok: true, cardType: 'gift', typeConfig: { maxOperationCents: 20000, allowTopUp: true, expiresMonths: null }, welcomePoints: 0, rewardThreshold: null, rewardDescription: null })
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
    expect(notificationVariablesFor('gift').map((v) => v.key)).toEqual(['{nombre}', '{negocio}', '{saldo}', '{monto}', '{vence}'])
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
    expect(validateTypeConfig('cashback', { percentBp: 500 })).toEqual({ ok: true, config: { percentBp: 500, minPurchaseCents: 0, maxOperationCents: 200000, expiresMonths: null } })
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
    expect(r).toEqual({ ok: true, cardType: 'cashback', typeConfig: { percentBp: 300, minPurchaseCents: 0, maxOperationCents: 200000, expiresMonths: null }, welcomePoints: 0, rewardThreshold: null, rewardDescription: null })
    expect(resolveProgramType(null, { welcomePoints: 1, cardType: 'cashback' })).toMatchObject({ ok: false, status: 400 }) // sin porcentaje
    expect(resolveProgramType({ cardType: 'cashback', typeConfig: { percentBp: 300 } }, { welcomePoints: 1, cardType: 'gift' })).toMatchObject({ ok: false, status: 409 })
  })
})

describe('cupón', () => {
  const MX = 'America/Mexico_City'
  it('reglas: la descripción es obligatoria; usos 1..10; vigencia de tres formas; tope opcional', () => {
    expect(validateTypeConfig('coupon', { description: '2x1 en cafés' })).toEqual({ ok: true, config: { description: '2x1 en cafés', uses: 1, validity: { mode: 'none' }, maxCards: null } })
    expect(validateTypeConfig('coupon', {}).ok).toBe(false)
    expect(validateTypeConfig('coupon', { description: '   ' }).ok).toBe(false)
    expect(validateTypeConfig('coupon', { description: 'x'.repeat(61) }).ok).toBe(false)
    for (const uses of [0, 11, 1.5]) expect(validateTypeConfig('coupon', { description: 'x', uses }).ok, String(uses)).toBe(false)
    expect(validateTypeConfig('coupon', { description: 'x', validity: { mode: 'days', days: 0 } }).ok).toBe(false)
    expect(validateTypeConfig('coupon', { description: 'x', validity: { mode: 'until', until: '31/12/2026' } }).ok).toBe(false)
    expect(validateTypeConfig('coupon', { description: 'x', validity: { mode: 'otra' } }).ok).toBe(false)
    expect(validateTypeConfig('coupon', { description: 'x', maxCards: 0 }).ok).toBe(false)
    expect(validateTypeConfig('coupon', { description: 'x', uses: 3, validity: { mode: 'days', days: 30 }, maxCards: 100 }).ok).toBe(true)
  })
  it('fin del día en la zona de la tienda (no en UTC)', () => {
    expect(businessDayEnd('2026-12-31', MX).toISOString()).toBe('2027-01-01T05:59:59.999Z') // UTC-6
    expect(businessDayEnd('2026-07-15', 'America/New_York').toISOString()).toBe('2026-07-16T03:59:59.999Z') // UTC-4 en verano
    expect(businessDayEnd('2026-03-08', 'America/New_York').toISOString()).toBe('2026-03-09T03:59:59.999Z') // día del cambio de horario
    expect(businessYmd(new Date('2027-01-01T05:30:00Z'), MX)).toBe('2026-12-31')
  })
  it('vencimiento: sin, días desde el registro (contando en hora de la tienda) o fecha fija', () => {
    const cfg = (validity: any) => couponConfigOf({ description: 'x', validity })
    expect(couponExpiry(cfg({ mode: 'none' }), new Date(), MX)).toBeNull()
    // Registered 23:30 on Dec 31 (store time) = 05:30 UTC Jan 1: the 30 days count from Dec 31.
    expect(couponExpiry(cfg({ mode: 'days', days: 30 }), new Date('2027-01-01T05:30:00Z'), MX)!.toISOString()).toBe('2027-01-31T05:59:59.999Z')
    expect(couponExpiry(cfg({ mode: 'days', days: 1 }), new Date('2026-12-07T18:00:00Z'), MX)!.toISOString()).toBe('2026-12-09T05:59:59.999Z')
    expect(couponExpiry(cfg({ mode: 'until', until: '2026-12-24' }), new Date('2026-12-01T00:00:00Z'), MX)!.toISOString()).toBe('2026-12-25T05:59:59.999Z')
  })
  it('la promoción se cierra al pasar la fecha fija o al llegar al tope', () => {
    const until = couponConfigOf({ description: 'x', validity: { mode: 'until', until: '2026-12-24' } })
    expect(couponClosedReason(until, 0, new Date('2026-12-25T05:59:00Z'), MX)).toBeNull() // 23:59 del 24, hora de la tienda
    expect(couponClosedReason(until, 0, new Date('2026-12-25T06:00:01Z'), MX)).toBe('Esta promoción ya terminó.')
    const cap = couponConfigOf({ description: 'x', maxCards: 2 })
    expect(couponClosedReason(cap, 1, new Date(), MX)).toBeNull()
    expect(couponClosedReason(cap, 2, new Date(), MX)).toBe('Ya se entregaron todos los cupones de esta promoción.')
    expect(couponClosedReason(couponConfigOf({ description: 'x' }), 1_000_000, new Date(), MX)).toBeNull()
  })
  it('estado: usado gana sobre vencido', () => {
    const now = new Date('2026-12-10T00:00:00Z')
    expect(couponState({ usesLeft: 1, expiresAt: null }, now)).toBe('available')
    expect(couponState({ usesLeft: 1, expiresAt: '2026-12-11T00:00:00Z' }, now)).toBe('available')
    expect(couponState({ usesLeft: 1, expiresAt: new Date('2026-12-09T00:00:00Z') }, now)).toBe('expired')
    expect(couponState({ usesLeft: 0, expiresAt: new Date('2026-12-09T00:00:00Z') }, now)).toBe('used')
    expect(couponState({ usesLeft: null, expiresAt: null }, now)).toBe('used')
  })
  it('avisos y variables del cupón; fecha corta en español', () => {
    const n = resolveNotifications({}, 'coupon')
    expect([n.earn.enabled, n.prize.enabled, n.redeem.enabled]).toEqual([false, false, true])
    const ctx = { customerName: 'ANA', businessName: 'X', points: 0, cardType: 'coupon', couponDescription: '2x1 en cafés', usesLeft: 2, expiresText: '31 dic 2026' }
    expect(renderNotification(n.redeem.message, ctx)).toBe('¡Gracias por usar tu cupón: 2x1 en cafés!')
    expect(renderNotification('{nombre}: {usos} hasta el {vence} {saldo}{faltan}', ctx)).toBe('Ana: 2 usos hasta el 31 dic 2026')
    expect(renderNotification('{usos} · {vence}', { ...ctx, usesLeft: 1, expiresText: null })).toBe('1 uso · sin fecha de vencimiento')
    expect(varsFor('coupon').map((v) => v.key)).toEqual(['{nombre}', '{negocio}', '{cupon}', '{usos}', '{vence}'])
    expect(formatShortDate('2027-01-01T05:59:59.999Z', MX)).toBe('31 dic 2026')
    expect(publicCardCopy('coupon').tagline).toBe('Regístrate y recibe tu cupón.')
  })
  it('el programa de cupón se crea sin sellos ni meta', () => {
    const r = resolveProgramType(null, { welcomePoints: 2, rewardThreshold: 5, cardType: 'coupon', typeConfig: { description: 'Postre gratis' } })
    expect(r).toMatchObject({ ok: true, cardType: 'coupon', welcomePoints: 0, rewardThreshold: null, typeConfig: { description: 'Postre gratis', uses: 1 } })
  })
})

describe('descuento', () => {
  const MX = 'America/Mexico_City'
  it('reglas: % obligatorio; condición opcional (60); vigencia como el cupón; quién la entrega', () => {
    expect(validateTypeConfig('discount', { percentBp: 1000 })).toEqual({ ok: true, config: { percentBp: 1000, conditions: '', validity: { mode: 'none' }, enrollment: 'public' } })
    for (const bad of [{}, { percentBp: 0 }, { percentBp: 10001 }, { percentBp: 1000, conditions: 'x'.repeat(61) }, { percentBp: 1000, enrollment: 'otro' }, { percentBp: 1000, validity: { mode: 'days', days: 0 } }]) {
      expect(validateTypeConfig('discount', bad).ok, JSON.stringify(bad)).toBe(false)
    }
    expect(validateTypeConfig('discount', { percentBp: 1500, conditions: ' en bebidas ', enrollment: 'staff', validity: { mode: 'until', until: '2027-06-30' } }))
      .toEqual({ ok: true, config: { percentBp: 1500, conditions: 'en bebidas', enrollment: 'staff', validity: { mode: 'until', until: '2027-06-30' } } })
  })
  it('texto, ahorro hacia abajo y vencimiento', () => {
    expect(discountText(discountConfigOf({ percentBp: 1000 }))).toBe('10 % de descuento')
    expect(discountText(discountConfigOf({ percentBp: 1250, conditions: 'en bebidas' }))).toBe('12.5 % de descuento en bebidas')
    expect(discountSavings(20000, 1000)).toBe(2000)
    expect(discountSavings(999, 1250)).toBe(124) // 124.875 -> 124: nunca más del porcentaje
    expect(discountExpired({ expiresAt: null })).toBe(false)
    expect(discountExpired({ expiresAt: '2020-01-01T00:00:00Z' })).toBe(true)
    expect(validityEnded({ mode: 'until', until: '2020-01-31' }, new Date(), MX)).toBe(true)
    expect(validityEnded({ mode: 'days', days: 1 }, new Date(), MX)).toBe(false)
  })
  it('avisos y variables propios; las de otros tipos no dejan texto suelto', () => {
    const n = resolveNotifications({}, 'discount')
    expect([n.earn.enabled, n.prize.enabled, n.redeem.enabled]).toEqual([false, false, false])
    const ctx = { customerName: 'luis', businessName: 'Xalli', points: 0, cardType: 'discount', discountText: '10 % de descuento en bebidas', expiresText: null }
    expect(renderNotification(n.inactive.message, ctx)).toBe('Luis, recuerda que tienes 10 % de descuento en bebidas en Xalli.')
    expect(renderNotification('{descuento} {vence}{saldo}{cupon}{faltan}', ctx)).toBe('10 % de descuento en bebidas sin fecha de vencimiento')
    expect(varsFor('discount').map((v) => v.key)).toEqual(['{nombre}', '{negocio}', '{descuento}', '{vence}'])
    expect(publicCardCopy('discount').use).toBe('Muéstrala en caja para recibir tu descuento.')
  })
  it('el programa de descuento se crea sin sellos ni meta', () => {
    expect(resolveProgramType(null, { welcomePoints: 1, rewardThreshold: 3, cardType: 'discount', typeConfig: { percentBp: 1000 } }))
      .toMatchObject({ ok: true, cardType: 'discount', welcomePoints: 0, rewardThreshold: null, typeConfig: { percentBp: 1000, enrollment: 'public' } })
    expect(resolveProgramType(null, { welcomePoints: 1, cardType: 'discount' })).toMatchObject({ ok: false, status: 400 })
  })
})

describe('vencimiento del saldo (regalo y cashback)', () => {
  const MX = 'America/Mexico_City'
  it('por defecto no vence; la regla es de 1 a 120 meses; solo aplica a regalo y cashback', () => {
    expect(balanceExpiryMonthsOf('gift', {})).toBeNull()
    expect(balanceExpiryMonthsOf('cashback', { percentBp: 500 })).toBeNull()
    expect(balanceExpiryMonthsOf('gift', { expiresMonths: 12 })).toBe(12)
    expect(balanceExpiryMonthsOf('stamps', { expiresMonths: 12 })).toBeNull()
    expect(validateTypeConfig('gift', { expiresMonths: 0 }).ok).toBe(false)
    expect(validateTypeConfig('gift', { expiresMonths: 121 }).ok).toBe(false)
    expect(validateTypeConfig('cashback', { percentBp: 500, expiresMonths: 6 })).toMatchObject({ ok: true, config: { expiresMonths: 6 } })
  })
  it('meses de calendario con el día ajustado al fin de mes; fin del día en la tienda', () => {
    expect(addMonthsYmd('2026-01-31', 1)).toBe('2026-02-28')
    expect(addMonthsYmd('2028-01-31', 1)).toBe('2028-02-29')
    expect(addMonthsYmd('2026-12-07', 12)).toBe('2027-12-07')
    expect(addMonthsYmd('2026-11-30', 3)).toBe('2027-02-28')
    expect(addDaysYmd('2026-12-31', 30)).toBe('2027-01-30')
    // Loaded 23:30 Dec 31 store time (05:30 UTC Jan 1): 12 months from Dec 31.
    expect(balanceExpiryAt(12, new Date('2027-01-01T05:30:00Z'), MX).toISOString()).toBe('2028-01-01T05:59:59.999Z')
  })
  it('aplicar a tarjetas ya emitidas: mínimo hoy + 30 días; bajo responsabilidad desde mañana; nunca hoy ni antes', () => {
    const now = new Date('2026-12-07T18:00:00Z') // 12:00 del 7 dic en la tienda
    expect(expiryApplyProblem('2027-01-06', now, MX, false)).toBeNull()
    expect(expiryApplyProblem('2027-01-05', now, MX, false)).toBe('Para avisar a tus clientes con al menos 30 días, elige a partir del 2027-01-06.')
    expect(expiryApplyProblem('2027-01-05', now, MX, true)).toBeNull()
    expect(expiryApplyProblem('2026-12-08', now, MX, true)).toBeNull()
    for (const d of ['2026-12-07', '2026-12-06', '2020-01-01']) expect(expiryApplyProblem(d, now, MX, true), d).toBe('La fecha debe ser a partir de mañana: el saldo nunca vence de inmediato.')
    for (const d of ['', 'mañana', '2026-13-01', '07/12/2027']) expect(expiryApplyProblem(d, now, MX, true), d).toBe('Elige una fecha válida.')
  })
  it('aviso previo: encendido por defecto solo en tarjetas de saldo; usa {saldo} y {vence}', () => {
    expect(resolveNotifications({}, 'gift').expiring).toMatchObject({ enabled: true, days: 7 })
    expect(resolveNotifications({}, 'cashback').expiring.enabled).toBe(true)
    expect(resolveNotifications({}, 'stamps').expiring.enabled).toBe(false)
    const n = resolveNotifications({}, 'gift')
    expect(renderNotification(n.expiring.message, { customerName: 'ana', businessName: 'Xalli', points: 0, cardType: 'gift', balanceCents: 12000, expiresText: '31 dic 2026' }))
      .toBe('Ana, tu saldo de $120.00 en Xalli vence el 31 dic 2026. ¡Úsalo antes!')
    expect(loyaltyProgramSchema.safeParse({ name: 'P', notifications: { expiring: { enabled: true, days: 0, message: 'x' } } }).success).toBe(false)
  })
})
