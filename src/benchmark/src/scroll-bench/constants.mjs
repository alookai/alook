import { createBenchAccountHelpers } from '../route-bench/auth.mjs'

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

export const SCROLL_BENCH_BUDGETS = Object.freeze({
  desktop: Object.freeze({
    maxFrameIntervalP95Ms: 34,
    maxLoafMaxMs: 120,
    maxBlankFrames: 0,
    maxIframeRemounts: 0,
    maxScrollJumpPx: 8,
    requireHtmlPreview: true,
  }),
  mobile: Object.freeze({
    maxFrameIntervalP95Ms: 50,
    maxLoafMaxMs: 250,
    maxBlankFrames: 0,
    maxIframeRemounts: 0,
    maxScrollJumpPx: 8,
    requireHtmlPreview: true,
  }),
})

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

const scrollBenchAccounts = createBenchAccountHelpers({
  label: 'Scroll-bench',
  prefix: SCROLL_PREFIX,
  emailPrefix: SCROLL_BENCH_EMAIL_PREFIX,
  emailDomain: SCROLL_BENCH_EMAIL_DOMAIN,
  hmacDomain: SCROLL_BENCH_HMAC_DOMAIN,
  discriminatorBase: SCROLL_BENCH_DISCRIMINATOR_BASE,
  maxCount: 20,
  defaultCount: SCROLL_BENCH_ACCOUNT_COUNT,
  validateId: assertScrollPrefixId,
})

export const scrollBenchUserId = scrollBenchAccounts.userId
export const scrollBenchSessionId = scrollBenchAccounts.sessionId
export const scrollBenchAccountName = scrollBenchAccounts.accountName
export const scrollBenchAccountEmail = scrollBenchAccounts.accountEmail
export const scrollBenchDiscriminator = scrollBenchAccounts.discriminator
export const deriveScrollBenchSessionToken = scrollBenchAccounts.deriveSessionToken
export const buildScrollBenchAccounts = scrollBenchAccounts.buildAccounts
