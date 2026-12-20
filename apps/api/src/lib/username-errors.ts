/** Postgres unique violation on the case-insensitive username index (two requests raced past the check). */
export function isUsernameTakenError(err: unknown): boolean {
  const e = err as { code?: string; constraint_name?: string; constraint?: string; cause?: unknown } | null
  if (!e) return false
  if (e.code === '23505' && (e.constraint_name ?? e.constraint) === 'users_tenant_username_lower_unique') return true
  return e.cause ? isUsernameTakenError(e.cause) : false
}
