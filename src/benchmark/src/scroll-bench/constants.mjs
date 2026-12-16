import { createHmac } from 'node:crypto'
import { assertAllowedLoadtestTarget } from '../loadtest/auth.mjs'
import {
  STATIC_SESSION_EXPIRES_AT,
  signBetterAuthSessionCookie,
} from '../loadtest/static-session.mjs'

export const SCROLL_PREFIX = 'lt_scroll_'
export const SCROLL_GLOB_PATTERN = 'lt_scroll_*'
export const SCROLL_BENCH_HMAC_DOMAIN = 'alook-staging-scroll-bench-session'
export const SCROLL_BENCH_EMAIL_PREFIX = 'lt-scroll'
export const SCROLL_BENCH_EMAIL_DOMAIN = 'staging.alook.invalid'
export const SCROLL_BENCH_DISCRIMINATOR_BASE = 8000

export const SCROLL_BENCH_ACCOUNT_COUNT = 4
export const SCROLL_BENCH_SERVER_ID = `${SCROLL_PREFIX}srv_0001`
export const SCROLL_BENCH_CATEGORY_ID = `${SCROLL_PREFIX}cat_0001`
export const SCROLL_BENCH_CHANNEL_ID = `${SCROLL_PREFIX}ch_rich_0001`
export const SCROLL_BENCH_MESSAGE_ID_PREFIX = `${SCROLL_PREFIX}msg_`
export const SCROLL_BENCH_MESSAGE_COUNT = 400
export const SCROLL_BENCH_THREAD_COUNT = 8
export const SCROLL_BENCH_THREAD_REPLIES = 3
export const SCROLL_BENCH_RESET_DELETE_BATCH_SIZE = 200
export const SCROLL_BENCH_TAIL_DRIFT_WARN_THRESHOLD = 150

export const SCROLL_BENCH_LEGS = Object.freeze([
  'scroll-up',
  'stationary-hold',
  'scroll-down',
  'return-to-present',
])

export const SCROLL_BENCH_BOUNDS = Object.freeze({
  pairs: Object.freeze({ min: 1, max: 15 }),
  wheelSteps: Object.freeze({ min: 15, max: 100 }),
  arrivalIntervalMs: Object.freeze({ min: 200, max: 2000 }),
  timeoutMs: Object.freeze({ min: 5000, max: 120000 }),
})

export const SCROLL_BENCH_DEFAULTS = Object.freeze({
  pairs: 5,
  wheelSteps: 40,
  wheelStepPx: 240,
  wheelStepIntervalMs: 33,
  arrivalIntervalMs: 400,
  stationaryArrivals: 3,
  stationaryArrivalIntervalMs: 300,
  preloadPages: 5,
  minEffectiveWheelSteps: 15,
  prefetchViewportMultiplier: 2.25,
  safeTopMarginPx: 600,
  safeBottomMarginPx: 600,
  tailAttachTolerancePx: 40,
  tickerSettleTimeoutMs: 1200,
  timeoutMs: 30000,
  traceFlushTimeoutMs: 30000,
  cpuSamplingIntervalUs: 200,
})

export const SCROLL_BENCH_EMBED_IMAGES = Object.freeze([
  Object.freeze({ url: '/landing/posters/server.webp', width: 1200, height: 675 }),
  Object.freeze({ url: '/landing/posters/continuity.webp', width: 1200, height: 675 }),
  Object.freeze({ url: '/landing/typewriter-workspace.webp', width: 1200, height: 675 }),
  Object.freeze({ url: '/landing/values/flows.webp', width: 1200, height: 675 }),
])

export const SCROLL_BENCH_EMBED_THUMBNAIL_URL = '/landing/posters/profile.webp'

export function assertScrollPrefixId(value, label = 'id') {
  if (typeof value !== 'string' || !value.startsWith(SCROLL_PREFIX)) {
    throw new Error(`Refusing non-${SCROLL_PREFIX}* ${label}: ${String(value)}`)
  }
  if (!/^[a-z0-9_]+$/.test(value)) {
    throw new Error(`Invalid characters in ${label}: ${value}`)
  }
  return value
}

export function scrollBenchUserId(index) {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error('Scroll-bench account index must be a non-negative integer')
  }
  return `${SCROLL_PREFIX}u_${String(index + 1).padStart(4, '0')}`
}

export function scrollBenchSessionId(index) {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error('Scroll-bench session index must be a non-negative integer')
  }
  return `${SCROLL_PREFIX}s_${String(index + 1).padStart(4, '0')}`
}

export function scrollBenchAccountName(index) {
  return `${SCROLL_BENCH_EMAIL_PREFIX}-${String(index + 1).padStart(4, '0')}`
}

export function scrollBenchAccountEmail(index) {
  return `${SCROLL_BENCH_EMAIL_PREFIX}-${String(index + 1).padStart(4, '0')}@${SCROLL_BENCH_EMAIL_DOMAIN}`
}

export function scrollBenchDiscriminator(index) {
  return String(SCROLL_BENCH_DISCRIMINATOR_BASE + index).padStart(4, '0')
}

export function deriveScrollBenchSessionToken(seed, index) {
  if (typeof seed !== 'string' || !seed.trim()) {
    throw new Error('LOADTEST_SESSION_SEED (or --session-seed) is required')
  }
  if (!Number.isInteger(index) || index < 0) {
    throw new Error('Account index must be a non-negative integer')
  }
  return createHmac('sha256', seed)
    .update(`${SCROLL_BENCH_HMAC_DOMAIN}:${index}`)
    .digest('hex')
}

export function buildScrollBenchAccounts({
  baseUrl: baseUrlInput,
  count = SCROLL_BENCH_ACCOUNT_COUNT,
  sessionSeed,
  betterAuthSecret,
}) {
  const { baseUrl } = assertAllowedLoadtestTarget(baseUrlInput)
  if (!Number.isInteger(count) || count < 2 || count > 20) {
    throw new Error('Scroll-bench account count must be an integer between 2 and 20')
  }
  if (typeof sessionSeed !== 'string' || !sessionSeed.trim()) {
    throw new Error('LOADTEST_SESSION_SEED is required')
  }
  if (typeof betterAuthSecret !== 'string' || !betterAuthSecret.trim()) {
    throw new Error('Auth secret is required')
  }

  return Array.from({ length: count }, (_, index) => {
    const userId = assertScrollPrefixId(scrollBenchUserId(index), 'userId')
    const sessionId = assertScrollPrefixId(scrollBenchSessionId(index), 'sessionId')
    const name = scrollBenchAccountName(index)
    const email = scrollBenchAccountEmail(index)
    const discriminator = scrollBenchDiscriminator(index)
    const token = deriveScrollBenchSessionToken(sessionSeed, index)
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
