import { LandingDemo } from './LandingDemo'
import { PassPreview } from '@/app/t/[slug]/admin/loyalty/PassPreview'
import { demoCardProps, type DemoConfig } from '@/lib/landing-demo'
import { PRIVACY_FOOTER, whatsappUrl } from '@/lib/landing-demo'

/**
 * Public landing of the platform root (.kiro/specs/landing.md). Server component: all the text and images render
 * without JavaScript; only the demo (LandingDemo) is interactive. Screenshots are real (scripts/landing-screenshots.mjs).
 */

interface Shot { src: string; w: number; h: number; alt: string }
const shot = (name: string, w: number, h: number, alt: string): Shot => ({ src: `/landing/${name}.webp`, w, h, alt })

const SHOTS = {
  scanner: shot('scanner', 440, 776, 'Escáner de Lealtad en un celular: la tarjeta del cliente tiene un premio y se elige sumar visita o canjear'),
  campaigns: shot('campaigns', 760, 452, 'Pantalla para enviar una oferta a las tarjetas instaladas, con el nombre de cada cliente'),
  notices: shot('notices', 760, 400, 'Avisos de cumpleaños y de última visita, listos para activar'),
  cards: shot('cards', 760, 616, 'Lista de tarjetas con una etiqueta que indica cuáles están instaladas en un celular'),
}

// `cards`: the feature shows the wallet cards drawn live by PassPreview (the panel's preview component), not a screenshot.
const FEATURES: Array<{ title: string; text: string; shots: Shot[]; wide?: boolean; cards?: boolean }> = [
  {
    title: 'La tarjeta vive en el celular de tu cliente',
    text: 'Se agrega a Apple Wallet o Google Wallet con un toque. No instalan ninguna app y no se les pierde la tarjeta de cartón. Tú pones tus colores, tu logo y tu premio.',
    shots: [],
    cards: true,
  },
  {
    title: 'Sellas con tu celular',
    text: 'Abres el escáner en tu celular o tu computadora y apuntas al código de la tarjeta: se suma la visita. Si ya completó sus sellos, eliges si le das su premio o le sumas la visita.',
    shots: [SHOTS.scanner],
  },
  {
    title: 'Manda ofertas que llegan al celular',
    text: 'Escribe tu mensaje y llega como notificación en la tarjeta. Usa {nombre}, {progreso} o {premio} para que cada cliente lo vea con sus datos.',
    shots: [SHOTS.campaigns],
    wide: true,
  },
  {
    title: 'Felicita y recuerda, sin acordarte tú',
    text: 'Activa el aviso de cumpleaños y el recordatorio para quien lleva días sin venir. El sistema los manda solo, a la hora que elijas.',
    shots: [SHOTS.notices],
    wide: true,
  },
  {
    title: 'Sabes a cuántos llegas',
    text: 'Las ofertas se envían solo a las tarjetas que están instaladas en un celular. Antes de enviar ves a cuántas personas van a llegar, y en la lista ves cuáles tarjetas están instaladas.',
    shots: [SHOTS.cards],
    wide: true,
  },
]

/**
 * The card types (Lealtad only), each drawn with PassPreview (the panel's preview: same component and rules as the real
 * pass) and its use cases. Example values only.
 */
const TYPES: Array<{ key: string; title: string; text: string; ideal: string; card: Record<string, unknown> }> = [
  {
    key: 'stamps', title: 'Tarjeta de sellos',
    text: 'Cada visita suma un sello. Al completar la tarjeta, tu cliente gana su premio y vuelve a empezar.',
    ideal: 'Cafeterías, panaderías y estéticas: "Junta 10 sellos y el siguiente es gratis".',
    card: { programName: 'Tarjeta de sellos', samplePoints: 3 },
  },
  {
    key: 'coupon', title: 'Cupón',
    text: 'Una promoción de uno o varios usos, con fecha de vencimiento y un tope de cupones si lo quieres.',
    ideal: 'Atraer clientes nuevos o mover un día flojo: "2x1 en cafés esta semana".',
    card: { programName: 'Cupón', cardType: 'coupon', couponDescription: '2x1 en cafés', couponUses: 1 },
  },
  {
    key: 'cashback', title: 'Cashback',
    text: 'Un porcentaje de cada compra regresa como saldo para su siguiente visita. Capturas el monto al escanear su tarjeta.',
    ideal: 'Clientes frecuentes que compran seguido: "5 % de regreso en cada compra".',
    card: { programName: 'Cashback', cardType: 'cashback', sampleBalanceCents: 4500, cashbackPercentBp: 500 },
  },
  {
    key: 'gift', title: 'Tarjeta de regalo',
    text: 'Saldo que tus clientes compran para regalar. Se usa en tu negocio, en una o varias visitas, hasta agotarlo.',
    ideal: 'Cumpleaños, Navidad, Día de las Madres y regalos de empresa.',
    card: { programName: 'Tarjeta de regalo', cardType: 'gift', sampleBalanceCents: 50000 },
  },
  {
    key: 'discount', title: 'Tarjeta de descuento',
    text: 'Un descuento permanente para quien la lleva. Puede ser para cualquiera que se registre o solo para quien tú se la entregues.',
    ideal: 'Empleados, socios, vecinos o clientes VIP: "10 % en todas tus bebidas".',
    card: { programName: 'Descuento', cardType: 'discount', discountPercentBp: 1000, discountConditions: 'En bebidas' },
  },
]

const STEPS = [
  { n: '1', title: 'Tu cliente agrega su tarjeta', text: 'Escanea un código QR en tu mostrador y la guarda en su billetera.' },
  { n: '2', title: 'Tú le das su sello', text: 'Escaneas su tarjeta con tu celular o tu computadora. No hay nada que sellar a mano.' },
  { n: '3', title: 'Le llega el aviso', text: 'Su celular le avisa del sello, del premio y de tus ofertas.' },
]

function Img({ s, priority = false, className = '' }: { s: Shot; priority?: boolean; className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={s.src} width={s.w} height={s.h} alt={s.alt} className={className}
      {...(priority ? { fetchPriority: 'high' as const } : { loading: 'lazy' as const })} decoding="async"
    />
  )
}

/** Stamps shown on the sample cards of the page (a card in progress reads better than an empty one). */
const SAMPLE_POINTS = 3

export function LandingPage({ whatsapp, walletPendingMs, demoConfig }: { whatsapp?: string; walletPendingMs?: number; demoConfig?: DemoConfig | null }) {
  const sample = demoCardProps(demoConfig, SAMPLE_POINTS)
  const wa = whatsappUrl(whatsapp, 'Hola, vi StoreHub y quiero información para mi negocio.')
  const container = 'mx-auto w-full max-w-6xl px-5 md:px-8'

  return (
    <main className="min-h-screen bg-white text-[var(--color-text)]">
      <header className="border-b border-[var(--color-border)] bg-white">
        <div className={`${container} flex h-14 items-center`}>
          <span className="text-lg font-extrabold text-[var(--color-text-dark)]">StoreHub</span>
        </div>
      </header>

      <section className="bg-gradient-to-br from-[#0A2540] via-[#2B3A8F] to-[#635BFF] text-white">
        <div className={`${container} grid items-center gap-10 py-12 md:grid-cols-2 md:py-20`}>
          <div>
            <h1 className="text-3xl font-extrabold leading-tight sm:text-4xl md:text-5xl">Que tus clientes vuelvan a tu negocio, con una tarjeta en su celular</h1>
            <p className="mt-4 max-w-xl text-lg text-white/85">
              Tarjeta de sellos en Apple Wallet y Google Wallet. Sin app que instalar. Tú les avisas cuando toca regresar.
            </p>
            <a href="#demo" className="mt-8 inline-block rounded-xl bg-white px-7 py-4 text-base font-bold text-[#0A2540] shadow-lg transition hover:bg-white/90">
              Pruébala en tu celular
            </a>
            <p className="mt-3 text-sm text-white/70">Toma menos de un minuto y no necesitas registrarte.</p>
          </div>
          <div className="mx-auto w-[260px] sm:w-[300px]">
            <div className="rounded-[2.2rem] bg-[#0b1220] p-3 shadow-2xl ring-1 ring-white/20">
              <div className="rounded-[1.6rem] bg-white p-3">
                <PassPreview {...sample} bare platform="apple" />
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className={`${container} py-14`} aria-labelledby="como">
        <h2 id="como" className="text-center text-2xl font-extrabold text-[var(--color-text-dark)] md:text-3xl">Así funciona</h2>
        <ol className="mt-8 grid gap-6 md:grid-cols-3">
          {STEPS.map((s) => (
            <li key={s.n} className="rounded-2xl bg-[var(--color-surface)] p-6">
              <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--color-primary)] font-bold text-white">{s.n}</span>
              <h3 className="mt-3 text-lg font-bold text-[var(--color-text-dark)]">{s.title}</h3>
              <p className="mt-1">{s.text}</p>
            </li>
          ))}
        </ol>
      </section>

      <section id="demo" className="scroll-mt-4 bg-[var(--color-surface)] py-14" aria-labelledby="demo-titulo">
        <div className={`${container} max-w-4xl`}>
          <h2 id="demo-titulo" className="text-center text-2xl font-extrabold text-[var(--color-text-dark)] md:text-3xl">Pruébala ahora en tu celular</h2>
          <p className="mx-auto mt-2 max-w-2xl text-center">
            Crea una tarjeta de prueba, recibe un sello como notificación y canjea un premio. Es la misma experiencia que tendrían tus clientes.
          </p>
          <div className="mt-8"><LandingDemo walletPendingMs={walletPendingMs} /></div>
        </div>
      </section>

      <section className={`${container} py-14`} aria-labelledby="funciones">
        <h2 id="funciones" className="text-center text-2xl font-extrabold text-[var(--color-text-dark)] md:text-3xl">Lo que puedes hacer hoy</h2>
        <p className="mx-auto mt-2 max-w-2xl text-center">Estas pantallas son del sistema real, con datos de ejemplo.</p>
        <div className="mt-10 space-y-16">
          {FEATURES.map((f, i) => (
            <article key={f.title} className="grid items-center gap-8 md:grid-cols-2">
              <div className={i % 2 === 1 ? 'md:order-2' : ''}>
                <h3 className="text-xl font-bold text-[var(--color-text-dark)]">{f.title}</h3>
                <p className="mt-2 text-base">{f.text}</p>
              </div>
              {/* min-w-0: a grid cell never shrinks below its content's min width; two cards side by side overflowed a 390 px phone. */}
              <div className={`flex min-w-0 items-start justify-center gap-4 ${i % 2 === 1 ? 'md:order-1' : ''}`}>
                {f.cards && (['apple', 'google'] as const).map((pl) => (
                  <div key={pl} className="w-[46%] min-w-0 max-w-[240px]"><PassPreview {...sample} bare platform={pl} /></div>
                ))}
                {f.shots.map((s) => (
                  <Img key={s.src} s={s} className={`h-auto rounded-xl shadow-lg ring-1 ring-black/10 ${f.wide ? 'w-full max-w-[560px]' : 'w-[46%] max-w-[240px]'}`} />
                ))}
              </div>
            </article>
          ))}
        </div>
      </section>

      <section className="bg-[var(--color-surface)] py-14" aria-labelledby="tipos" data-testid="card-types">
        <div className={container}>
          <h2 id="tipos" className="text-center text-2xl font-extrabold text-[var(--color-text-dark)] md:text-3xl">Una tarjeta para cada promoción</h2>
          <p className="mx-auto mt-2 max-w-2xl text-center">Además de sellos, puedes dar cupones, cashback, tarjetas de regalo y descuentos. Todas viven en el celular de tus clientes y les avisan solas.</p>
          <div className="mt-10 grid gap-8 sm:grid-cols-2 lg:grid-cols-3">
            {TYPES.map((t) => (
              <article key={t.key} className="flex min-w-0 flex-col rounded-2xl bg-white p-5 ring-1 ring-[var(--color-border)]">
                <div className="mx-auto w-full max-w-[240px]"><PassPreview {...sample} {...t.card} bare platform="apple" /></div>
                <h3 className="mt-5 text-lg font-bold text-[var(--color-text-dark)]">{t.title}</h3>
                <p className="mt-1">{t.text}</p>
                <p className="mt-2 text-sm text-[var(--color-text)]"><span className="font-semibold text-[var(--color-text-dark)]">Ideal para:</span> {t.ideal}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      {wa && (
        <section className={`${container} py-14 text-center`} aria-labelledby="contacto">
          <h2 id="contacto" className="text-2xl font-extrabold text-[var(--color-text-dark)] md:text-3xl">¿Lo quieres en tu negocio?</h2>
          <p className="mx-auto mt-2 max-w-xl">Escríbenos y te ayudamos a empezar.</p>
          <a href={wa} target="_blank" rel="noopener noreferrer" className="mt-6 inline-block rounded-xl bg-[#25D366] px-7 py-4 text-base font-bold text-[#06210f] transition hover:opacity-90">
            Escríbenos por WhatsApp
          </a>
        </section>
      )}

      <footer className="border-t border-[var(--color-border)] py-8 text-center text-sm text-gray-500">
        <div className={container}>
          <p>{PRIVACY_FOOTER}</p>
          <p className="mt-1">© StoreHub</p>
        </div>
      </footer>
    </main>
  )
}
