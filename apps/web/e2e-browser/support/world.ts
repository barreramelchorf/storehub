// The stores and users the global setup creates; handed to the specs with vitest's provide/inject.
export interface TestUser {
  email: string
  password: string
}

export interface TestStore {
  id: string
  slug: string
  /** Admin of the store (first one the platform creates). */
  admin: TestUser
  /** Second admin, same store: for the "another user logs in on the same browser" case. Full store only. */
  admin2?: TestUser
  /** Default role "cajero" (sales.create, sales.delete, sales.discount, loyalty.scan). Full store only. */
  cashier?: TestUser
  /** Custom role like the cashier but WITHOUT sales.discount. Full store only. */
  cashierNoDiscount?: TestUser
  /** Unique product name of the store, to recognize its data on screen. Only stores with POS have products. */
  productName?: string
  /** Contracted products. */
  products: Array<'pos' | 'loyalty'>
}

export interface World {
  /** POS + Loyalty (Xalli's shape). */
  full: TestStore
  /** Loyalty only: no POS. */
  loyaltyOnly: TestStore
  /** POS only: no Loyalty. */
  posOnly: TestStore
}

declare module 'vitest' {
  export interface ProvidedContext {
    world: World
  }
}
