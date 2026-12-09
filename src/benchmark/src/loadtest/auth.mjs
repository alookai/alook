import { setTimeout as sleep } from 'node:timers/promises'

export const DEFAULT_LOADTEST_BASE_URL = 'https://staging.alook.ai'
export const DEFAULT_LOADTEST_SERVER_NAME = 'staging-loadtest'
export const DEFAULT_LOADTEST_CHANNEL_NAME = 'loadtest-broadcast'
export const DEFAULT_LOADTEST_EMAIL_PREFIX = 'loadtest'
export const DEFAULT_LOADTEST_EMAIL_DOMAIN = 'staging.alook.invalid'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const STAGING_HOST = 'staging.alook.ai'

function validateHostSafety(hostname, protocol, label) {
  const host = hostname.toLowerCase()
  if (host === 'alook.ai' || host === 'www.alook.ai' || (host.endsWith('.alook.ai') && host !== STAGING_HOST)) {
    throw new Error(`Refusing production or non-staging alook.ai ${label}: ${host}`)
  }
  if (host === STAGING_HOST) {
    if (protocol !== 'https:' && protocol !== 'wss:') {
      throw new Error(`Staging ${label} must use TLS (https/wss): ${protocol}//${host}`)
    }
    return
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`Unsupported load-test ${label} host "${host}"; allowed: ${STAGING_HOST} or local loopback`)
  }
}

export function assertAllowedLoadtestTarget(baseUrl, wsUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw new Error('baseUrl is required')
  }
  const url = new URL(baseUrl)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('baseUrl must be a credential-free HTTP(S) origin')
  }
  validateHostSafety(url.hostname, url.protocol, 'target')

  let resolvedWsUrl = `${url.origin.replace(/^http/, 'ws')}/api/ws/user`
  if (wsUrl !== undefined && wsUrl !== null && wsUrl !== '') {
    const ws = new URL(wsUrl)
    if (!['ws:', 'wss:'].includes(ws.protocol) || ws.username || ws.password || ws.search || ws.hash) {
      throw new Error('wsUrl must be a credential-free WS(S) endpoint without query parameters')
    }
    validateHostSafety(ws.hostname, ws.protocol, 'wsUrl')
    resolvedWsUrl = ws.href
  }
  return { baseUrl: url.origin, wsUrl: resolvedWsUrl }
}

export function assertLoadtestPassword(password) {
  if (typeof password !== 'string' || password.length < 8) {
    throw new Error('LOADTEST_PASSWORD environment variable must be set (at least 8 characters)')
  }
  return password
}

export function loadtestAccountEmail(index, { emailPrefix = DEFAULT_LOADTEST_EMAIL_PREFIX, emailDomain = DEFAULT_LOADTEST_EMAIL_DOMAIN } = {}) {
  const padded = String(index + 1).padStart(4, '0')
  return `${emailPrefix}-${padded}@${emailDomain}`
}

export function loadtestAccountName(index, { emailPrefix = DEFAULT_LOADTEST_EMAIL_PREFIX } = {}) {
  const padded = String(index + 1).padStart(4, '0')
  return `${emailPrefix}-${padded}`
}

export function extractAuthCookie(response) {
  return response.headers
    .getSetCookie()
    .map(value => value.split(';')[0].trim())
    .filter(value => value && !value.startsWith('is_new_signup=') && !value.startsWith('is_sign_in='))
    .join('; ')
}

function isRetryableStatus(status) {
  return status === 429 || status === 502 || status === 503 || status === 504
}

async function postAuthJson(baseUrl, path, payload, { timeoutMs = 15000, maxRetries = 2 } = {}) {
  const origin = new URL(baseUrl).origin
  let lastError = null
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(new URL(path, baseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      })
      const text = await response.text()
      let data = null
      try { data = JSON.parse(text) } catch {}
      if (isRetryableStatus(response.status) && attempt < maxRetries) {
        await sleep(250 * (attempt + 1))
        continue
      }
      const cookie = extractAuthCookie(response)
      return { ok: response.ok, status: response.status, data, cookie }
    } catch (error) {
      lastError = error
      if (attempt < maxRetries) {
        await sleep(250 * (attempt + 1))
        continue
      }
    }
  }
  throw lastError ?? new Error(`Auth request ${path} failed`)
}

export async function loginLoadtestAccount(baseUrl, index, password, options = {}) {
  const email = loadtestAccountEmail(index, options)
  const result = await postAuthJson(baseUrl, '/api/auth/sign-in/email', { email, password }, options)
  if (!result.ok || !result.cookie || typeof result.data?.user?.id !== 'string') {
    return { ok: false, index, email, status: result.status, code: result.data?.code ?? result.data?.error ?? 'login-failed' }
  }
  return { ok: true, index, email, userId: result.data.user.id, cookie: result.cookie, status: result.status }
}

export async function ensureLoadtestAccount(baseUrl, index, password, options = {}) {
  const email = loadtestAccountEmail(index, options)
  const name = loadtestAccountName(index, options)
  const existing = await loginLoadtestAccount(baseUrl, index, password, options)
  if (existing.ok) return { ...existing, created: false }

  if (![400, 401, 404].includes(existing.status)) {
    throw new Error(`Account ${index + 1} sign-in failed (${existing.status}; ${existing.code})`)
  }

  const signup = await postAuthJson(baseUrl, '/api/auth/sign-up/email', { name, email, password }, options)
  if (signup.ok && signup.cookie && typeof signup.data?.user?.id === 'string') {
    return { ok: true, index, email, userId: signup.data.user.id, cookie: signup.cookie, status: signup.status, created: true }
  }

  if (signup.status === 409 || signup.status === 422) {
    const retry = await loginLoadtestAccount(baseUrl, index, password, options)
    if (retry.ok) return { ...retry, created: false }
    throw new Error(`Account ${index + 1} exists but sign-in failed (${retry.status}; ${retry.code})`)
  }

  throw new Error(`Account ${index + 1} sign-up failed (${signup.status}; ${signup.data?.code ?? signup.data?.error ?? 'signup-failed'})`)
}

export async function mapWithConcurrency(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1))
  const results = new Array(items.length)
  let next = 0
  async function worker() {
    while (true) {
      const idx = next++
      if (idx >= items.length) return
      results[idx] = await fn(items[idx], idx)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()))
  return results
}
