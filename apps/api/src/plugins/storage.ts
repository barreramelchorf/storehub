import { Client } from 'minio'

export const storageClient = new Client({
  endPoint: process.env.STORAGE_ENDPOINT ?? 'localhost',
  port: Number(process.env.STORAGE_PORT ?? 9000),
  useSSL: process.env.STORAGE_USE_SSL === 'true',
  accessKey: process.env.STORAGE_ACCESS_KEY ?? 'GK0123456789abcdef01234567',
  secretKey: process.env.STORAGE_SECRET_KEY ?? '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
})

export const BUCKET = process.env.STORAGE_BUCKET ?? 'storehub'

/**
 * Create the bucket if it is missing. No bucket policy is set: files are never read from the
 * storage server directly, they are streamed through the API (/api/public/storage/*). Garage
 * (the server in the cluster and in docker-compose) does not implement PutBucketPolicy.
 */
export async function ensureBucket() {
  const exists = await storageClient.bucketExists(BUCKET)
  if (!exists) await storageClient.makeBucket(BUCKET)
}

export function getPublicUrl(path: string) {
  return `/api/public/storage/${path}`
}
