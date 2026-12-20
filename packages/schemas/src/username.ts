/**
 * Username rules (one place, API and web). A username is unique per store WITHOUT distinguishing case ("Admin" = "admin"):
 * the database enforces it with a unique index on (tenant_id, lower(username)).
 *
 * - Surrounding spaces are trimmed; spaces inside are rejected.
 * - 3 to 32 characters: letters (A-Z, no accents), digits, `.`, `_` and `-`; starts and ends with a letter or digit.
 * - No `@`: the login decides "email or username" by looking for an `@`.
 *
 * Existing accounts are NOT migrated: one that breaks these rules keeps working (login compares only case-insensitively);
 * the rules apply only when the username is set or changed.
 */
export const USERNAME_MIN = 3
export const USERNAME_MAX = 32

const USERNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/

export const USERNAME_RULES_TEXT = `El usuario debe tener de ${USERNAME_MIN} a ${USERNAME_MAX} caracteres: letras sin acentos, números, punto, guion o guion bajo, sin espacios ni "@", y empezar y terminar con letra o número.`
export const USERNAME_TAKEN_TEXT = 'Ya existe un usuario con ese nombre en esta tienda (no se distinguen mayúsculas de minúsculas). Elige otro.'

/** Trimmed username, or null when empty (= "no username"). */
export function normalizeUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim()
  return v === '' ? null : v
}

/** `null` when the (already trimmed) username is valid, otherwise the message to show. */
export function usernameProblem(username: string): string | null {
  if (username.includes('@')) return 'El usuario no puede llevar "@" (se confundiría con un correo). ' + USERNAME_RULES_TEXT
  if (username.length < USERNAME_MIN || username.length > USERNAME_MAX || !USERNAME_RE.test(username)) return USERNAME_RULES_TEXT
  return null
}
