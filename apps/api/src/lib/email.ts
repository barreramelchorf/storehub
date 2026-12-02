import { Resend } from 'resend'

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null

const FROM_EMAIL = process.env.RESEND_FROM_EMAIL ?? 'StoreHub <notificaciones@barreramelchorf.top>'

interface WelcomeEmailParams {
  to: string
  username: string
  password: string
  tenantName: string
  loginUrl: string
  createdBy: string
}

export async function sendWelcomeEmail(params: WelcomeEmailParams) {
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set, skipping welcome email')
    return
  }

  const { to, username, password, tenantName, loginUrl, createdBy } = params

  try {
    await resend.emails.send({
      from: FROM_EMAIL,
      to,
      subject: `Tu cuenta en ${tenantName} ha sido creada`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 40px 20px;">
          <h1 style="font-size: 24px; font-weight: bold; color: #0A2540; margin-bottom: 8px;">¡Bienvenido a ${tenantName}!</h1>
          <p style="color: #425466; font-size: 16px; line-height: 1.5;">
            ${createdBy} te ha creado una cuenta. Aquí están tus datos de acceso:
          </p>

          <div style="background: #F6F9FC; border-radius: 12px; padding: 24px; margin: 24px 0;">
            <p style="margin: 0 0 12px 0; color: #425466; font-size: 14px;">
              <strong>Usuario:</strong> ${username}
            </p>
            <p style="margin: 0 0 12px 0; color: #425466; font-size: 14px;">
              <strong>Contraseña temporal:</strong> ${password}
            </p>
            <p style="margin: 0; color: #425466; font-size: 14px;">
              <strong>Enlace de acceso:</strong><br/>
              <a href="${loginUrl}" style="color: #635BFF;">${loginUrl}</a>
            </p>
          </div>

          <div style="background: #FFF8E1; border-radius: 8px; padding: 16px; margin: 24px 0; border-left: 4px solid #F59E0B;">
            <p style="margin: 0; color: #92400E; font-size: 14px;">
              ⚠️ Por seguridad, se te pedirá cambiar tu contraseña en tu primer inicio de sesión.
            </p>
          </div>

          <a href="${loginUrl}" style="display: inline-block; background: #635BFF; color: white; padding: 12px 32px; border-radius: 8px; text-decoration: none; font-weight: 500; font-size: 16px; margin-top: 16px;">
            Iniciar sesión
          </a>

          <p style="color: #98A6B8; font-size: 12px; margin-top: 40px; border-top: 1px solid #E3E8EE; padding-top: 20px;">
            Este correo fue enviado automáticamente por ${tenantName} a través de StoreHub.
          </p>
        </div>
      `,
    })
    console.log(`[email] Welcome email sent to ${to}`)
  } catch (error) {
    console.error('[email] Failed to send welcome email:', error)
  }
}

interface PasswordChangedEmailParams {
  to: string
  username: string
  password: string
  tenantName: string
  loginUrl: string
  changedBy: string
  mustChangePassword: boolean
}

export async function sendPasswordChangedEmail(params: PasswordChangedEmailParams) {
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set, skipping password changed email')
    return
  }

  const { to, username, password, tenantName, loginUrl, changedBy, mustChangePassword } = params

  try {
    await resend.emails.send({
      from: FROM_EMAIL,
      to,
      subject: `Tu contraseña en ${tenantName} ha sido actualizada`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 40px 20px;">
          <h1 style="font-size: 24px; font-weight: bold; color: #0A2540; margin-bottom: 8px;">Contraseña actualizada</h1>
          <p style="color: #425466; font-size: 16px; line-height: 1.5;">
            ${changedBy} ha actualizado tu contraseña en ${tenantName}. Aquí están tus nuevos datos de acceso:
          </p>

          <div style="background: #F6F9FC; border-radius: 12px; padding: 24px; margin: 24px 0;">
            <p style="margin: 0 0 12px 0; color: #425466; font-size: 14px;">
              <strong>Usuario:</strong> ${username}
            </p>
            <p style="margin: 0 0 12px 0; color: #425466; font-size: 14px;">
              <strong>Nueva contraseña:</strong> ${password}
            </p>
            <p style="margin: 0; color: #425466; font-size: 14px;">
              <strong>Enlace de acceso:</strong><br/>
              <a href="${loginUrl}" style="color: #635BFF;">${loginUrl}</a>
            </p>
          </div>

          ${mustChangePassword ? `
          <div style="background: #FFF8E1; border-radius: 8px; padding: 16px; margin: 24px 0; border-left: 4px solid #F59E0B;">
            <p style="margin: 0; color: #92400E; font-size: 14px;">
              ⚠️ Por seguridad, se te pedirá cambiar tu contraseña en tu próximo inicio de sesión.
            </p>
          </div>
          ` : ''}

          <a href="${loginUrl}" style="display: inline-block; background: #635BFF; color: white; padding: 12px 32px; border-radius: 8px; text-decoration: none; font-weight: 500; font-size: 16px; margin-top: 16px;">
            Iniciar sesión
          </a>

          <p style="color: #98A6B8; font-size: 12px; margin-top: 40px; border-top: 1px solid #E3E8EE; padding-top: 20px;">
            Este correo fue enviado automáticamente por ${tenantName} a través de StoreHub.
          </p>
        </div>
      `,
    })
    console.log(`[email] Password changed email sent to ${to}`)
  } catch (error) {
    console.error('[email] Failed to send password changed email:', error)
  }
}

interface LoyaltyRecoveryEmailParams {
  to: string
  customerName: string
  tenantName: string
  recoveryUrl: string
}

/** "Name <address>" → address (falls back to the whole value). */
function fromAddress(from: string): string {
  const m = /<([^>]+)>/.exec(from)
  return (m ? m[1] : from).trim()
}

/** Display name safe for a From header (no quotes, angle brackets or line breaks). */
function displayName(name: string): string {
  return name.replace(/[<>"\r\n]/g, '').trim() || 'StoreHub'
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * Card link email (lost card, or a card imported from another system). Sent in the store's
 * name ("Xalli <notificaciones@...>"): the customer signed up with the store, not with StoreHub.
 * Has a plain-text part too (some spam filters distrust HTML-only mail).
 */
export function buildLoyaltyCardEmail(params: LoyaltyRecoveryEmailParams, fromEmail = FROM_EMAIL) {
  const { to, customerName, tenantName, recoveryUrl } = params
  const first = customerName.trim().split(/\s+/)[0] || customerName
  const store = displayName(tenantName)
  const [h, n, url] = [escapeHtml(store), escapeHtml(first), escapeHtml(recoveryUrl)]
  return {
    from: `${store} <${fromAddress(fromEmail)}>`,
    to,
    subject: `Tu enlace para obtener tu tarjeta de ${store}`,
    text: [
      `Tu tarjeta de ${store}`,
      '',
      `Hola ${first}, recibimos tu solicitud de tu tarjeta de ${store}.`,
      'Abre este enlace para agregarla a tu teléfono con tus sellos:',
      '',
      recoveryUrl,
      '',
      'Este enlace es de un solo uso y expira en 30 minutos.',
      '',
      `Recibes este correo porque pediste tu tarjeta en ${store}. Si no fuiste tú, ignóralo.`,
    ].join('\n'),
    html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 40px 20px;">
          <h1 style="font-size: 24px; font-weight: bold; color: #0A2540; margin-bottom: 8px;">Tu tarjeta de ${h}</h1>
          <p style="color: #425466; font-size: 16px; line-height: 1.5;">
            Hola ${n}, recibimos tu solicitud de tu tarjeta de ${h}. Toca el botón para agregarla a tu teléfono con tus sellos.
          </p>

          <a href="${url}" style="display: inline-block; background: #635BFF; color: white; padding: 12px 32px; border-radius: 8px; text-decoration: none; font-weight: 500; font-size: 16px; margin: 24px 0;">
            Obtener mi tarjeta
          </a>

          <div style="background: #FFF8E1; border-radius: 8px; padding: 16px; margin: 24px 0; border-left: 4px solid #F59E0B;">
            <p style="margin: 0; color: #92400E; font-size: 14px;">
              Este enlace es de un solo uso y expira en 30 minutos.
            </p>
          </div>

          <p style="color: #98A6B8; font-size: 12px; margin-top: 40px; border-top: 1px solid #E3E8EE; padding-top: 20px;">
            Recibes este correo porque pediste tu tarjeta en ${h}. Si no fuiste tú, ignóralo.
          </p>
        </div>
      `,
  }
}

export async function sendLoyaltyRecoveryEmail(params: LoyaltyRecoveryEmailParams) {
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set, skipping loyalty recovery email')
    return
  }
  try {
    await resend.emails.send(buildLoyaltyCardEmail(params))
    console.log(`[email] Loyalty recovery email sent to ${params.to}`)
  } catch (error) {
    console.error('[email] Failed to send loyalty recovery email:', error)
  }
}
