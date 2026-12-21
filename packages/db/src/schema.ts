import { pgTable, uuid, text, boolean, integer, numeric, jsonb, timestamp, date, pgEnum, unique, index, uniqueIndex, primaryKey, bigint } from 'drizzle-orm/pg-core'
import { relations, sql } from 'drizzle-orm'

// Enums
export const giroEnum = pgEnum('giro_type', ['cafeteria', 'electronics', 'bakery', 'restaurant', 'other'])
export const saleStatusEnum = pgEnum('sale_status', ['approved', 'pending_approval', 'rejected', 'cancelled', 'pending_delete'])
export const paymentMethodEnum = pgEnum('payment_method', ['cash', 'card', 'transfer', 'other'])
export const cashSessionStatusEnum = pgEnum('cash_session_status', ['open', 'closed'])

// Tenants
export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  customDomain: text('custom_domain').unique(),
  name: text('name').notNull(),
  giro: giroEnum('giro').notNull().default('other'),
  config: jsonb('config').notNull().default({}),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

// Roles
export const roles = pgTable('roles', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  permissions: jsonb('permissions').notNull().default([]),
  isDefault: boolean('is_default').notNull().default(false),
}, (t) => [index('roles_tenant_idx').on(t.tenantId)])

// Users
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  username: text('username'),
  passwordHash: text('password_hash').notNull(),
  roleId: uuid('role_id').notNull().references(() => roles.id),
  active: boolean('active').notNull().default(true),
  mustChangePassword: boolean('must_change_password').notNull().default(true),
  // Added 1 to end every session of the user (password change/reset, deactivation, "cerrar todas"). Migration 0050.
  sessionVersion: integer('session_version').notNull().default(0),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  unique('users_tenant_email_unique').on(t.tenantId, t.email),
  // Username unique per store, case-insensitive (migration 0046). NULL usernames are not indexed.
  uniqueIndex('users_tenant_username_lower_unique').on(t.tenantId, sql`lower(${t.username})`).where(sql`${t.username} IS NOT NULL`),
  index('users_tenant_idx').on(t.tenantId),
])

// Categories
export const categories = pgTable('categories', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  imageUrl: text('image_url'),
  sortOrder: integer('sort_order').notNull().default(0),
  active: boolean('active').notNull().default(true),
}, (t) => [index('categories_tenant_idx').on(t.tenantId)])

// Products
export const products = pgTable('products', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  categoryId: uuid('category_id').notNull().references(() => categories.id),
  name: text('name').notNull(),
  description: text('description'),
  price: numeric('price', { precision: 10, scale: 2 }).notNull(),
  images: jsonb('images').notNull().default([]),
  stock: integer('stock').notNull().default(0),
  minStock: integer('min_stock').notNull().default(0),
  active: boolean('active').notNull().default(true),
  visible: boolean('visible').notNull().default(true),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  index('products_tenant_idx').on(t.tenantId),
  index('products_category_idx').on(t.categoryId),
])

// Cash Sessions (apertura/cierre de caja)
export const cashSessions = pgTable('cash_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  status: cashSessionStatusEnum('status').notNull().default('open'),
  openedBy: uuid('opened_by').notNull().references(() => users.id),
  openedAt: timestamp('opened_at').notNull().defaultNow(),
  openingFloat: numeric('opening_float', { precision: 10, scale: 2 }).notNull(),
  closedBy: uuid('closed_by').references(() => users.id),
  closedAt: timestamp('closed_at'),
  closingCount: numeric('closing_count', { precision: 10, scale: 2 }),
  expectedCash: numeric('expected_cash', { precision: 10, scale: 2 }),
  difference: numeric('difference', { precision: 10, scale: 2 }),
  cashSales: numeric('cash_sales', { precision: 10, scale: 2 }),
  cardSales: numeric('card_sales', { precision: 10, scale: 2 }),
  transferSales: numeric('transfer_sales', { precision: 10, scale: 2 }),
  otherSales: numeric('other_sales', { precision: 10, scale: 2 }),
  businessDate: text('business_date').notNull(), // YYYY-MM-DD in business tz
  lateClose: boolean('late_close').notNull().default(false),
}, (t) => [
  index('cash_sessions_tenant_status_idx').on(t.tenantId, t.status),
  index('cash_sessions_tenant_date_idx').on(t.tenantId, t.businessDate),
])

// Cash entering/leaving the drawer outside a sale (migration 0045). Amounts in integer cents. Never deleted: a voided
// movement keeps its row (voided_*) and stops counting.
export const cashMovements = pgTable('cash_movements', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  cashSessionId: uuid('cash_session_id').notNull().references(() => cashSessions.id),
  direction: text('direction').notNull(), // 'in' | 'out'
  category: text('category').notNull(),
  amountCents: integer('amount_cents').notNull(),
  reason: text('reason').notNull(),
  createdBy: uuid('created_by').notNull().references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  clientRequestId: uuid('client_request_id'),
  voidedAt: timestamp('voided_at'),
  voidedBy: uuid('voided_by').references(() => users.id),
  voidReason: text('void_reason'),
}, (t) => [
  uniqueIndex('cash_movements_client_request_unique').on(t.tenantId, t.clientRequestId).where(sql`${t.clientRequestId} IS NOT NULL`),
  index('cash_movements_session_idx').on(t.tenantId, t.cashSessionId),
  index('cash_movements_created_idx').on(t.tenantId, t.createdAt),
])

// Sales
export const sales = pgTable('sales', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  total: numeric('total', { precision: 10, scale: 2 }).notNull(),
  discount: numeric('discount', { precision: 10, scale: 2 }).notNull().default('0'),
  tip: numeric('tip', { precision: 10, scale: 2 }).notNull().default('0'),
  paymentMethod: paymentMethodEnum('payment_method').notNull(),
  cashSessionId: uuid('cash_session_id').references(() => cashSessions.id),
  notes: text('notes'),
  // Mercado Pago Point order id (SEC-005). Unique when present so an order can
  // only be registered once; NULL for non-Point sales.
  pointOrderId: text('point_order_id'),
  // One random UUID per checkout attempt from the POS (migration 0038): a retry or a double click returns the first
  // sale instead of creating another one. Unique per tenant when present.
  clientRequestId: uuid('client_request_id'),
  status: saleStatusEnum('status').notNull().default('approved'),
  saleDate: timestamp('sale_date').notNull().defaultNow(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  index('sales_tenant_date_idx').on(t.tenantId, t.saleDate),
  index('sales_status_idx').on(t.status),
  uniqueIndex('sales_point_order_id_unique').on(t.pointOrderId).where(sql`${t.pointOrderId} IS NOT NULL`),
  uniqueIndex('sales_client_request_id_unique').on(t.tenantId, t.clientRequestId).where(sql`${t.clientRequestId} IS NOT NULL`),
])

// Sale Items
export const saleItems = pgTable('sale_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  saleId: uuid('sale_id').notNull().references(() => sales.id, { onDelete: 'cascade' }),
  productId: uuid('product_id').notNull().references(() => products.id),
  quantity: integer('quantity').notNull(),
  unitPrice: numeric('unit_price', { precision: 10, scale: 2 }).notNull(),
  originalPrice: numeric('original_price', { precision: 10, scale: 2 }).notNull(),
  overrideReason: text('override_reason'),
  modifiers: jsonb('modifiers').notNull().default([]),
  subtotal: numeric('subtotal', { precision: 10, scale: 2 }).notNull(),
}, (t) => [index('sale_items_product_idx').on(t.productId)])

// Sale Approvals
export const saleApprovals = pgTable('sale_approvals', {
  id: uuid('id').primaryKey().defaultRandom(),
  saleId: uuid('sale_id').notNull().references(() => sales.id, { onDelete: 'cascade' }).unique(),
  reviewedBy: uuid('reviewed_by').references(() => users.id),
  status: saleStatusEnum('status').notNull(),
  note: text('note'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

// Documents
export const documents = pgTable('documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  filePath: text('file_path').notNull(),
  contentHash: text('content_hash'),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  unique('documents_tenant_slug_unique').on(t.tenantId, t.slug),
  index('documents_tenant_idx').on(t.tenantId),
])

// Audit Log
export const auditLog = pgTable('audit_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  eventType: text('event_type').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  payload: jsonb('payload').notNull().default({}),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  index('audit_log_tenant_idx').on(t.tenantId),
  index('audit_log_created_idx').on(t.createdAt),
  index('audit_log_tenant_event_created_idx').on(t.tenantId, t.eventType, t.createdAt.desc()),
])

// Audit rows the store's admins already saw in "Notificaciones" (migration 0053). One mark per row, shared by the store.
export const notificationSeen = pgTable('notification_seen', {
  auditId: uuid('audit_id').primaryKey().references(() => auditLog.id, { onDelete: 'cascade' }),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  seenBy: uuid('seen_by').references(() => users.id, { onDelete: 'set null' }),
  seenAt: timestamp('seen_at').notNull().defaultNow(),
}, (t) => [index('notification_seen_tenant_idx').on(t.tenantId)])

// Modifier Groups
export const modifierGroups = pgTable('modifier_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  required: boolean('required').notNull().default(false),
  multiple: boolean('multiple').notNull().default(true),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [index('modifier_groups_tenant_idx').on(t.tenantId)])

// Modifier Options
export const modifierOptions = pgTable('modifier_options', {
  id: uuid('id').primaryKey().defaultRandom(),
  groupId: uuid('group_id').notNull().references(() => modifierGroups.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  price: numeric('price', { precision: 10, scale: 2 }).notNull().default('0'),
  active: boolean('active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
}, (t) => [index('modifier_options_group_idx').on(t.groupId)])

// Product ↔ Modifier Group (many-to-many)
export const productModifierGroups = pgTable('product_modifier_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  groupId: uuid('group_id').notNull().references(() => modifierGroups.id, { onDelete: 'cascade' }),
}, (t) => [
  unique('product_modifier_groups_unique').on(t.productId, t.groupId),
  index('product_modifier_groups_product_idx').on(t.productId),
])

// Category ↔ Modifier Group (many-to-many, products inherit from category)
export const categoryModifierGroups = pgTable('category_modifier_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  categoryId: uuid('category_id').notNull().references(() => categories.id, { onDelete: 'cascade' }),
  groupId: uuid('group_id').notNull().references(() => modifierGroups.id, { onDelete: 'cascade' }),
}, (t) => [
  unique('category_modifier_groups_unique').on(t.categoryId, t.groupId),
  index('category_modifier_groups_category_idx').on(t.categoryId),
])

// Campaign type enum
export const campaignTypeEnum = pgEnum('campaign_type', ['nxm', 'percentage'])

// Campaigns (offer campaigns: NxM, percentage discount)
export const campaigns = pgTable('campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  type: campaignTypeEnum('type').notNull(),
  // config jsonb: for nxm { buy: 3, pay: 2 }, for percentage { percent: 20 }
  config: jsonb('config').notNull().default({}),
  // daysOfWeek: array of 0-6 (0=Sunday). Empty = all days.
  daysOfWeek: jsonb('days_of_week').notNull().default([]),
  active: boolean('active').notNull().default(true),
  priority: integer('priority').notNull().default(0),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [index('campaigns_tenant_idx').on(t.tenantId)])

// Campaign ↔ Product (many-to-many)
export const campaignProducts = pgTable('campaign_products', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
}, (t) => [
  unique('campaign_products_unique').on(t.campaignId, t.productId),
  index('campaign_products_campaign_idx').on(t.campaignId),
])

// Campaign ↔ Category (many-to-many)
export const campaignCategories = pgTable('campaign_categories', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  categoryId: uuid('category_id').notNull().references(() => categories.id, { onDelete: 'cascade' }),
}, (t) => [
  unique('campaign_categories_unique').on(t.campaignId, t.categoryId),
  index('campaign_categories_campaign_idx').on(t.campaignId),
])

// ─── Loyalty (Apple/Google Wallet passes) ───────────────────────────────────
// Módulo INDEPENDIENTE del POS. Un tenant puede tener solo lealtad, solo POS, o ambos.
// No depende de la tabla `sales`. Gateado por config.modules.loyalty (default false).

export const loyaltyPlatformEnum = pgEnum('loyalty_platform', ['apple', 'google', 'unknown'])
export const loyaltyCardStatusEnum = pgEnum('loyalty_card_status', ['active', 'blocked', 'voided'])
// earn/redeem/adjust: stamps. topup/spend/cashback/reversal/expire: money (gift, cashback). coupon_use, discount_use: coupon
// and discount cards (migration 0041, .kiro/specs/loyalty-card-types.md).
export const loyaltyTxTypeEnum = pgEnum('loyalty_tx_type', ['earn', 'redeem', 'adjust', 'topup', 'spend', 'cashback', 'coupon_use', 'discount_use', 'reversal', 'expire'])
export const loyaltyCampaignStatusEnum = pgEnum('loyalty_campaign_status', ['pending', 'sending', 'sent', 'failed', 'scheduled', 'cancelled'])

// Loyalty Programs (uno por tenant en v1)
export const loyaltyPrograms = pgTable('loyalty_programs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  active: boolean('active').notNull().default(true),
  pointsPerVisit: integer('points_per_visit').notNull().default(1),
  // Points granted once when a customer enrolls (0 = start empty). Configurable
  // because some businesses want the card to start with a visit, others at zero.
  welcomePoints: integer('welcome_points').notNull().default(1),
  // Max scans that COUNT per business day (anti-fraude). 1 = once/day (default),
  // 0 = unlimited (every scan earns). >1 = allow N counted visits/day.
  maxScansPerDay: integer('max_scans_per_day').notNull().default(1),
  rewardThreshold: integer('reward_threshold'),
  rewardDescription: text('reward_description'),
  // branding jsonb: { logoUrl, bgColor, fgColor, labelColor }
  branding: jsonb('branding').notNull().default({}),
  // notifications jsonb: { earn, prize, redeem, birthday, inactive } → { enabled, message[, days] }.
  // Missing keys use the defaults in @storehub/schemas (resolveNotifications).
  notifications: jsonb('notifications').notNull().default({}),
  // Card type (migration 0042): stamps (default, every program before this) | coupon | cashback | gift | discount. Cannot be
  // changed once the program has cards. typeConfig holds the rules of the type (validated by @storehub/schemas).
  cardType: text('card_type').notNull().default('stamps'),
  typeConfig: jsonb('type_config').notNull().default({}),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  index('loyalty_programs_tenant_idx').on(t.tenantId),
])

// Loyalty Cards (una por cliente inscrito)
export const loyaltyCards = pgTable('loyalty_cards', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  programId: uuid('program_id').notNull().references(() => loyaltyPrograms.id, { onDelete: 'cascade' }),
  customerName: text('customer_name').notNull(),
  customerEmail: text('customer_email'),
  customerPhone: text('customer_phone'),
  birthDate: date('birth_date'),
  // true = only month/day are known (cards imported from systems without the year): birth_date
  // holds a placeholder year, the birthday notice uses month/day only, and the recovery page
  // asks the customer for the full date.
  birthYearUnknown: boolean('birth_year_unknown').notNull().default(false),
  points: integer('points').notNull().default(0),
  // Money balance in cents (gift, cashback); CHECK >= 0 in the database. `points` is stamps only (migration 0042).
  balanceCents: integer('balance_cents').notNull().default(0),
  // Uses left of a coupon card, and the card's expiry (NULL = none).
  usesLeft: integer('uses_left'),
  expiresAt: timestamp('expires_at'),
  totalVisits: integer('total_visits').notNull().default(0),
  serialNumber: text('serial_number').notNull().unique(),
  // Short code encoded in the QR (8 chars, Crockford base32). Old passes encode `id`.
  memberCode: text('member_code').notNull().unique(),
  authToken: text('auth_token').notNull(),
  platform: loyaltyPlatformEnum('platform').notNull().default('unknown'),
  status: loyaltyCardStatusEnum('status').notNull().default('active'),
  lastScanAt: timestamp('last_scan_at'),
  // Advances on ANY pass-visible change (scan, redeem, adjust, campaign). Used
  // as the Apple web service `lastUpdated` tag so iOS reliably detects updates.
  passUpdatedAt: timestamp('pass_updated_at').notNull().defaultNow(),
  // Current offer message shown on the pass (set by campaigns, cleared on expiry).
  // Persisted so the device's pass pull includes it (not just the campaign run).
  currentOffer: text('current_offer'),
  // Last visit notice shown on the Apple pass ("Último aviso", changeMessage '%@'). Saved at scan
  // time so any later re-issue shows the same text (no repeated or spurious notification).
  lastNotice: text('last_notice'),
  // Google Wallet install state (migration 0037). The send rule only trusts what is certain (see
  // lib/loyalty/install-state.ts): the Google object is created when the customer opens our "Agregar a Google Wallet"
  // link, so a card whose link was never opened cannot be on Android. `googleHasUsers` (Google's own flag, from
  // save/delete callbacks and the reconcile job) is for display only: callbacks are best-effort and may lag.
  googleLinkOpenedAt: timestamp('google_link_opened_at'),
  // New cards: false / now() (no Google object can exist yet). Rows from before 0037 keep NULL = not checked.
  googleHasUsers: boolean('google_has_users').default(false),
  googleCheckedAt: timestamp('google_checked_at').defaultNow(),
  // Landing demo (migration 0040): NULL on real cards. A demo card expires at demo_expires_at; demo_token_hash is the
  // SHA-256 of the token that proves the card belongs to the visitor's browser. See .kiro/specs/landing.md.
  demoExpiresAt: timestamp('demo_expires_at'),
  demoTokenHash: text('demo_token_hash'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  index('loyalty_cards_tenant_idx').on(t.tenantId),
  index('loyalty_cards_serial_idx').on(t.serialNumber),
  index('loyalty_cards_tenant_phone_idx').on(t.tenantId, t.customerPhone),
  index('loyalty_cards_program_email_idx').on(t.programId, t.customerEmail),
])

// Loyalty Transactions (log de movimientos de puntos, auditoría)
export const loyaltyTransactions = pgTable('loyalty_transactions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  cardId: uuid('card_id').notNull().references(() => loyaltyCards.id, { onDelete: 'cascade' }),
  type: loyaltyTxTypeEnum('type').notNull(),
  points: integer('points').notNull(),
  balanceAfter: integer('balance_after').notNull(),
  performedBy: uuid('performed_by').references(() => users.id),
  note: text('note'),
  // Idempotency key sent by the panel (prize redemptions): one movement per key (migration 0036).
  requestId: uuid('request_id'),
  // Sale that produced this movement (stamp at checkout, reversal on cancel). Migration 0038.
  saleId: uuid('sale_id').references(() => sales.id, { onDelete: 'set null' }),
  // Money movements (migration 0042): signed cents, the card's balance after it, the purchase total the cashier typed,
  // the movement it belongs to (second row of one operation) and the movement it undoes (once per movement).
  amountCents: integer('amount_cents'),
  balanceAfterCents: integer('balance_after_cents'),
  purchaseCents: integer('purchase_cents'),
  parentTxId: uuid('parent_tx_id'),
  reversesTxId: uuid('reverses_tx_id'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  index('loyalty_transactions_card_idx').on(t.cardId),
  index('loyalty_transactions_sale_idx').on(t.saleId).where(sql`${t.saleId} IS NOT NULL`),
  index('loyalty_transactions_tenant_idx').on(t.tenantId),
  uniqueIndex('loyalty_transactions_request_id_unique').on(t.requestId).where(sql`${t.requestId} IS NOT NULL`),
  uniqueIndex('loyalty_transactions_reverses_unique').on(t.reversesTxId).where(sql`${t.reversesTxId} IS NOT NULL`),
])

// Loyalty cards in a POS sale (migration 0038, .kiro/specs/loyalty-pos.md). One row per card and sale.
// status: stamped | daily_limit (already had today's stamp) | late (scanned > 2 h before checkout, not confirmed) |
//   inactive (card or program not active) | pending (backdated sale waiting for approval) | rejected (that sale was
//   rejected) | reversed (sale cancelled, stamp taken back or prize given back) | redeemed (prize used in the sale,
//   no stamp) | reward_unavailable (a prize was applied but the card no longer had it: see the audit log).
export const saleLoyaltyCards = pgTable('sale_loyalty_cards', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  saleId: uuid('sale_id').notNull().references(() => sales.id, { onDelete: 'cascade' }),
  cardId: uuid('card_id').notNull().references(() => loyaltyCards.id, { onDelete: 'cascade' }),
  scannedAt: timestamp('scanned_at').notNull(),
  scannedVia: text('scanned_via').notNull(),
  status: text('status').notNull(),
  earnTxId: uuid('earn_tx_id').references(() => loyaltyTransactions.id, { onDelete: 'set null' }),
  // Prize redeemed in this sale (migration 0039): the product that went free, the amount it took off, the movement.
  rewardProductId: uuid('reward_product_id').references(() => products.id, { onDelete: 'set null' }),
  rewardAmount: numeric('reward_amount', { precision: 10, scale: 2 }),
  redeemTxId: uuid('redeem_tx_id').references(() => loyaltyTransactions.id, { onDelete: 'set null' }),
  attachedBy: uuid('attached_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  unique('sale_loyalty_cards_sale_card_unique').on(t.saleId, t.cardId),
  index('sale_loyalty_cards_card_idx').on(t.cardId),
  index('sale_loyalty_cards_tenant_created_idx').on(t.tenantId, t.createdAt),
])

// One-use prize proofs (migration 0051): the first sale that claims a scan receipt (card + signing time) wins it.
export const loyaltyPrizeProofs = pgTable('loyalty_prize_proofs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  cardId: uuid('card_id').notNull().references(() => loyaltyCards.id, { onDelete: 'cascade' }),
  scannedAtMs: bigint('scanned_at_ms', { mode: 'number' }).notNull(),
  claimedBy: text('claimed_by').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  uniqueIndex('loyalty_prize_proofs_card_scan_unique').on(t.cardId, t.scannedAtMs),
  index('loyalty_prize_proofs_tenant_idx').on(t.tenantId),
])

// Server-side Point orders (migration 0054): the cart priced and frozen by the server BEFORE the terminal is charged.
// With the `point_server_order` flag ON (feature_flags), `total` is the only amount sent to Mercado Pago and register-sale registers from
// this row. status: creating | sent | registered | canceled | expired | failed.
export const pointOrders = pgTable('point_orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  saleUserId: uuid('sale_user_id').notNull().references(() => users.id),
  clientRequestId: uuid('client_request_id'),
  mpOrderId: text('mp_order_id'),
  status: text('status').notNull().default('creating'),
  items: jsonb('items').notNull(),
  cards: jsonb('cards').notNull().default([]),
  itemsTotal: numeric('items_total', { precision: 10, scale: 2 }).notNull(),
  campaignDiscount: numeric('campaign_discount', { precision: 10, scale: 2 }).notNull().default('0'),
  rewardDiscount: numeric('reward_discount', { precision: 10, scale: 2 }).notNull().default('0'),
  manualDiscount: numeric('manual_discount', { precision: 10, scale: 2 }).notNull().default('0'),
  tip: numeric('tip', { precision: 10, scale: 2 }).notNull().default('0'),
  total: numeric('total', { precision: 10, scale: 2 }).notNull(),
  audit: jsonb('audit').notNull().default({}),
  paidAmount: numeric('paid_amount', { precision: 10, scale: 2 }),
  saleId: uuid('sale_id').references(() => sales.id, { onDelete: 'set null' }),
  registeredVia: text('registered_via'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
}, (t) => [
  uniqueIndex('point_orders_mp_order_unique').on(t.tenantId, t.mpOrderId).where(sql`${t.mpOrderId} IS NOT NULL`),
  uniqueIndex('point_orders_client_request_unique').on(t.tenantId, t.clientRequestId)
    .where(sql`${t.clientRequestId} IS NOT NULL AND ${t.status} IN ('creating', 'sent', 'registered')`),
  index('point_orders_open_idx').on(t.createdAt).where(sql`${t.status} IN ('creating', 'sent')`),
])

// Internal development flags per store (migration 0055). Set with scripts/feature-flag.mjs only; never part of tenants.config,
// the platform API or any screen. A missing row = OFF.
export const featureFlags = pgTable('feature_flags', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  flag: text('flag').notNull(),
  enabled: boolean('enabled').notNull().default(false),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
  updatedBy: text('updated_by'),
  note: text('note'),
}, (t) => [primaryKey({ columns: [t.tenantId, t.flag] })])

// Apple Pass Registrations (dispositivos para push, requerido por el web service de Apple)
export const applePassRegistrations = pgTable('apple_pass_registrations', {
  id: uuid('id').primaryKey().defaultRandom(),
  cardId: uuid('card_id').notNull().references(() => loyaltyCards.id, { onDelete: 'cascade' }),
  deviceLibraryId: text('device_library_id').notNull(),
  pushToken: text('push_token').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  unique('apple_pass_registrations_unique').on(t.cardId, t.deviceLibraryId),
  index('apple_pass_registrations_card_idx').on(t.cardId),
])

// Loyalty Campaigns (campañas de oferta -> actualizan el campo "Oferta" del pase)
export const loyaltyCampaigns = pgTable('loyalty_campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  programId: uuid('program_id').notNull().references(() => loyaltyPrograms.id, { onDelete: 'cascade' }),
  message: text('message').notNull(),
  expiresAt: timestamp('expires_at'),
  status: loyaltyCampaignStatusEnum('status').notNull().default('pending'),
  targetCount: integer('target_count').notNull().default(0),
  sentCount: integer('sent_count').notNull().default(0),
  // Resume point of a send in the worker (cards go in id order): a restart continues after this card instead of
  // notifying the same customers again (migration 0037).
  cursorCardId: uuid('cursor_card_id'),
  createdBy: uuid('created_by').notNull().references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  // Scheduled sends (migration 0047). scheduled_at: UTC instant to send (null = sent right away). claimed_at: when the
  // worker took it ('scheduled' -> 'pending'). A campaign leaves 'scheduled' only by being claimed or cancelled.
  scheduledAt: timestamp('scheduled_at'),
  claimedAt: timestamp('claimed_at'),
  cancelledAt: timestamp('cancelled_at'),
  cancelledBy: uuid('cancelled_by').references(() => users.id),
  cancelReason: text('cancel_reason'),
}, (t) => [
  index('loyalty_campaigns_tenant_status_idx').on(t.tenantId, t.status),
  index('loyalty_campaigns_due_idx').on(t.status, t.scheduledAt),
])

// Loyalty Recovery Tokens (single-use, 30-min links to recover an existing card
// when a returning user re-enrolls with an email that already has a card).
// Scheduled loyalty notices (birthday, last visit): at most one per card, kind and period (migration 0035).
export const loyaltyNoticeLog = pgTable('loyalty_notice_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  programId: uuid('program_id').notNull().references(() => loyaltyPrograms.id, { onDelete: 'cascade' }),
  cardId: uuid('card_id').notNull().references(() => loyaltyCards.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  period: text('period').notNull(),
  status: text('status').notNull(),
  message: text('message'),
  error: text('error'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  sentAt: timestamp('sent_at'),
}, (t) => [
  uniqueIndex('loyalty_notice_log_card_kind_period').on(t.cardId, t.kind, t.period),
  index('loyalty_notice_log_program_created').on(t.programId, t.createdAt),
])

// "Vencer el saldo de tarjetas ya entregadas" (part 5, migration 0044): each application and the cards it changed, with the
// expiry each had before, so a cancel restores exactly those cards.
export const loyaltyExpiryApplications = pgTable('loyalty_expiry_applications', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  programId: uuid('program_id').notNull().references(() => loyaltyPrograms.id, { onDelete: 'cascade' }),
  expiryDate: date('expiry_date').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  underResponsibility: boolean('under_responsibility').notNull().default(false),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  cancelledAt: timestamp('cancelled_at'),
  cancelledBy: uuid('cancelled_by').references(() => users.id, { onDelete: 'set null' }),
}, (t) => [
  uniqueIndex('loyalty_expiry_applications_live').on(t.programId, t.expiryDate).where(sql`${t.cancelledAt} IS NULL`),
  index('loyalty_expiry_applications_tenant_idx').on(t.tenantId),
])

export const loyaltyExpiryApplicationCards = pgTable('loyalty_expiry_application_cards', {
  applicationId: uuid('application_id').notNull().references(() => loyaltyExpiryApplications.id, { onDelete: 'cascade' }),
  cardId: uuid('card_id').notNull().references(() => loyaltyCards.id, { onDelete: 'cascade' }),
  previousExpiresAt: timestamp('previous_expires_at'),
  // The live application that had set previousExpiresAt (null: it came from no application).
  previousApplicationId: uuid('previous_application_id').references(() => loyaltyExpiryApplications.id, { onDelete: 'set null' }),
}, (t) => [
  primaryKey({ columns: [t.applicationId, t.cardId] }),
  index('loyalty_expiry_application_cards_card_idx').on(t.cardId),
])

export const loyaltyRecoveryTokens = pgTable('loyalty_recovery_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  cardId: uuid('card_id').notNull().references(() => loyaltyCards.id, { onDelete: 'cascade' }),
  token: text('token').notNull().unique(),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
  // 'email' = recovery email; 'counter' = generated by staff with "Entregar tarjeta" (QR shown in the
  // admin panel). Email throttling only counts 'email' links.
  channel: text('channel').notNull().default('email'),
  // Staff member who generated a 'counter' link (audit); null for email links.
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (t) => [
  index('loyalty_recovery_tokens_token_idx').on(t.token),
  index('loyalty_recovery_tokens_card_idx').on(t.cardId),
])

// Relations
export const usersRelations = relations(users, ({ one }) => ({
  role: one(roles, { fields: [users.roleId], references: [roles.id] }),
}))

export const rolesRelations = relations(roles, ({ many }) => ({
  users: many(users),
}))

export const salesRelations = relations(sales, ({ many, one }) => ({
  items: many(saleItems),
  user: one(users, { fields: [sales.userId], references: [users.id] }),
}))

export const saleItemsRelations = relations(saleItems, ({ one }) => ({
  sale: one(sales, { fields: [saleItems.saleId], references: [sales.id] }),
  product: one(products, { fields: [saleItems.productId], references: [products.id] }),
}))

export const modifierGroupsRelations = relations(modifierGroups, ({ many }) => ({
  options: many(modifierOptions),
  productLinks: many(productModifierGroups),
  categoryLinks: many(categoryModifierGroups),
}))

export const modifierOptionsRelations = relations(modifierOptions, ({ one }) => ({
  group: one(modifierGroups, { fields: [modifierOptions.groupId], references: [modifierGroups.id] }),
}))

export const productModifierGroupsRelations = relations(productModifierGroups, ({ one }) => ({
  product: one(products, { fields: [productModifierGroups.productId], references: [products.id] }),
  group: one(modifierGroups, { fields: [productModifierGroups.groupId], references: [modifierGroups.id] }),
}))

export const categoryModifierGroupsRelations = relations(categoryModifierGroups, ({ one }) => ({
  category: one(categories, { fields: [categoryModifierGroups.categoryId], references: [categories.id] }),
  group: one(modifierGroups, { fields: [categoryModifierGroups.groupId], references: [modifierGroups.id] }),
}))

export const campaignsRelations = relations(campaigns, ({ many }) => ({
  productLinks: many(campaignProducts),
  categoryLinks: many(campaignCategories),
}))

export const campaignProductsRelations = relations(campaignProducts, ({ one }) => ({
  campaign: one(campaigns, { fields: [campaignProducts.campaignId], references: [campaigns.id] }),
  product: one(products, { fields: [campaignProducts.productId], references: [products.id] }),
}))

export const campaignCategoriesRelations = relations(campaignCategories, ({ one }) => ({
  campaign: one(campaigns, { fields: [campaignCategories.campaignId], references: [campaigns.id] }),
  category: one(categories, { fields: [campaignCategories.categoryId], references: [categories.id] }),
}))

// Loyalty relations
export const loyaltyProgramsRelations = relations(loyaltyPrograms, ({ many }) => ({
  cards: many(loyaltyCards),
  campaigns: many(loyaltyCampaigns),
}))

export const loyaltyCardsRelations = relations(loyaltyCards, ({ one, many }) => ({
  program: one(loyaltyPrograms, { fields: [loyaltyCards.programId], references: [loyaltyPrograms.id] }),
  transactions: many(loyaltyTransactions),
  registrations: many(applePassRegistrations),
}))

export const loyaltyTransactionsRelations = relations(loyaltyTransactions, ({ one }) => ({
  card: one(loyaltyCards, { fields: [loyaltyTransactions.cardId], references: [loyaltyCards.id] }),
  performer: one(users, { fields: [loyaltyTransactions.performedBy], references: [users.id] }),
}))

export const applePassRegistrationsRelations = relations(applePassRegistrations, ({ one }) => ({
  card: one(loyaltyCards, { fields: [applePassRegistrations.cardId], references: [loyaltyCards.id] }),
}))

export const loyaltyCampaignsRelations = relations(loyaltyCampaigns, ({ one }) => ({
  program: one(loyaltyPrograms, { fields: [loyaltyCampaigns.programId], references: [loyaltyPrograms.id] }),
  creator: one(users, { fields: [loyaltyCampaigns.createdBy], references: [users.id] }),
}))
