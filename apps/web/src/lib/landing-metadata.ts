import type { Metadata } from 'next'

/** SEO of the platform root: title, description and Open Graph (es-MX). The share image is built by scripts/landing-og.mjs. */
export function landingMetadata(host: string): Metadata {
  const local = /^(localhost|127\.0\.0\.1)(:|$)/.test(host)
  const base = new URL(`${local ? 'http' : 'https'}://${host}`)
  const title = 'StoreHub | Tarjeta de lealtad en el celular de tus clientes'
  const description = 'Tarjeta de sellos en Apple Wallet y Google Wallet para tu cafetería o tienda. Tus clientes vuelven, tú les avisas desde el punto de venta. Pruébala en tu celular.'
  return {
    metadataBase: base,
    title,
    description,
    alternates: { canonical: '/' },
    icons: { icon: [{ url: '/landing/icon-32.png', sizes: '32x32', type: 'image/png' }], apple: '/landing/icon-180.png' },
    openGraph: {
      type: 'website', locale: 'es_MX', siteName: 'StoreHub', title, description,
      images: [{ url: '/landing/og.jpg', width: 1200, height: 630, alt: 'Tarjeta de lealtad de StoreHub en Apple Wallet' }],
    },
    twitter: { card: 'summary_large_image', title, description, images: ['/landing/og.jpg'] },
  }
}
