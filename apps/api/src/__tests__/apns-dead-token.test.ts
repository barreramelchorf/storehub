import { describe, it, expect } from 'vitest'
import { isDeadTokenResponse } from '../lib/loyalty/apns.js'

describe('isDeadTokenResponse', () => {
  it('marks tokens APNs will never accept for this pass as dead', () => {
    expect(isDeadTokenResponse(410, 'Unregistered')).toBe(true)
    expect(isDeadTokenResponse(410, 'ExpiredToken')).toBe(true)
    expect(isDeadTokenResponse(410, undefined)).toBe(true)
    expect(isDeadTokenResponse(400, 'BadDeviceToken')).toBe(true)
    // Token registered under another Pass Type ID (e.g. after changing the identifier).
    expect(isDeadTokenResponse(400, 'DeviceTokenNotForTopic')).toBe(true)
  })

  it('keeps registrations on transient or configuration errors', () => {
    expect(isDeadTokenResponse(200, undefined)).toBe(false)
    expect(isDeadTokenResponse(429, 'TooManyRequests')).toBe(false)
    expect(isDeadTokenResponse(500, 'InternalServerError')).toBe(false)
    expect(isDeadTokenResponse(503, 'ServiceUnavailable')).toBe(false)
    expect(isDeadTokenResponse(403, 'BadCertificate')).toBe(false)
    expect(isDeadTokenResponse(400, 'BadTopic')).toBe(false)
    expect(isDeadTokenResponse(400, 'TopicDisallowed')).toBe(false)
    expect(isDeadTokenResponse(undefined, 'request_error')).toBe(false)
  })
})
