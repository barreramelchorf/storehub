#!/usr/bin/env tsx
/**
 * Storage Orphan Cleanup Script
 * 
 * Safely removes files from object storage that are not referenced in the database.
 * 
 * Usage:
 *   DRY_RUN=true tsx scripts/cleanup-storage-orphans.ts   # Preview only (default)
 *   DRY_RUN=false tsx scripts/cleanup-storage-orphans.ts  # Actually delete
 * 
 * Required env vars:
 *   DATABASE_URL - PostgreSQL connection string
 *   STORAGE_ENDPOINT - S3 host (e.g. garage.storehub-data-prod.svc.cluster.local)
 *   STORAGE_PORT - S3 port (default: 9000)
 *   STORAGE_ACCESS_KEY - S3 access key
 *   STORAGE_SECRET_KEY - S3 secret key
 *   STORAGE_BUCKET - Bucket name (default: storehub)
 */

import { Client } from 'minio'
import postgres from 'postgres'

const DRY_RUN = process.env.DRY_RUN !== 'false'

// Connect to DB
const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1) }
const sql = postgres(DATABASE_URL, { max: 5 })

// Connect to the S3-compatible object storage
const storageClient = new Client({
  endPoint: process.env.STORAGE_ENDPOINT ?? 'localhost',
  port: Number(process.env.STORAGE_PORT ?? 9000),
  useSSL: process.env.STORAGE_USE_SSL === 'true',
  accessKey: process.env.STORAGE_ACCESS_KEY ?? 'GK0123456789abcdef01234567',
  secretKey: process.env.STORAGE_SECRET_KEY ?? '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
})
const BUCKET = process.env.STORAGE_BUCKET ?? 'storehub'

async function listStorageObjects(prefix: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const objects: string[] = []
    const stream = storageClient.listObjectsV2(BUCKET, prefix, true)
    stream.on('data', (obj) => { if (obj.name) objects.push(obj.name) })
    stream.on('end', () => resolve(objects))
    stream.on('error', reject)
  })
}

async function cleanupDocuments() {
  console.log('\n📄 === DOCUMENTS ===')
  
  // Get all doc files in object storage
  const storedFiles = await listStorageObjects('tenants/')
  const docFiles = storedFiles.filter(f => f.includes('/docs/') && f.endsWith('.pdf'))
  console.log(`  Storage: ${docFiles.length} PDF files found`)

  // Get all documents from DB (slug + tenantId to construct expected path)
  const dbDocs = await sql`SELECT tenant_id, slug FROM documents`
  const expectedPaths = new Set(dbDocs.map((d: any) => `tenants/${d.tenant_id}/docs/${d.slug}.pdf`))
  console.log(`  DB: ${dbDocs.length} document records`)

  // Find orphans
  const orphans = docFiles.filter(f => !expectedPaths.has(f))
  console.log(`  Orphans: ${orphans.length}`)

  if (orphans.length === 0) {
    console.log('  ✅ No orphan documents')
    return { orphans: 0, deleted: 0 }
  }

  for (const orphan of orphans) {
    if (DRY_RUN) {
      console.log(`  [DRY RUN] Would delete: ${orphan}`)
    } else {
      await storageClient.removeObject(BUCKET, orphan)
      console.log(`  🗑️ Deleted: ${orphan}`)
    }
  }

  return { orphans: orphans.length, deleted: DRY_RUN ? 0 : orphans.length }
}

async function cleanupProductImages() {
  console.log('\n🖼️  === PRODUCT IMAGES ===')

  // Get all image files in object storage
  const storedFiles = await listStorageObjects('tenants/')
  const imageFiles = storedFiles.filter(f => f.includes('/products/') && f.endsWith('.webp'))
  console.log(`  Storage: ${imageFiles.length} image files found`)

  // Get all product images from DB
  const dbProducts = await sql`SELECT images FROM products WHERE images IS NOT NULL AND images != '[]'::jsonb`
  const expectedPaths = new Set<string>()
  for (const p of dbProducts) {
    const images = (p.images as string[]) ?? []
    for (const url of images) {
      const match = url.match(/\/storehub\/(.+)$/)
      if (match) expectedPaths.add(match[1])
    }
  }
  console.log(`  DB: ${expectedPaths.size} image URLs referenced`)

  // Find orphans
  const orphans = imageFiles.filter(f => !expectedPaths.has(f))
  console.log(`  Orphans: ${orphans.length}`)

  if (orphans.length === 0) {
    console.log('  ✅ No orphan images')
    return { orphans: 0, deleted: 0 }
  }

  for (const orphan of orphans) {
    if (DRY_RUN) {
      console.log(`  [DRY RUN] Would delete: ${orphan}`)
    } else {
      await storageClient.removeObject(BUCKET, orphan)
      console.log(`  🗑️ Deleted: ${orphan}`)
    }
  }

  return { orphans: orphans.length, deleted: DRY_RUN ? 0 : orphans.length }
}

async function main() {
  console.log(`🧹 Storage Orphan Cleanup — ${DRY_RUN ? '🔍 DRY RUN (preview only)' : '⚠️  LIVE MODE (will delete!)'}`)
  console.log(`  Bucket: ${BUCKET}`)
  console.log(`  Storage: ${process.env.STORAGE_ENDPOINT ?? 'localhost'}:${process.env.STORAGE_PORT ?? 9000}`)

  const docResult = await cleanupDocuments()
  const imgResult = await cleanupProductImages()

  console.log('\n📊 Summary:')
  console.log(`  Documents: ${docResult.orphans} orphans found, ${docResult.deleted} deleted`)
  console.log(`  Images: ${imgResult.orphans} orphans found, ${imgResult.deleted} deleted`)

  if (DRY_RUN && (docResult.orphans > 0 || imgResult.orphans > 0)) {
    console.log('\n⚠️  Run with DRY_RUN=false to actually delete orphans')
  }

  await sql.end()
  process.exit(0)
}

main().catch(e => { console.error('Fatal error:', e); process.exit(1) })
