export const SCALE_PREFIX = 'lt_scale_'
export const SCALE_GLOB_PATTERN = 'lt_scale_*'
export const ROUTE_BENCH_HMAC_DOMAIN = 'alook-staging-route-bench-session'
export const ROUTE_BENCH_EMAIL_PREFIX = 'lt-scale'
export const ROUTE_BENCH_EMAIL_DOMAIN = 'staging.alook.invalid'

export const EXPECTED_STAGING_D1_NAME = 'alook-app-staging'
export const EXPECTED_STAGING_D1_ID = 'e0740361-1859-494d-8b21-9e0279e549c2'
export const FORBIDDEN_PROD_D1_NAME = 'alook-app'
export const FORBIDDEN_PROD_D1_ID = '1593b87c-d8a8-4cdf-b6c0-c80d94442654'
export const LOCAL_D1_BINDING_NAME = 'alook-app'

export const DEFAULT_WRANGLER_CONFIG = 'src/api/wrangler.toml'
export const DEFAULT_LOCAL_PERSIST_TO = 'src/web/.wrangler/state'

export const MAX_SQL_STATEMENT_BYTES = 64 * 1024
export const MAX_SQL_CHUNK_FILE_BYTES = 512 * 1024
export const MAX_ROWS_PER_INSERT = 25

export const ROUTE_TYPES = Object.freeze([
  'server',
  'text',
  'forum',
  'post',
  'dm',
  'thread',
])

export const ROUTE_BENCH_MODES = Object.freeze([
  'cold',
  'warm',
  'warm-reload',
])

export const ROUTE_BENCH_BOUNDS = Object.freeze({
  coldSamples: Object.freeze({ min: 1, max: 20 }),
  warmSamples: Object.freeze({ min: 1, max: 50 }),
  warmReloadSamples: Object.freeze({ min: 0, max: 10 }),
  timeoutMs: Object.freeze({ min: 3000, max: 120000 }),
})

export const MOBILE_PROFILE = Object.freeze({
  viewport: Object.freeze({ width: 390, height: 844 }),
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true,
  cpuThrottleRate: 4,
})

export const NETWORK_PROFILES = Object.freeze({
  none: null,
  'fast-4g': Object.freeze({
    offline: false,
    latency: 40,
    downloadThroughput: Math.round((10 * 1024 * 1024) / 8),
    uploadThroughput: Math.round((2 * 1024 * 1024) / 8),
    connectionType: 'cellular4g',
  }),
  'slow-4g': Object.freeze({
    offline: false,
    latency: 150,
    downloadThroughput: Math.round((1.6 * 1024 * 1024) / 8),
    uploadThroughput: Math.round((750 * 1024) / 8),
    connectionType: 'cellular4g',
  }),
})

export const NETWORK_PROFILE_NAMES = Object.freeze(Object.keys(NETWORK_PROFILES))

export const ROUTE_BENCH_BUDGETS = Object.freeze({
  desktop: Object.freeze({
    maxWarmClickToInteractiveP95Ms: 300,
    maxColdClickToInteractiveP95Ms: 1800,
    maxWarmReloadClickToInteractiveP95Ms: 1500,
    maxWarmLoafP95Ms: 120,
    maxColdLoafP95Ms: 300,
    maxDuplicateRequestsPerSwitch: 0,
  }),
  mobile: Object.freeze({
    maxWarmClickToInteractiveP95Ms: 750,
    maxColdClickToInteractiveP95Ms: 3500,
    maxWarmReloadClickToInteractiveP95Ms: 3000,
    maxWarmLoafP95Ms: 250,
    maxColdLoafP95Ms: 600,
    maxDuplicateRequestsPerSwitch: 0,
  }),
})

export const SCALE_PRESETS = Object.freeze({
  small: Object.freeze({
    name: 'small',
    servers: 15,
    hotServerTextChannels: 12,
    hotServerForumChannels: 6,
    otherServerTextChannels: 2,
    otherServerForumChannels: 1,
    hotForumPosts: 25,
    otherHotForumsCount: 4,
    otherHotForumPostsEach: 6,
    dms: 8,
    threads: 6,
    hotTargetCount: 5,
    hotMessagesPerTarget: 80,
    baselineMessagesPerChannel: 1,
    defaultColdSamples: 3,
    defaultWarmSamples: 5,
  }),
  medium: Object.freeze({
    name: 'medium',
    servers: 100,
    hotServerTextChannels: 40,
    hotServerForumChannels: 10,
    otherServerTextChannels: 2,
    otherServerForumChannels: 1,
    hotForumPosts: 100,
    otherHotForumsCount: 4,
    otherHotForumPostsEach: 15,
    dms: 15,
    threads: 8,
    hotTargetCount: 6,
    hotMessagesPerTarget: 500,
    baselineMessagesPerChannel: 1,
    defaultColdSamples: 5,
    defaultWarmSamples: 10,
  }),
  full: Object.freeze({
    name: 'full',
    servers: 250,
    hotServerTextChannels: 80,
    hotServerForumChannels: 20,
    otherServerTextChannels: 2,
    otherServerForumChannels: 1,
    hotForumPosts: 250,
    otherHotForumsCount: 4,
    otherHotForumPostsEach: 25,
    dms: 20,
    threads: 10,
    hotTargetCount: 6,
    hotMessagesPerTarget: 1000,
    baselineMessagesPerChannel: 1,
    defaultColdSamples: 5,
    defaultWarmSamples: 10,
  }),
})

export const SCALE_NAMES = Object.freeze(Object.keys(SCALE_PRESETS))

export function resolveScalePreset(scaleName = 'full') {
  if (typeof scaleName !== 'string' || !Object.hasOwn(SCALE_PRESETS, scaleName)) {
    throw new Error(`Invalid scale "${scaleName}"; expected one of: ${SCALE_NAMES.join(', ')}`)
  }
  return SCALE_PRESETS[scaleName]
}

export function assertScalePrefixId(value, label = 'id') {
  if (typeof value !== 'string' || !value.startsWith(SCALE_PREFIX)) {
    throw new Error(`Refusing non-${SCALE_PREFIX}* ${label}: ${String(value)}`)
  }
  if (!/^[a-z0-9_]+$/.test(value)) {
    throw new Error(`Invalid characters in ${label}: ${value}`)
  }
  return value
}
