import { NextRequest, NextResponse } from 'next/server'

// Never cache this route or its upstream fetch in Next.js. Next 14's data cache keeps a fetch() response
// (files up to 2 MB) per pod until the pod restarts, so replacing a PDF under the same slug kept serving
// the old file from the pods that had already served it, and every pod could disagree.
// Freshness is handled with ETag revalidation below instead.
export const dynamic = 'force-dynamic'

const CACHE_CONTROL = 'public, no-cache' // browsers may keep the file but must revalidate (304) every time

export async function GET(request: NextRequest, { params }: { params: { slug: string; path: string[] } }) {
  const fullPath = params.path.join('/')

  if (!fullPath.endsWith('.pdf')) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const docSlug = fullPath.replace('.pdf', '')
  const API_URL = process.env.API_URL ?? 'http://localhost:3001'

  // Proxy PDF from API (API handles object storage access). Forward the browser's validator so the API can
  // answer 304 and the file is not downloaded again when it did not change.
  const ifNoneMatch = request.headers.get('if-none-match')
  const res = await fetch(`${API_URL}/api/public/docs/${encodeURIComponent(docSlug)}/file`, {
    headers: { 'x-tenant-slug': params.slug, ...(ifNoneMatch && { 'if-none-match': ifNoneMatch }) },
    cache: 'no-store',
  })

  const etag = res.headers.get('etag')

  if (res.status === 304) {
    return new NextResponse(null, { status: 304, headers: { 'Cache-Control': CACHE_CONTROL, ...(etag && { ETag: etag }) } })
  }

  if (!res.ok) {
    return NextResponse.json({ error: 'Document not found' }, { status: 404 })
  }

  const length = res.headers.get('content-length')
  return new NextResponse(res.body, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${docSlug.replace(/[^\w.-]/g, '_')}.pdf"`,
      'Cache-Control': CACHE_CONTROL,
      ...(etag && { ETag: etag }),
      // Lets the browser show download progress (without it the response is chunked and the size is unknown).
      ...(length && { 'Content-Length': length }),
    },
  })
}
