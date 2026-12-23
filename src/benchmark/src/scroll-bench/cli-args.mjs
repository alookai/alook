import { parseLoadtestFlags } from '../loadtest/cli-args.mjs'
import {
  ROUTE_BENCH_SEED_FLAG_SPEC,
  ROUTE_BENCH_TEARDOWN_FLAG_SPEC,
  assertBoundedInt,
} from '../route-bench/cli-args.mjs'
import {
  SCROLL_BENCH_BOUNDS,
  SCROLL_BENCH_DEFAULTS,
} from './constants.mjs'

const { scale: _unusedScale, ...SHARED_D1_SEED_FLAG_SPEC } = ROUTE_BENCH_SEED_FLAG_SPEC
export const SCROLL_BENCH_SEED_FLAG_SPEC = SHARED_D1_SEED_FLAG_SPEC

export const SCROLL_BENCH_TEARDOWN_FLAG_SPEC = { ...ROUTE_BENCH_TEARDOWN_FLAG_SPEC }

export const SCROLL_BENCH_RUN_FLAG_SPEC = {
  'base-url': { key: 'baseUrl', type: 'string' },
  pairs: { key: 'pairs', type: 'int' },
  'wheel-steps': { key: 'wheelSteps', type: 'int' },
  'arrival-interval-ms': { key: 'arrivalIntervalMs', type: 'int' },
  'timeout-ms': { key: 'timeoutMs', type: 'int' },
  'session-seed': { key: 'sessionSeed', type: 'string' },
  'auth-secret': { key: 'authSecret', type: 'string' },
  'out-dir': { key: 'outDir', type: 'string' },
  'executable-path': { key: 'executablePath', type: 'string' },
  headless: { key: 'headless', type: 'boolean' },
  mobile: { key: 'mobile', type: 'boolean' },
  'require-ticker': { key: 'requireTicker', type: 'boolean' },
  'test-pagination': { key: 'testPagination', type: 'boolean' },
  'enforce-budget': { key: 'enforceBudget', type: 'boolean' },
  budget: { key: 'budget', type: 'string' },
  profile: { key: 'profile', type: 'boolean' },
  'no-profile': { key: 'noProfile', type: 'boolean' },
  'save-raw-trace': { key: 'saveRawTrace', type: 'boolean' },
}

export function validateScrollBenchRunOptions(rawOptions = {}) {
  const pairs = assertBoundedInt(
    rawOptions.pairs ?? SCROLL_BENCH_DEFAULTS.pairs,
    SCROLL_BENCH_BOUNDS.pairs,
    '--pairs',
  )
  const wheelSteps = assertBoundedInt(
    rawOptions.wheelSteps ?? SCROLL_BENCH_DEFAULTS.wheelSteps,
    SCROLL_BENCH_BOUNDS.wheelSteps,
    '--wheel-steps',
  )
  const arrivalIntervalMs = assertBoundedInt(
    rawOptions.arrivalIntervalMs ?? SCROLL_BENCH_DEFAULTS.arrivalIntervalMs,
    SCROLL_BENCH_BOUNDS.arrivalIntervalMs,
    '--arrival-interval-ms',
  )
  const timeoutMs = assertBoundedInt(
    rawOptions.timeoutMs ?? SCROLL_BENCH_DEFAULTS.timeoutMs,
    SCROLL_BENCH_BOUNDS.timeoutMs,
    '--timeout-ms',
  )

  if (rawOptions.profile === true && rawOptions.noProfile === true) {
    throw new Error('Cannot combine --profile=true with --no-profile')
  }
  const profile = rawOptions.noProfile === true
    ? false
    : rawOptions.profile !== false
  const saveRawTrace = rawOptions.saveRawTrace === true
  if (saveRawTrace && !profile) {
    throw new Error('Cannot combine --save-raw-trace with --no-profile')
  }
  const mobile = rawOptions.mobile === true
  const requireTicker = rawOptions.requireTicker === true
  const testPagination = rawOptions.testPagination === true
  const enforceBudget = rawOptions.enforceBudget === true
  let budgetOverrides = null
  if (rawOptions.budget !== undefined && rawOptions.budget !== null) {
    if (typeof rawOptions.budget === 'object') {
      budgetOverrides = rawOptions.budget
    } else if (typeof rawOptions.budget === 'string' && rawOptions.budget.trim()) {
      try {
        budgetOverrides = JSON.parse(rawOptions.budget)
      } catch (err) {
        throw new Error(`Invalid --budget JSON: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  return {
    ...rawOptions,
    pairs,
    wheelSteps,
    arrivalIntervalMs,
    timeoutMs,
    mobile,
    requireTicker,
    testPagination,
    enforceBudget,
    budgetOverrides,
    headless: rawOptions.headless !== false,
    profile,
    saveRawTrace,
  }
}

export function parseScrollBenchSeedArgs(args) {
  return parseLoadtestFlags(args, SCROLL_BENCH_SEED_FLAG_SPEC)
}

export function parseScrollBenchTeardownArgs(args) {
  return parseLoadtestFlags(args, SCROLL_BENCH_TEARDOWN_FLAG_SPEC)
}

export function parseScrollBenchRunArgs(args) {
  return validateScrollBenchRunOptions(parseLoadtestFlags(args, SCROLL_BENCH_RUN_FLAG_SPEC))
}
