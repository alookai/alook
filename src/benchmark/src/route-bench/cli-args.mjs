import { parseLoadtestFlags } from '../loadtest/cli-args.mjs'
import {
  NETWORK_PROFILE_NAMES,
  ROUTE_BENCH_BOUNDS,
  ROUTE_TYPES,
  SCALE_NAMES,
  resolveScalePreset,
} from './constants.mjs'

export const ROUTE_BENCH_SEED_FLAG_SPEC = {
  target: { key: 'target', type: 'string' },
  scale: { key: 'scale', type: 'string' },
  'base-url': { key: 'baseUrl', type: 'string' },
  'persist-to': { key: 'persistTo', type: 'string' },
  'wrangler-config': { key: 'wranglerConfig', type: 'string' },
  'd1-database-name': { key: 'd1DatabaseName', type: 'string' },
  'd1-database-id': { key: 'd1DatabaseId', type: 'string' },
  remote: { key: 'remote', type: 'boolean' },
  'session-seed': { key: 'sessionSeed', type: 'string' },
  'auth-secret': { key: 'authSecret', type: 'string' },
  'timeout-ms': { key: 'timeoutMs', type: 'int' },
  'dry-run': { key: 'dryRun', type: 'boolean' },
}

export const ROUTE_BENCH_TEARDOWN_FLAG_SPEC = {
  target: { key: 'target', type: 'string' },
  'persist-to': { key: 'persistTo', type: 'string' },
  'wrangler-config': { key: 'wranglerConfig', type: 'string' },
  'd1-database-name': { key: 'd1DatabaseName', type: 'string' },
  'd1-database-id': { key: 'd1DatabaseId', type: 'string' },
  remote: { key: 'remote', type: 'boolean' },
  'timeout-ms': { key: 'timeoutMs', type: 'int' },
  'dry-run': { key: 'dryRun', type: 'boolean' },
}

export const ROUTE_BENCH_RUN_FLAG_SPEC = {
  'base-url': { key: 'baseUrl', type: 'string' },
  scale: { key: 'scale', type: 'string' },
  routes: { key: 'routes', type: 'string' },
  'cold-samples': { key: 'coldSamples', type: 'int' },
  'warm-samples': { key: 'warmSamples', type: 'int' },
  'warm-reload-samples': { key: 'warmReloadSamples', type: 'int' },
  'timeout-ms': { key: 'timeoutMs', type: 'int' },
  'session-seed': { key: 'sessionSeed', type: 'string' },
  'auth-secret': { key: 'authSecret', type: 'string' },
  'out-dir': { key: 'outDir', type: 'string' },
  'executable-path': { key: 'executablePath', type: 'string' },
  headless: { key: 'headless', type: 'boolean' },
  mobile: { key: 'mobile', type: 'boolean' },
  'network-profile': { key: 'networkProfile', type: 'string' },
  'enforce-budget': { key: 'enforceBudget', type: 'boolean' },
  budget: { key: 'budget', type: 'string' },
  'cpu-profile': { key: 'cpuProfile', type: 'boolean' },
  'no-cpu-profile': { key: 'noCpuProfile', type: 'boolean' },
}

export function assertBoundedInt(value, { min, max }, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${label} "${String(value)}"; expected integer between ${min} and ${max}`)
  }
  return value
}

export function parseRouteList(rawRoutes = 'all') {
  if (rawRoutes === undefined || rawRoutes === null || rawRoutes === '' || rawRoutes === 'all') {
    return [...ROUTE_TYPES]
  }
  const tokens = (Array.isArray(rawRoutes) ? rawRoutes : String(rawRoutes).split(','))
    .map(item => item.trim().toLowerCase())
    .filter(Boolean)
  if (tokens.length === 0) {
    throw new Error(`--routes must be "all" or a comma-separated subset of: ${ROUTE_TYPES.join(', ')}`)
  }
  if (tokens.includes('all')) {
    if (tokens.length > 1) throw new Error('Cannot combine "all" with specific route types in --routes')
    return [...ROUTE_TYPES]
  }
  const allowed = new Set(ROUTE_TYPES)
  const deduped = []
  for (const token of tokens) {
    if (!allowed.has(token)) {
      throw new Error(`Unknown route type "${token}"; allowed: all, ${ROUTE_TYPES.join(', ')}`)
    }
    if (!deduped.includes(token)) deduped.push(token)
  }
  return deduped
}

export function parseBudgetOverrides(rawBudget) {
  if (rawBudget === undefined || rawBudget === null) return null
  if (typeof rawBudget === 'object') return rawBudget
  if (typeof rawBudget === 'string' && rawBudget.trim()) {
    try {
      return JSON.parse(rawBudget)
    } catch (err) {
      throw new Error(`Invalid --budget JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return null
}

export function validateRouteBenchRunOptions(rawOptions = {}) {
  const scale = rawOptions.scale ?? 'full'
  if (!SCALE_NAMES.includes(scale)) {
    throw new Error(`Invalid --scale "${String(scale)}"; allowed: ${SCALE_NAMES.join(', ')}`)
  }
  const preset = resolveScalePreset(scale)
  const routes = parseRouteList(rawOptions.routes ?? 'all')
  const coldSamples = assertBoundedInt(
    rawOptions.coldSamples ?? preset.defaultColdSamples,
    ROUTE_BENCH_BOUNDS.coldSamples,
    '--cold-samples',
  )
  const warmSamples = assertBoundedInt(
    rawOptions.warmSamples ?? preset.defaultWarmSamples,
    ROUTE_BENCH_BOUNDS.warmSamples,
    '--warm-samples',
  )
  const warmReloadSamples = assertBoundedInt(
    rawOptions.warmReloadSamples ?? 0,
    ROUTE_BENCH_BOUNDS.warmReloadSamples,
    '--warm-reload-samples',
  )
  const timeoutMs = assertBoundedInt(
    rawOptions.timeoutMs ?? 30000,
    ROUTE_BENCH_BOUNDS.timeoutMs,
    '--timeout-ms',
  )
  const mobile = rawOptions.mobile === true
  const networkProfile = rawOptions.networkProfile ?? (mobile ? 'fast-4g' : 'none')
  if (!NETWORK_PROFILE_NAMES.includes(networkProfile)) {
    throw new Error(`Invalid --network-profile "${String(networkProfile)}"; allowed: ${NETWORK_PROFILE_NAMES.join(', ')}`)
  }
  const enforceBudget = rawOptions.enforceBudget === true
  const budgetOverrides = parseBudgetOverrides(rawOptions.budget)

  if (rawOptions.cpuProfile === true && rawOptions.noCpuProfile === true) {
    throw new Error('Cannot combine --cpu-profile=true with --no-cpu-profile')
  }
  const cpuProfile = rawOptions.noCpuProfile === true
    ? false
    : rawOptions.cpuProfile !== false

  return {
    ...rawOptions,
    scale,
    routes,
    coldSamples,
    warmSamples,
    warmReloadSamples,
    timeoutMs,
    mobile,
    networkProfile,
    enforceBudget,
    budgetOverrides,
    headless: rawOptions.headless !== false,
    cpuProfile,
  }
}

export function parseRouteBenchSeedArgs(args) {
  return parseLoadtestFlags(args, ROUTE_BENCH_SEED_FLAG_SPEC)
}

export function parseRouteBenchTeardownArgs(args) {
  return parseLoadtestFlags(args, ROUTE_BENCH_TEARDOWN_FLAG_SPEC)
}

export function parseRouteBenchRunArgs(args) {
  return validateRouteBenchRunOptions(parseLoadtestFlags(args, ROUTE_BENCH_RUN_FLAG_SPEC))
}
