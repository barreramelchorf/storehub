import { LandingDemo } from './LandingDemo'
import { CardTypesShowcase } from './CardTypesShowcase'
import { FeaturesShowcase, type Feature } from './FeaturesShowcase'
import { Phone } from './ShowcaseTabs'
import { renderNotification, resolveNotifications, defaultNearbyText } from '@storehub/schemas'
import { PassPreview } from '@/app/t/[slug]/admin/loyalty/PassPreview'
import { demoCardProps, type DemoConfig } from '@/lib/landing-demo'
import { PRIVACY_FOOTER, whatsappUrl } from '@/lib/landing-demo'

/**
 * Public landing of the platform root (.kiro/specs/landing.md). Server component: the text renders without JavaScript;
 * the demo (LandingDemo) and the two showcases (tabs) are interactive. Screenshots are real (scripts/landing-screenshots.mjs).
 */

import type { Shot } from './FeaturesShowcase'
const shot = (name: string, w: number, h: number, alt: string): Shot => ({ src: `/landing/${name}.webp`, w, h, alt })

const SHOTS = {
  scanner: shot('scanner', 440, 776, 'Escáner de Lealtad en un celular: la tarjeta del cliente tiene un premio y se elige sumar visita o canjear'),
  campaigns: shot('campaigns', 760, 452, 'Pantalla para enviar una oferta a las tarjetas instaladas, con el nombre de cada cliente'),
  notices: shot('notices', 760, 400, 'Avisos de cumpleaños y de última visita, listos para activar'),
  cards: shot('cards', 760, 616, 'Lista de tarjetas con una etiqueta que indica cuáles están instaladas en un celular'),
}

// "Lo que puedes hacer hoy" (Lealtad only). `cards`: the two wallet cards drawn live by PassPreview; the rest are real
// screens of the system with example data (scripts/landing-screenshots.mjs).
const FEATURES: Feature[] = [
  {
    key: 'wallet', title: 'Tu tarjeta', heading: 'Vive en el celular de tu cliente',
    text: 'Se agrega a Apple Wallet o Google Wallet con un toque. No instalan ninguna app y no se les pierde la tarjeta de cartón. Tú pones tus colores, tu logo y tu premio.',
    media: { kind: 'cards' },
  },
  {
    key: 'scanner', title: 'Escáner', heading: 'Sellas con tu celular',
    text: 'Abres el escáner en tu celular o tu computadora y apuntas al código de la tarjeta: se suma la visita. Si ya completó sus sellos, eliges si le das su premio o le sumas la visita.',
    media: { kind: 'phone', shot: SHOTS.scanner },
  },
  {
    key: 'campaigns', title: 'Ofertas', heading: 'Ofertas que llegan al celular',
    text: 'Escribe tu mensaje y llega como notificación en la tarjeta, al momento o programado para el día y la hora que elijas. Usa {nombre}, {progreso} o {premio} para que cada cliente lo vea con sus datos.',
    media: { kind: 'browser', shot: SHOTS.campaigns },
  },
  {
    key: 'notices', title: 'Avisos automáticos', heading: 'Felicita y recuerda, sin acordarte tú',
    text: 'Activa el aviso de cumpleaños y el recordatorio para quien lleva días sin venir. El sistema los manda solo, a la hora que elijas.',
    media: { kind: 'browser', shot: SHOTS.notices },
  },
  {
    key: 'nearby', title: 'Cerca de tu local', heading: 'Te recuerda que pases cuando está cerca',
    text: 'Cuando tu cliente pasa cerca de tu negocio, su celular le muestra tu tarjeta con un mensaje para que entre. Tú marcas tu local una vez y listo.',
    // `text` is replaced in LandingPage with the shared defaultNearbyText.
    media: { kind: 'nearby', text: '' },
  },
  {
    key: 'reach', title: 'Alcance', heading: 'Sabes a cuántos llegas',
    text: 'Las ofertas se envían solo a las tarjetas que están instaladas en un celular. Antes de enviar ves a cuántas personas van a llegar.',
    media: { kind: 'browser', shot: SHOTS.cards },
  },
]

const STEPS = [
  { n: '1', title: 'Tu cliente agrega su tarjeta', text: 'Escanea un código QR en tu mostrador y la guarda en su billetera.' },
  { n: '2', title: 'Tú le das su sello', text: 'Escaneas su tarjeta con tu celular o tu computadora. No hay nada que sellar a mano.' },
  { n: '3', title: 'Le llega el aviso', text: 'Su celular le avisa del sello, del premio y de tus ofertas.' },
]

/** Stamps shown on the sample cards of the page (a card in progress reads better than an empty one). */
const SAMPLE_POINTS = 3

export function LandingPage({ whatsapp, walletPendingMs, demoConfig }: { whatsapp?: string; walletPendingMs?: number; demoConfig?: DemoConfig | null }) {
  const sample = demoCardProps(demoConfig, SAMPLE_POINTS)
  const wa = whatsappUrl(whatsapp, 'Hola, vi StoreHub y quiero información para mi negocio.')
  const container = 'mx-auto w-full max-w-6xl px-5 md:px-8'

  // The notice the hero phone shows: the real default "visit" text of a program, for an example customer.
  const notice = renderNotification(resolveNotifications(null).earn.message, {
    customerName: 'Ana', businessName: sample.businessName, points: SAMPLE_POINTS, rewardThreshold: sample.rewardThreshold, rewardDescription: sample.rewardDescription,
  })
  // The lock-screen suggestion says what the system really says for the sample card (shared function, not copied).
  const nearbyText = defaultNearbyText({ cardType: 'stamps', points: SAMPLE_POINTS, rewardThreshold: sample.rewardThreshold, businessName: sample.businessName })
  const features = FEATURES.map((f) => (f.media.kind === 'nearby' ? { ...f, media: { kind: 'nearby' as const, text: nearbyText } } : f))
  const kicker = 'text-sm font-semibold uppercase tracking-[0.2em] text-[#a5a0ff]'
  const h2 = 'mt-3 max-w-2xl text-3xl font-extrabold tracking-tight text-white md:text-5xl'

  return (
    <main className="min-h-screen bg-[#0b1020] text-white/80">
      <header className="sticky top-0 z-40 border-b border-white/10 bg-[#0b1020]/70 backdrop-blur">
        <div className={`${container} flex h-14 items-center justify-between`}>
          <span className="text-lg font-extrabold text-white">StoreHub</span>
          <nav className="flex items-center gap-2 text-sm font-semibold">
            <a href="#demo" className="rounded-full px-3 py-2 text-white/80 hover:text-white">Probar la demo</a>
            {wa && <a href={wa} target="_blank" rel="noopener noreferrer" className="hidden rounded-full bg-white/10 px-4 py-2 text-white hover:bg-white/20 sm:inline-block">Contacto</a>}
          </nav>
        </div>
      </header>

      {/* Hero */}
      <section className="relative overflow-hidden">
        <div aria-hidden="true" className="pointer-events-none absolute -left-40 top-10 h-[520px] w-[520px] rounded-full bg-[#2B3A8F]/50 blur-3xl" />
        <div aria-hidden="true" className="pointer-events-none absolute -right-20 -top-20 h-[520px] w-[520px] rounded-full bg-[#635BFF]/35 blur-3xl" />
        <div className={`${container} relative grid items-center gap-12 pb-16 pt-20 md:grid-cols-2 md:py-24`}>
          <div>
            <p className={kicker}>Tarjeta de lealtad digital</p>
            <h1 className="mt-4 text-4xl font-extrabold leading-[1.05] tracking-tight text-white sm:text-5xl md:text-6xl">Que tus clientes vuelvan a tu negocio</h1>
            <p className="mt-6 max-w-xl text-lg leading-relaxed text-white/75">
              Una tarjeta en su celular, en Apple Wallet o Google Wallet. Sin app que instalar. Cada visita suma, y tú les avisas cuando toca regresar.
            </p>
            <div className="mt-9 flex flex-wrap items-center gap-3">
              <a href="#demo" className="rounded-full bg-white px-7 py-4 text-base font-bold text-[#0A2540] shadow-lg shadow-[#635BFF]/30 transition hover:bg-white/90">Pruébala en tu celular</a>
              {wa && <a href={wa} target="_blank" rel="noopener noreferrer" className="rounded-full px-5 py-4 text-base font-semibold text-white ring-1 ring-white/25 transition hover:bg-white/10">Hablar con nosotros</a>}
            </div>
            <ul className="mt-8 flex flex-wrap gap-x-5 gap-y-2 text-sm text-white/60">
              {['Apple Wallet y Google Wallet', 'Sin app para tus clientes', 'Avisos en su celular', 'Tu logo y tus colores'].map((x) => (
                <li key={x} className="flex items-center gap-2"><span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#a5a0ff]" />{x}</li>
              ))}
            </ul>
          </div>
          <div className="relative mx-auto">
            <Phone className="motion-safe:animate-[floaty_7s_ease-in-out_infinite]">
              <p className="mb-3 text-[13px] font-semibold text-white/80">Wallet</p>
              <PassPreview {...sample} bare platform="apple" />
            </Phone>
            {/* The notification the customer gets after a visit (the real default text). */}
            <div className="absolute -left-6 bottom-4 w-[250px] rounded-2xl bg-white/90 p-3 text-[#0A2540] shadow-2xl ring-1 ring-black/5 backdrop-blur motion-safe:animate-[fadeUp_.8s_ease-out_.4s_both] sm:-left-28" data-testid="hero-notice">
              <p className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-gray-500"><span>{sample.businessName}</span><span className="normal-case tracking-normal">ahora</span></p>
              <p className="mt-1 text-sm leading-snug">{notice}</p>
            </div>
          </div>
        </div>
      </section>

      {/* How it works */}
      <section className={`${container} py-16 md:py-20`} aria-labelledby="como">
        <p className={kicker}>Así funciona</p>
        <h2 id="como" className={h2}>Tres pasos, sin cartón ni sellos a mano</h2>
        <ol className="mt-12 grid gap-5 md:grid-cols-3">
          {STEPS.map((st) => (
            <li key={st.n} className="relative rounded-3xl bg-white/[0.04] p-7 ring-1 ring-white/10">
              <span className="bg-gradient-to-br from-white to-[#a5a0ff] bg-clip-text text-6xl font-extrabold text-transparent">{st.n}</span>
              <h3 className="mt-4 text-xl font-bold text-white">{st.title}</h3>
              <p className="mt-2 leading-relaxed text-white/70">{st.text}</p>
            </li>
          ))}
        </ol>
      </section>

      {/* Live demo (the demo card stays light: it is the product the visitor tries) */}
      <section id="demo" className="relative scroll-mt-16 overflow-hidden py-16 md:py-24" aria-labelledby="demo-titulo">
        <div aria-hidden="true" className="pointer-events-none absolute left-1/2 top-0 h-[420px] w-[820px] -translate-x-1/2 rounded-full bg-[#635BFF]/20 blur-3xl" />
        <div className={`${container} relative max-w-4xl`}>
          <p className={`${kicker} text-center`}>Demo en vivo</p>
          <h2 id="demo-titulo" className={`${h2} mx-auto text-center`}>Pruébala ahora en tu celular</h2>
          <p className="mx-auto mt-4 max-w-2xl text-center text-lg text-white/70">
            Crea una tarjeta de prueba, recibe un sello como notificación y canjea un premio. Es la misma experiencia que tendrían tus clientes.
          </p>
          <div className="mt-10 text-[var(--color-text)]"><LandingDemo walletPendingMs={walletPendingMs} /></div>
        </div>
      </section>

      {/* Features */}
      <section className="relative overflow-hidden py-16 md:py-24" aria-labelledby="funciones" data-testid="features">
        <div className={`${container} relative`}>
          <p className={kicker}>Lo que puedes hacer hoy</p>
          <h2 id="funciones" className={h2}>Todo lo que necesitas para que regresen</h2>
          <p className="mt-4 max-w-xl text-lg text-white/70">Estas pantallas son del sistema real, con datos de ejemplo.</p>
          <div className="mt-12"><FeaturesShowcase features={features} sample={sample} /></div>
        </div>
      </section>

      {/* Card types */}
      <section className="relative overflow-hidden py-16 md:py-24" aria-labelledby="tipos" data-testid="card-types">
        <div aria-hidden="true" className="pointer-events-none absolute -top-40 right-0 h-[480px] w-[480px] rounded-full bg-[#635BFF]/25 blur-3xl" />
        <div className={`${container} relative`}>
          <p className={kicker}>Tipos de tarjeta</p>
          <h2 id="tipos" className={h2}>Una tarjeta para cada promoción</h2>
          <p className="mt-4 max-w-xl text-lg text-white/70">Además de sellos: cupones, cashback, tarjetas de regalo y descuentos. Todas viven en el celular de tus clientes y les avisan solas.</p>
          <div className="mt-12"><CardTypesShowcase sample={sample} /></div>
        </div>
      </section>

      {/* Closing */}
      {wa && (
        <section className={`${container} pb-20 pt-6`} aria-labelledby="contacto">
          <div className="relative overflow-hidden rounded-[2rem] bg-gradient-to-br from-[#2B3A8F] via-[#4b45c9] to-[#635BFF] px-6 py-14 text-center shadow-2xl md:px-16 md:py-20">
            <div aria-hidden="true" className="pointer-events-none absolute -bottom-32 left-1/2 h-72 w-[680px] -translate-x-1/2 rounded-full bg-white/15 blur-3xl" />
            <h2 id="contacto" className="relative text-3xl font-extrabold tracking-tight text-white md:text-5xl">¿Lo quieres en tu negocio?</h2>
            <p className="relative mx-auto mt-4 max-w-xl text-lg text-white/85">Escríbenos y te ayudamos a empezar. Te dejamos tu programa listo, con tu logo y tus colores.</p>
            <div className="relative mt-9 flex flex-wrap items-center justify-center gap-3">
              <a href={wa} target="_blank" rel="noopener noreferrer" className="rounded-full bg-[#25D366] px-8 py-4 text-base font-bold text-[#06210f] shadow-lg transition hover:opacity-90">Escríbenos por WhatsApp</a>
              <a href="#demo" className="rounded-full px-6 py-4 text-base font-semibold text-white ring-1 ring-white/40 transition hover:bg-white/10">Probar la demo primero</a>
            </div>
          </div>
        </section>
      )}

      <footer className="border-t border-white/10 py-8 text-center text-sm text-white/50">
        <div className={container}>
          <p>{PRIVACY_FOOTER}</p>
          <p className="mt-1">© StoreHub</p>
        </div>
      </footer>
    </main>
  )
}
