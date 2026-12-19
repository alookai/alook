import { createHmac } from 'node:crypto'
import { assertAllowedLoadtestTarget } from '../loadtest/auth.mjs'
import {
  STATIC_SESSION_EXPIRES_AT,
  signBetterAuthSessionCookie,
  verifyStaticSession,
} from '../loadtest/static-session.mjs'
import {
  ROUTE_BENCH_EMAIL_DOMAIN,
  ROUTE_BENCH_EMAIL_PREFIX,
  ROUTE_BENCH_HMAC_DOMAIN,
  SCALE_PREFIX,
} from './constants.mjs'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export function isLocalOriginUrl(baseUrl) {
  try {
    return LOCAL_HOSTS.has(new URL(baseUrl).hostname.toLowerCase())
  } catch {
    return false
  }
}

export function routeBenchUserId(index) {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error('Route-bench account index must be a non-negative integer')
  }
  return `${SCALE_PREFIX}u_${String(index + 1).padStart(4, '0')}`
}

export function routeBenchSessionId(index) {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error('Route-bench session index must be a non-negative integer')
  }
  return `${SCALE_PREFIX}s_${String(index + 1).padStart(4, '0')}`
}

export function routeBenchAccountName(index) {
  return `${ROUTE_BENCH_EMAIL_PREFIX}-${String(index + 1).padStart(4, '0')}`
}

export function routeBenchAccountEmail(index) {
  return `${ROUTE_BENCH_EMAIL_PREFIX}-${String(index + 1).padStart(4, '0')}@${ROUTE_BENCH_EMAIL_DOMAIN}`
}

export function routeBenchDiscriminator(index) {
  return String(7000 + index).padStart(4, '0')
}

export function deriveRouteBenchSessionToken(seed, index) {
  if (typeof seed !== 'string' || !seed.trim()) {
    throw new Error('LOADTEST_SESSION_SEED (or --session-seed) is required')
  }
  if (!Number.isInteger(index) || index < 0) {
    throw new Error('Account index must be a non-negative integer')
  }
  return createHmac('sha256', seed)
    .update(`${ROUTE_BENCH_HMAC_DOMAIN}:${index}`)
    .digest('hex')
}

export function resolveRouteBenchAuthConfig(rawOptions = {}, env = process.env, { target, baseUrl } = {}) {
  const allowLocalFallback = target === 'local' || (baseUrl ? isLocalOriginUrl(baseUrl) : false)
  const sessionSeed = String(rawOptions.sessionSeed ?? env.LOADTEST_SESSION_SEED ?? '').trim()
  const betterAuthSecret = String(
    rawOptions.authSecret
    ?? rawOptions.stagingBetterAuthSecret
    ?? env.STAGING_BETTER_AUTH_SECRET
    ?? (allowLocalFallback ? env.BETTER_AUTH_SECRET : '')
    ?? '',
  ).trim()

  const missing = []
  if (!sessionSeed) missing.push('LOADTEST_SESSION_SEED (or --session-seed)')
  if (!betterAuthSecret) {
    missing.push(
      allowLocalFallback
        ? 'STAGING_BETTER_AUTH_SECRET / BETTER_AUTH_SECRET (or --auth-secret)'
        : 'STAGING_BETTER_AUTH_SECRET (or --auth-secret)',
    )
  }
  if (missing.length > 0) {
    throw new Error(`Route-bench static-session requires: ${missing.join(', ')}`)
  }
  return { sessionSeed, betterAuthSecret }
}

export function buildRouteBenchAccounts({
  baseUrl: baseUrlInput,
  count,
  sessionSeed,
  betterAuthSecret,
}) {
  const { baseUrl } = assertAllowedLoadtestTarget(baseUrlInput)
  if (!Number.isInteger(count) || count < 2 || count > 200) {
    throw new Error('Route-bench account count must be an integer between 2 and 200')
  }
  if (typeof sessionSeed !== 'string' || !sessionSeed.trim()) {
    throw new Error('LOADTEST_SESSION_SEED is required')
  }
  if (typeof betterAuthSecret !== 'string' || !betterAuthSecret.trim()) {
    throw new Error('Auth secret is required')
  }

  return Array.from({ length: count }, (_, index) => {
    const userId = routeBenchUserId(index)
    const sessionId = routeBenchSessionId(index)
    const name = routeBenchAccountName(index)
    const email = routeBenchAccountEmail(index)
    const discriminator = routeBenchDiscriminator(index)
    const token = deriveRouteBenchSessionToken(sessionSeed, index)
    const cookie = signBetterAuthSessionCookie(token, betterAuthSecret, baseUrl)
    return {
      index,
      userId,
      sessionId,
      name,
      email,
      discriminator,
      token,
      cookie,
      expiresAt: STATIC_SESSION_EXPIRES_AT,
    }
  })
}

export async function verifyRouteBenchSession(baseUrl, account, timeoutMs = 15000) {
  await verifyStaticSession(baseUrl, account, timeoutMs)
}

export function collectSecretRedactionValues({ sessionSeed, betterAuthSecret, accounts = [] } = {}) {
  const values = new Set()
  const add = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length >= 6) values.add(trimmed)
  }
  add(sessionSeed)
  add(betterAuthSecret)
  for (const account of accounts) {
    if (!account) continue
    add(account.token)
    add(account.cookie)
    if (typeof account.cookie === 'string') {
      const eqIdx = account.cookie.indexOf('=')
      if (eqIdx > 0) {
        const rawValue = account.cookie.slice(eqIdx + 1).trim()
        add(rawValue)
        try {
          const decoded = decodeURIComponent(rawValue)
          add(decoded)
          const dotIdx = decoded.lastIndexOf('.')
          if (dotIdx > 0) add(decoded.slice(dotIdx + 1))
        } catch {}
      }
    }
  }
  return [...values]
}

export function parseCookiesForContext(cookie, baseUrl) {
  if (!cookie) return []
  const isHttps = new URL(baseUrl).protocol === 'https:'
  return cookie.split(';').map(part => {
    const idx = part.indexOf('=')
    if (idx < 1) throw new Error('Invalid static-session cookie')
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    return {
      name,
      value,
      url: baseUrl,
      ...(isHttps || name.startsWith('__Secure-') ? { secure: true } : {}),
    }
  })
}

export function assertNoSecretLeak(text, secretValues, label = 'output') {
  if (typeof text !== 'string') {
    throw new Error(`Expected string content for secret scan (${label})`)
  }
  const lowered = text.toLowerCase()
  if (
    lowered.includes('better-auth.session_token=')
    || lowered.includes('__secure-better-auth.session_token=')
  ) {
    throw new Error(`Secret leak detected in ${label}: Better Auth session cookie header name/value present`)
  }
  for (const secret of secretValues ?? []) {
    if (typeof secret === 'string' && secret.length >= 6 && text.includes(secret)) {
      throw new Error(`Secret leak detected in ${label}: redacted credential/token value appeared in serialized output`)
    }
  }
}

export async function writeRedactedArtifacts(outDir, secretValues, files, writeFileFn) {
  for (const [name, content] of files) {
    assertNoSecretLeak(content, secretValues, name)
  }
  for (const [name, content] of files) {
    await writeFileFn(`${outDir}/${name}`, content)
  }
}
