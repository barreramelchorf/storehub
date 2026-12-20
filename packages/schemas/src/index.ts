export * from './username'
export * from './loyalty-stamps'
export * from './stamp-icons'
export * from './loyalty-notifications'
export * from './loyalty-nearby'
export * from './loyalty-card-types'
export * from './money'
export * from './cash-movements'
export * from './safe-values'
import { loyaltyNotificationsSchema } from './loyalty-notifications'
import { CARD_TYPES } from './loyalty-card-types'
import { STAMP_ICON_IDS } from './stamp-icons'
import { normalizeMemberCode } from './loyalty-stamps'
import { normalizeHexColor, normalizeHref } from './safe-values'
import { z } from 'zod'

// Auth
export const passwordSchema = z.string()
  .min(8, 'Mínimo 8 caracteres')
  .regex(/[A-Z]/, 'Debe incluir al menos una mayúscula')
  .regex(/[a-z]/, 'Debe incluir al menos una minúscula')
  .regex(/[0-9]/, 'Debe incluir al menos un número')
  .regex(/[^A-Za-z0-9]/, 'Debe incluir al menos un símbolo')

export const passwordRequirements = [
  { key: 'min', label: 'Mínimo 8 caracteres', test: (p: string) => p.length >= 8 },
  { key: 'upper', label: 'Al menos una mayúscula', test: (p: string) => /[A-Z]/.test(p) },
  { key: 'lower', label: 'Al menos una minúscula', test: (p: string) => /[a-z]/.test(p) },
  { key: 'number', label: 'Al menos un número', test: (p: string) => /[0-9]/.test(p) },
  { key: 'symbol', label: 'Al menos un símbolo (!@#$...)', test: (p: string) => /[^A-Za-z0-9]/.test(p) },
]

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
})

// Tenant
/**
 * What Configuración (and the platform when it creates a store) may write into `tenants.config`.
 *  - Every key is optional: a save that does not send a section keeps what is stored.
 *  - Unknown keys are DROPPED (zod strips them), so `demo`, add-on flags or anything new never reach the database.
 *    The routes refuse `demo` and plan keys in `modules` explicitly, with a message, before parsing.
 *  - Colors become `#rrggbb`; links become https links (`facebook.com/x` -> `https://facebook.com/x`); anything else is refused.
 *  - `branding.logoUrl` and `payments` are NOT here: the logo has its own ownership check and payments go through
 *    `mergePaymentsConfig` (a save without the token keeps the stored one).
 *  - `modules` here only describes the store-controlled switches; the route merges them with `mergeStoreModules`.
 */
const text = (label: string, max: number) =>
  z.string({ invalid_type_error: `${label} no es válido.` }).trim().max(max, `${label} es demasiado largo (máximo ${max} caracteres).`)
const colorField = (label: string) =>
  z.string({ invalid_type_error: `${label} no es válido.` }).transform((v, ctx) => {
    if (v.trim() === '') return undefined
    const hex = normalizeHexColor(v)
    if (!hex) ctx.addIssue({ code: 'custom', message: `${label} no es válido. Elígelo con el selector de color.` })
    return hex ?? z.NEVER
  })
const linkField = (label: string) =>
  z.string({ invalid_type_error: `${label} no es válido.` }).transform((v, ctx) => {
    if (v.trim() === '') return ''
    const href = normalizeHref(v)
    if (!href) ctx.addIssue({ code: 'custom', message: `${label} no es válido. Escribe la dirección completa, por ejemplo facebook.com/mi-negocio.` })
    return href ?? z.NEVER
  })
const handleField = (label: string) => text(label, 100).refine((v) => !/[\u0000-\u001f\u007f<>"'`\\]/.test(v), `${label} no es válido.`)

export const tenantConfigSchema = z.object({
  branding: z.object({
    primaryColor: colorField('El color primario'),
    secondaryColor: colorField('El color secundario'),
  }).partial().optional(),
  contact: z.object({
    address: text('La dirección', 500),
    phone: text('El teléfono', 50),
    whatsapp: text('El WhatsApp', 50),
    email: text('El correo', 200).refine((v) => v === '' || z.string().email().safeParse(v).success, 'El correo de contacto no es válido.'),
    hours: text('El horario', 500),
  }).partial().optional(),
  social: z.object({
    instagram: handleField('El usuario de Instagram'),
    facebook: linkField('El enlace de Facebook'),
    tiktok: handleField('El usuario de TikTok'),
    website: linkField('El sitio web'),
  }).partial().optional(),
  meta: z.object({
    title: text('El título', 200),
    description: text('La descripción', 500),
  }).partial().optional(),
  weekStart: z.number({ invalid_type_error: 'El inicio de semana no es válido.' }).int().min(0, 'El inicio de semana no es válido.').max(1, 'El inicio de semana no es válido.').optional(),
  // Biggest discount a cashier (sales.discount without sales.override_price) may give, as a whole percent of the sale.
  // z.custom keeps this message for every bad value (text, null, 2.5, 101); the parse-level errorMap would replace a
  // type error's message with the generic one.
  cashierDiscountMaxPercent: z.custom<number>(
    (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100,
    'El descuento máximo del cajero debe ser un número entero de 0 a 100.',
  ).optional(),
})

// Category
export const categorySchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).nullable().optional(),
  imageUrl: z.string().url().nullable().optional(),
  sortOrder: z.number().int().min(0).default(0),
  active: z.boolean().default(true),
})

// Product
export const productSchema = z.object({
  categoryId: z.string().uuid(),
  name: z.string().min(1).max(200),
  description: z.string().max(1000).nullable().optional(),
  price: z.number().positive(),
  // Only the store's own photos (checked against the store in the API: ownStorageKey); the shape is limited here.
  images: z.array(z.string().trim().min(1).max(500)).max(10).default([]),
  stock: z.number().int().min(0).default(0),
  minStock: z.number().int().min(0).default(0),
  active: z.boolean().default(true),
  visible: z.boolean().default(true),
})

// Sale quantity limits, shared by POST /api/admin/sales and Point's register-sale (priceSaleItems enforces them
// too, so no sale path can skip them). A line above 999 or a sale above 5000 units is a typo or an attack, never a
// real sale; the old open-ended `positive()` let one request of 300 million units take the API down.
export const MAX_LINE_QUANTITY = 999
export const MAX_SALE_UNITS = 5000

// Mercado Pago order ids ("ORD..." in the real API, "mock-..." in the simulator) are letters, digits, "_" and "-".
// Anything else ("#", "?", "/", "..", spaces) would change which order Mercado Pago looks up (or leave the
// /v1/orders/ path), so it is rejected instead of normalized.
export const POINT_ORDER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const pointOrderIdSchema = z.string().regex(POINT_ORDER_ID_PATTERN)

// Sale
export const saleItemSchema = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().positive().max(MAX_LINE_QUANTITY),
  unitPrice: z.number().positive(),
  overrideReason: z.string().max(500).nullable().optional(),
  // quantity is optional for backward compatibility with carts saved before
  // repeatable extras existed; the server treats a missing quantity as 1.
  modifiers: z.array(z.object({ id: z.string(), name: z.string(), price: z.number(), quantity: z.number().optional() })).optional(),
})

export const saleSchema = z.object({
  items: z.array(saleItemSchema).min(1)
    .refine(items => items.reduce((sum, i) => sum + i.quantity, 0) <= MAX_SALE_UNITS, { message: `Una venta no puede pasar de ${MAX_SALE_UNITS} piezas` }),
  paymentMethod: z.enum(['cash', 'card', 'transfer', 'other']),
  // Manual discount: needs sales.discount; the server caps it so the total never goes below zero (resolveManualDiscount).
  discount: z.number().finite().min(0).default(0),
  tip: z.number().min(0).default(0),
  notes: z.string().max(500).nullable().optional(),
  saleDate: z.string().datetime().optional(), // para ventas backdated
  onBehalfOfUserId: z.string().uuid().optional(), // cajero en turno (requiere users.manage)
  // Una clave aleatoria por cobro: un reintento o doble clic devuelve la misma venta (no crea otra).
  clientRequestId: z.string().uuid().optional(),
  loyaltyCards: z.lazy(() => saleLoyaltyCardsSchema).optional(),
})

// Document
export const documentSchema = z.object({
  name: z.string().min(1).max(200),
  slug: z.string().regex(/^[a-z0-9-]+$/).min(1).max(100),
  active: z.boolean().default(true),
})

// Edit past sale (admin/manager only) — only these fields are editable
export const saleEditSchema = z.object({
  tip: z.number().min(0).optional(),
  paymentMethod: z.enum(['cash', 'card', 'transfer', 'other']).optional(),
  userId: z.string().uuid().optional(), // cambiar cajero
  saleDate: z.string().datetime().optional(),
}).refine(d => Object.keys(d).length > 0, { message: 'Nada que actualizar' })

// Campaign (offer campaigns: NxM, percentage)
export const campaignSchema = z.object({
  name: z.string().min(1).max(100),
  type: z.enum(['nxm', 'percentage']),
  // nxm: { buy, pay } | percentage: { percent }
  config: z.union([
    z.object({ buy: z.number().int().min(2), pay: z.number().int().min(1) }),
    z.object({ percent: z.number().min(1).max(100) }),
  ]),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).default([]),
  active: z.boolean().default(true),
  priority: z.number().int().min(0).default(0),
  productIds: z.array(z.string().uuid()).default([]),
  categoryIds: z.array(z.string().uuid()).default([]),
}).refine(
  (d) => d.type === 'nxm'
    ? 'buy' in d.config && 'pay' in d.config && d.config.buy > d.config.pay
    : 'percent' in d.config,
  { message: 'Config inválida para el tipo de campaña (nxm requiere buy > pay; percentage requiere percent)' }
)

// User
export const createUserSchema = z.object({
  email: z.string().email(),
  username: z.string().regex(/^[a-z0-9_-]*$/).optional(),
  password: passwordSchema,
  roleId: z.string().uuid(),
})

export const slugSchema = z.string().regex(/^[a-z0-9-]+$/).min(2).max(63)

// ─── Loyalty (Apple/Google Wallet) ──────────────────────────────────────────

// Mexican mobile numbers: the system is MX-only, so a valid phone is exactly 10
// digits. Accepts common pasted formats (spaces, dashes, parentheses, +52, 52, 521)
// and returns the bare 10 digits, or null when it isn't a valid number.
export function normalizeMxPhone(input: string | null | undefined): string | null {
  let d = String(input ?? '').replace(/\D/g, '')
  if (d.length === 13 && d.startsWith('521')) d = d.slice(3)
  else if (d.length === 12 && d.startsWith('52')) d = d.slice(2)
  return /^\d{10}$/.test(d) ? d : null
}

// Búsqueda de tarjetas por nombre o celular (.kiro/specs/loyalty-search.md). Las mismas reglas de "mínimo" las usa la API
// (antes de consultar) y la pantalla (antes de pedir): un solo lugar.
export const CARD_SEARCH_MAX_LENGTH = 60
export const CARD_SEARCH_MIN_NAME_LETTERS = 3
export const CARD_SEARCH_MIN_PHONE_DIGITS = 4
export const CARD_SEARCH_TOO_SHORT = 'Escribe al menos 3 letras del nombre o 4 dígitos del celular.'
export type ParsedCardSearch =
  | { kind: 'name'; words: string[] }
  | { kind: 'phone'; digits: string; whole: boolean }
  | { kind: 'error'; message: string }
const searchLetters = (s: string) => (s.match(/\p{L}/gu) ?? []).length

/** Con letras = nombre (alguna palabra de 3+ letras); sin letras = celular (4+ dígitos; 10 = completo, también +52/521). */
export function parseCardSearchText(raw: unknown): ParsedCardSearch {
  const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
  if (text.length > CARD_SEARCH_MAX_LENGTH) return { kind: 'error', message: 'El texto de búsqueda es demasiado largo.' }
  if (searchLetters(text) > 0) {
    const words = text.split(' ').filter(Boolean)
    if (!words.some((w) => searchLetters(w) >= CARD_SEARCH_MIN_NAME_LETTERS)) return { kind: 'error', message: CARD_SEARCH_TOO_SHORT }
    return { kind: 'name', words }
  }
  const digits = text.replace(/\D/g, '')
  if (digits.length < CARD_SEARCH_MIN_PHONE_DIGITS) return { kind: 'error', message: CARD_SEARCH_TOO_SHORT }
  if (digits.length >= 10) {
    const whole = normalizeMxPhone(digits)
    if (!whole) return { kind: 'error', message: 'Celular inválido: deben ser 10 dígitos.' }
    return { kind: 'phone', digits: whole, whole: true }
  }
  return { kind: 'phone', digits, whole: false }
}

// Public self-enrollment (cliente se auto-registra en la página pública)
// Correo y teléfono OBLIGATORIOS: el correo es el canal de recuperación y el teléfono
// permite acumular puntos sin tarjeta. El teléfono se guarda normalizado (10 dígitos).
export const loyaltyEnrollSchema = z.object({
  customerName: z.string().min(1, 'El nombre es requerido').max(120),
  customerEmail: z.string().email('Correo inválido'),
  customerPhone: z.string().min(1, 'El teléfono es requerido').transform((v, ctx) => {
    const n = normalizeMxPhone(v)
    if (!n) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Teléfono inválido: deben ser 10 dígitos' })
      return z.NEVER
    }
    return n
  }),
  birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida (YYYY-MM-DD)').optional().or(z.literal('')),
  programId: z.string().uuid().optional(),
})

// Quick recovery request: the customer gives EITHER the email OR the cell phone they
// registered with (no need to re-enter all enrollment data). The phone is normalized
// to 10 digits like in enrollment.
export const loyaltyRecoverRequestSchema = z.object({
  email: z.string().email('Correo inválido').optional(),
  phone: z.string().optional().transform((v, ctx) => {
    if (v === undefined || v.trim() === '') return undefined
    const n = normalizeMxPhone(v)
    if (!n) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'El celular debe tener 10 dígitos' })
      return z.NEVER
    }
    return n
  }),
  programId: z.string().uuid().optional(),
}).refine((d) => !!d.email || !!d.phone, { message: 'Escribe tu correo o tu celular' })

// Recovery link: data the card is missing, completed by the customer before getting the pass
// (cards imported from other systems have no phone, or a birthday without the year).
export const loyaltyRecoverCompleteSchema = z.object({
  customerPhone: z.string().optional().transform((v, ctx) => {
    if (v === undefined || v.trim() === '') return undefined
    const n = normalizeMxPhone(v)
    if (!n) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'El celular debe tener 10 dígitos' })
      return z.NEVER
    }
    return n
  }),
  birthDate: z.string().optional().refine((v) => v === undefined || v === '' || isPlausibleBirthDate(v), {
    message: 'Fecha de nacimiento inválida',
  }),
}).default({})

/** YYYY-MM-DD, a real calendar date, year 1900 or later and not in the future. */
export function isPlausibleBirthDate(v: string, today: Date = new Date()): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const date = new Date(Date.UTC(y, mo - 1, d))
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return false
  return y >= 1900 && date.getTime() <= today.getTime()
}

/** What a card must complete on the recovery page. */
export function missingCardData(card: { customerPhone: string | null; birthYearUnknown: boolean }) {
  return { phone: !card.customerPhone || card.customerPhone.trim() === '', birthDate: card.birthYearUnknown }
}

// Program config (admin)
export const loyaltyProgramSchema = z.object({
  name: z.string().min(1).max(100),
  active: z.boolean().default(true),
  pointsPerVisit: z.number().int().min(1).max(1000).default(1),
  welcomePoints: z.number().int().min(0).max(1000).default(1),
  maxScansPerDay: z.number().int().min(0).max(100).default(1),
  rewardThreshold: z.number().int().min(1).max(100000).nullable().optional(),
  rewardDescription: z.string().max(300).nullable().optional(),
  branding: z.object({
    // Absolute URL (legacy, set by API) or the relative path of a logo uploaded from the panel.
    logoUrl: z.string().max(500).refine((v) => /^\/api\/public\/storage\/[A-Za-z0-9._\/-]+$/.test(v) && !v.includes('..') || z.string().url().safeParse(v).success, 'El logo no es válido. Súbelo de nuevo.').optional(),
    bgColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    fgColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    labelColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    // Visual stamp counter (shown when the reward needs 1..10 points).
    stampBgColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    stampCircleColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    stampFilledColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    stampEmptyColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    stampIcon: z.enum(STAMP_ICON_IDS).optional(),
  }).default({}),
  // Which notifications the cards send and their text (see loyalty-notifications.ts).
  notifications: loyaltyNotificationsSchema.default({}),
  // Card type and its rules (see loyalty-card-types.ts). Omitted = stamps on create, "unchanged" on edit (the type of a
  // program with cards cannot change). typeConfig is validated per type by validateTypeConfig.
  cardType: z.enum(CARD_TYPES).optional(),
  typeConfig: z.record(z.unknown()).optional(),
  // The owner saw the legal warning about activating / shortening a balance expiry on a program with balances (part 5).
  confirmExpiryChange: z.boolean().optional(),
})

// Scan a card (cajero). The QR payload is the short member code (new passes) or the card
// UUID (passes issued before the member code existed); both are accepted.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const loyaltyScanSchema = z.object({
  cardId: z.string().trim().refine((v) => UUID_RE.test(v) || normalizeMemberCode(v) !== null, { message: 'Código de tarjeta inválido' }),
  // 'phone' = el cajero encontró la tarjeta por número celular (queda marcado en la transacción).
  via: z.enum(['qr', 'phone']).default('qr'),
  // A visit OR a redemption, never both in the same scan (decision 2026-12-05). With a prize available and a QR
  // that can redeem, 'auto' (default) records nothing and asks the cashier to choose; 'earn' is the cashier's
  // "Sumar visita" answer to that question.
  action: z.enum(['auto', 'earn']).default('auto'),
})

// Prize redemption: ONLY from the card's QR. `code` must be the member code the QR carries (the phone lookup never
// returns it), so knowing a customer's phone number is not enough to redeem their prize. Old passes whose QR holds the
// card UUID cannot redeem until the pass is updated. `requestId`: one random UUID per attempt (idempotency).
// Tarjetas de lealtad en una venta del POS: el comprobante firmado que dio el servidor al escanear y, si se escaneó
// hace más de 2 h, la confirmación del cajero para dar el sello (.kiro/specs/loyalty-pos.md).
export const saleLoyaltyCardsSchema = z.array(z.object({
  token: z.string().min(10).max(1000),
  confirmLate: z.boolean().optional(),
  // Parte 2: índice (en `items`) de la línea de la que una unidad va gratis como premio de esta tarjeta.
  rewardItemIndex: z.number().int().min(0).optional(),
})).max(50)

// Escaneo en el POS: por QR (código de la tarjeta) o, como alternativa, la tarjeta encontrada por celular.
export const posLoyaltyScanSchema = z.union([
  z.object({ code: z.string().trim().refine((v) => UUID_RE.test(v) || normalizeMemberCode(v) !== null, { message: 'Código de tarjeta inválido' }) }),
  z.object({ cardId: z.string().uuid(), via: z.literal('phone') }),
])

export const loyaltyRedeemSchema = z.object({
  code: z.string().trim().refine((v) => normalizeMemberCode(v) !== null, { message: 'Escanea el QR de la tarjeta para canjear el premio' }),
  requestId: z.string().uuid({ message: 'requestId inválido' }),
})

// Void a card. A card with a balance needs to say what happens to it (the API zeroes it with a ledger movement).
export const loyaltyVoidSchema = z.object({
  balance: z.object({
    reason: z.enum(['refunded', 'transferred', 'accepted_loss']),
    note: z.string().trim().max(200).optional(),
  }).optional(),
})

// Money operations (gift cards). Amounts arrive as text ("150.50") or number and are parsed to cents by the API.
const moneyInput = z.union([z.string().max(20), z.number()])
const requestIdField = z.string().uuid({ message: 'requestId inválido' })
// Spend balance: ONLY with the member code the QR carries (like redeeming a prize).
// op 'spend' (gift): `amount` is taken off the balance. op 'purchase' (cashback): `amount` is the purchase total, `useBalance`
// the part paid with the balance; the cashback is earned on the rest.
// op 'coupon': use one coupon (no amount). op 'discount': register a use of a discount card; `amount` (optional) is the
// purchase total, to record what the customer saved.
export const loyaltyOperateSchema = z.object({
  code: z.string().trim().refine((v) => normalizeMemberCode(v) !== null, { message: 'Escanea el QR de la tarjeta' }),
  requestId: requestIdField,
  op: z.enum(['spend', 'purchase', 'coupon', 'discount']),
  amount: moneyInput.optional(),
  useBalance: moneyInput.optional(),
})
// Sell a gift card (staff): creates the card with its first balance.
export const loyaltyGiftIssueSchema = z.object({
  programId: z.string().uuid(),
  requestId: requestIdField,
  amount: moneyInput,
  customerName: z.string().trim().max(100).optional(),
  customerEmail: z.string().trim().toLowerCase().email('Correo inválido').max(200).optional().or(z.literal('')),
  customerPhone: z.string().trim().max(20).optional().or(z.literal('')),
})
// Hand out a discount card from the panel (programs with enrollment 'staff', or any discount program).
export const loyaltyDiscountIssueSchema = z.object({
  programId: z.string().uuid(),
  requestId: requestIdField,
  customerName: z.string().trim().min(1, 'Escribe el nombre').max(100),
  customerEmail: z.string().trim().toLowerCase().email('Correo inválido').max(200).optional().or(z.literal('')),
  customerPhone: z.string().trim().max(20).optional().or(z.literal('')),
})
export const loyaltyTopUpSchema = z.object({ requestId: requestIdField, amount: moneyInput })
export const loyaltyReverseSchema = z.object({ note: z.string().trim().min(1, 'Escribe el motivo').max(300) })
// Manual correction of a balance: signed amount ("-50" takes money off).
export const loyaltyBalanceAdjustSchema = z.object({ amount: moneyInput, note: z.string().trim().min(1, 'La nota es requerida para ajustes manuales').max(300) })

// Manual points adjustment (admin) — note required for auditability
export const loyaltyAdjustSchema = z.object({
  points: z.number().int().refine((n) => n !== 0, { message: 'El ajuste no puede ser 0' }),
  note: z.string().min(1, 'La nota es requerida para ajustes manuales').max(300),
})

// Offer campaign (admin): schemas and scheduling rules live in loyalty-campaigns.ts
export * from './loyalty-campaigns'
export * from './store-logo'
export * from './logo-backdrop'
export * from './store-products'
