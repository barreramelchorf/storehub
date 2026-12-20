import { describe, it, expect } from 'vitest'
import { normalizeUsername, usernameProblem, USERNAME_TAKEN_TEXT } from '@storehub/schemas'
import { isUsernameTakenError } from '../lib/username-errors.js'

describe('normalizeUsername', () => {
  it('trims and turns empty into null', () => {
    expect(normalizeUsername('  jose  ')).toBe('jose')
    expect(normalizeUsername('')).toBeNull()
    expect(normalizeUsername('   ')).toBeNull()
    expect(normalizeUsername(undefined)).toBeNull()
    expect(normalizeUsername(null)).toBeNull()
    expect(normalizeUsername(42)).toBeNull()
  })
})

describe('usernameProblem', () => {
  it('accepts usual usernames, with upper case', () => {
    for (const u of ['admin', 'Admin', 'jose_perez', 'jose.perez', 'caja-1', 'abc', 'a'.repeat(32), 'Xalli2']) expect(usernameProblem(u), u).toBeNull()
  })
  it('rejects "@" with its own explanation', () => {
    expect(usernameProblem('a@b.com')).toMatch(/@/)
    expect(usernameProblem('@jose')).toMatch(/@/)
  })
  it('rejects bad length, inner or surrounding spaces, accents, and edges that are not letter or digit', () => {
    for (const u of ['', 'ab', 'a'.repeat(33), 'jose perez', ' jose', 'jose ', 'josé', 'ñandú', '.jose', 'jose.', '-jose', 'jose_', 'jo/se', 'jo\tse', 'jose\n']) {
      expect(usernameProblem(u), JSON.stringify(u)).not.toBeNull()
    }
  })
  it('messages are in Spanish', () => {
    expect(usernameProblem('ab')).toMatch(/^El usuario debe tener/)
    expect(USERNAME_TAKEN_TEXT).toMatch(/Ya existe un usuario/)
  })
})

describe('isUsernameTakenError', () => {
  it('recognises the unique violation of the username index, also wrapped in `cause`', () => {
    const pg = { code: '23505', constraint_name: 'users_tenant_username_lower_unique' }
    expect(isUsernameTakenError(pg)).toBe(true)
    expect(isUsernameTakenError(Object.assign(new Error('Failed query'), { cause: pg }))).toBe(true)
  })
  it('does not swallow other errors (e.g. duplicate email)', () => {
    expect(isUsernameTakenError({ code: '23505', constraint_name: 'users_tenant_email_unique' })).toBe(false)
    expect(isUsernameTakenError(new Error('boom'))).toBe(false)
    expect(isUsernameTakenError(null)).toBe(false)
  })
})
