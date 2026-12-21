// Shared environment for the browser e2e suite (no browser imports: global setup loads it too).
// Defaults match the Compose ports of docs/local-testing.md; set the E2E_* variables for another stack.
export const API_URL = process.env.E2E_API_URL ?? 'http://localhost:3001'
export const WEB_URL = process.env.E2E_WEB_URL ?? 'http://localhost:3000'
export const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
export const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
export const isLocalHost = (hostname: string) => LOCAL_HOSTS.has(hostname)

/** Teardown deletes rows straight from the database and setup creates stores: only ever run against a local stack. */
export function assertLocal() {
  const hosts = {
    api: new URL(API_URL).hostname,
    web: new URL(WEB_URL).hostname,
    db: new URL(DATABASE_URL).hostname,
  }
  for (const [name, host] of Object.entries(hosts)) {
    if (!isLocalHost(host)) throw new Error(`Browser e2e refuses to run against non-local hosts (${name}=${host}).`)
  }
}
