import { and, eq, ne, sql } from 'drizzle-orm'
import { ownStorageKey } from '@storehub/schemas'
import { getPublicUrl } from '../plugins/storage.js'

/**
 * Product photos live in `tenants/<tenantId>/products/<uuid>.webp` (upload.ts) and are referenced as the relative
 * URL `/api/public/storage/<key>`. A product may only reference photos of its own store, and a store may only ever
 * remove objects under its own prefix (AI-1: an administrator used to delete another store's photo).
 */

const FOREIGN_IMAGE = 'Una de las imágenes no es de tu tienda. Sube la foto desde el producto.'

/**
 * Check the `images` a product is being saved with. A value is accepted when it is one of this store's product
 * photos, or when the product already has exactly that value (older products may hold other forms, e.g. an external
 * link; saving the product again must not fail because of them). Returns the list to store (own photos normalised
 * to the relative public URL) or a Spanish message.
 */
export function checkProductImages(tenantId: string, images: string[], current: string[] = []): { images: string[] } | { error: string } {
  const out: string[] = []
  for (const value of images) {
    if (current.includes(value)) { if (!out.includes(value)) out.push(value); continue }
    const key = ownStorageKey(tenantId, value, 'products')
    if (!key) return { error: FOREIGN_IMAGE }
    const url = getPublicUrl(key)
    if (!out.includes(url)) out.push(url)
  }
  return { images: out }
}

/**
 * Remove the stored files behind `urls`. Only keys of this store's products folder are touched, and a file that
 * another product of the same store still points at is kept. Never throws: the database change already happened.
 * `exceptProductId`: the product being changed (it may still hold the url when this runs).
 */
export async function removeProductImageFiles(
  tenantId: string, urls: string[], log: { warn: (o: object, m: string) => void }, exceptProductId?: string,
): Promise<void> {
  const keys = [...new Set(urls.map((u) => ownStorageKey(tenantId, u, 'products')).filter((k): k is string => !!k))]
  if (keys.length === 0) return
  try {
    // Lazy: checkProductImages stays loadable (and unit-testable) without a database.
    const { db, products } = await import('@storehub/db')
    const { storageClient, BUCKET } = await import('../plugins/storage.js')
    for (const key of keys) {
      const shared = await db.select({ id: products.id }).from(products)
        .where(and(eq(products.tenantId, tenantId), exceptProductId ? ne(products.id, exceptProductId) : undefined, sql`strpos(${products.images}::text, ${key}) > 0`))
        .limit(1)
      if (shared.length > 0) continue
      try { await storageClient.removeObject(BUCKET, key) } catch (e) { log.warn({ err: e, key }, 'Failed to remove product image from storage') }
    }
  } catch (e) {
    log.warn({ err: e }, 'Failed to remove product images from storage')
  }
}
