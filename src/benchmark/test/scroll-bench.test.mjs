import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { gunzipSync } from 'node:zlib'
import { assertAllowedLoadtestTarget } from '../src/loadtest/auth.mjs'
import { deriveStaticSessionToken } from '../src/loadtest/static-session.mjs'
import { deriveRouteBenchSessionToken } from '../src/route-bench/auth.mjs'
import {
  EXPECTED_STAGING_D1_ID,
  EXPECTED_STAGING_D1_NAME,
  FORBIDDEN_PROD_D1_ID,
  FORBIDDEN_PROD_D1_NAME,
} from '../src/route-bench/constants.mjs'
import { assertSafeD1Target } from '../src/route-bench/d1-guard.mjs'
import { computeLoafPhases } from '../src/route-bench/loaf-attribution.mjs'
import {
  SCROLL_BENCH_ACCOUNT_COUNT,
  SCROLL_BENCH_CHANNEL_ID,
  SCROLL_BENCH_DISCRIMINATOR_BASE,
  SCROLL_BENCH_EMBED_IMAGES,
  SCROLL_BENCH_MESSAGE_COUNT,
  SCROLL_BENCH_SERVER_ID,
  SCROLL_BENCH_THREAD_COUNT,
  assertScrollPrefixId,
  buildScrollBenchAccounts,
  deriveScrollBenchSessionToken,
} from '../src/scroll-bench/constants.mjs'
import {
  parseScrollBenchRunArgs,
  validateScrollBenchRunOptions,
} from '../src/scroll-bench/cli-args.mjs'
import {
  SCROLL_EXTRA_MESSAGES_DISCOVERY_SQL,
  SCROLL_TEARDOWN_VERIFY_TABLES,
  buildScrollBenchResetDeleteStatements,
  buildScrollBenchSeedChunks,
  buildScrollBenchTeardownChunks,
  buildScrollBenchTopology,
  buildScrollTeardownVerifySql,
} from '../src/scroll-bench/seeder.mjs'
import {
  buildCounterbalancedSchedule,
  calibrateFrameBudgetMs,
  computeCdpMetricsDelta,
  computeEffectiveWheelSteps,
  normalizeCdpPerfMetrics,
  summarizeFrameIntervals,
} from '../src/scroll-bench/frame-metrics.mjs'
import {
  aggregateFullTreeCpuProfile,
  runScrollCpuProfile,
  runScrollTracePass,
  summarizeScrollTrace,
} from '../src/scroll-bench/profiler.mjs'
import { dispatchWheelTicks } from '../src/scroll-bench/scroll-oracle.mjs'
import {
  SCROLL_BENCH_ATTRIBUTION_LIMITS,
  scrollBenchMarkdown,
  summarizeScrollBench,
} from '../src/scroll-bench/report.mjs'
import { runScrollBench } from '../src/scroll-bench/runner.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const MIGRATIONS_DIR = resolve(REPO_ROOT, 'src/web/migrations')
const WORKFLOW_PATH = resolve(REPO_ROOT, '.github/workflows/staging-scroll-benchmark.yml')

test('CLI arg parsing validates bounds (including wheel-steps >= 15) and rejects invalid combinations', () => {
  const defaults = parseScrollBenchRunArgs([])
  assert.equal(defaults.pairs, 5)
  assert.equal(defaults.wheelSteps, 40)
  assert.equal(defaults.arrivalIntervalMs, 400)
  assert.equal(defaults.timeoutMs, 30000)
  assert.equal(defaults.profile, true)
  assert.equal(defaults.saveRawTrace, false)

  const custom = parseScrollBenchRunArgs([
    '--pairs', '3',
    '--wheel-steps', '15',
    '--arrival-interval-ms', '250',
    '--timeout-ms', '45000',
    '--save-raw-trace',
  ])
  assert.equal(custom.pairs, 3)
  assert.equal(custom.wheelSteps, 15)
  assert.equal(custom.arrivalIntervalMs, 250)
  assert.equal(custom.saveRawTrace, true)

  assert.equal(
    computeEffectiveWheelSteps({
      requestedSteps: custom.wheelSteps,
      fixedStartTop: 9000,
      minSafeScrollTop: 2625,
      stepPx: 240,
      minEffectiveSteps: 15,
    }),
    15,
  )

  assert.throws(() => parseScrollBenchRunArgs(['--wheel-steps', '14']), /--wheel-steps/)
  assert.throws(() => validateScrollBenchRunOptions({ wheelSteps: 14 }), /--wheel-steps/)
  assert.throws(() => validateScrollBenchRunOptions({ wheelSteps: 101 }), /--wheel-steps/)
  assert.throws(() => validateScrollBenchRunOptions({ pairs: 0 }), /--pairs/)
  assert.throws(() => validateScrollBenchRunOptions({ pairs: 16 }), /--pairs/)
  assert.throws(() => validateScrollBenchRunOptions({ arrivalIntervalMs: 199 }), /--arrival-interval-ms/)
  assert.throws(() => validateScrollBenchRunOptions({ timeoutMs: 4000 }), /--timeout-ms/)
  assert.throws(() => validateScrollBenchRunOptions({ profile: true, noProfile: true }), /Cannot combine/)
  assert.throws(() => validateScrollBenchRunOptions({ noProfile: true, saveRawTrace: true }), /Cannot combine/)
})

test('Workflow input validation enforces wheel_steps 15-100 and strict true|false booleans', async () => {
  const workflowText = await readFile(WORKFLOW_PATH, 'utf8')
  const match = /- name: Validate workflow inputs[\s\S]*?run: \|\n([\s\S]*?)\n\s+- name: Install benchmark dependencies/u.exec(workflowText)
  assert.ok(match, 'Expected Validate workflow inputs step in staging-scroll-benchmark.yml')
  const validationScript = match[1].replace(/^ {10}/gm, '')

  const runValidation = (overrides = {}) => execFileSync('bash', ['-c', validationScript], {
    env: {
      PATH: process.env.PATH,
      BENCH_PAIRS: '5',
      BENCH_WHEEL_STEPS: '15',
      BENCH_ARRIVAL_INTERVAL_MS: '400',
      BENCH_TIMEOUT_MS: '30000',
      BENCH_PROFILE: 'true',
      BENCH_UPLOAD_RAW_TRACE: 'false',
      ...overrides,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  // Lower-bound wheel_steps=15 and valid booleans succeed
  runValidation({ BENCH_WHEEL_STEPS: '15', BENCH_PROFILE: 'true', BENCH_UPLOAD_RAW_TRACE: 'false' })
  runValidation({ BENCH_WHEEL_STEPS: '40', BENCH_PROFILE: 'false', BENCH_UPLOAD_RAW_TRACE: 'false' })

  assert.throws(() => runValidation({ BENCH_WHEEL_STEPS: '14' }), /Invalid wheel_steps \(expected 15-100\)/)
  assert.throws(() => runValidation({ BENCH_PROFILE: 'yes' }), /Invalid profile \(expected true\|false\)/)
  assert.throws(() => runValidation({ BENCH_UPLOAD_RAW_TRACE: '1' }), /Invalid upload_raw_trace \(expected true\|false\)/)
  assert.throws(() => runValidation({ BENCH_PROFILE: 'false', BENCH_UPLOAD_RAW_TRACE: 'true' }), /upload_raw_trace=true requires profile=true/)
})

test('Timed dispatchWheelTicks performs zero DOM/geometry evaluations per tick', async () => {
  let evaluateCalls = 0
  const wheelDeltas = []
  const fakePage = {
    async evaluate() {
      evaluateCalls += 1
      throw new Error('Timed wheel dispatch must not evaluate DOM geometry')
    },
    mouse: {
      async wheel(_dx, dy) {
        wheelDeltas.push(dy)
      },
    },
  }

  const executed = await dispatchWheelTicks(fakePage, {
    steps: 15,
    deltaY: -240,
    intervalMs: 1,
    minScrollTop: 1000,
    channelId: SCROLL_BENCH_CHANNEL_ID,
  })
  assert.equal(executed, 15)
  assert.equal(evaluateCalls, 0)
  assert.equal(wheelDeltas.length, 15)
  assert.ok(wheelDeltas.every(dy => dy === -240))
})

test('Auth tokens, discriminators, and Staging-only origin/D1 guards are isolated', () => {
  const seed = 'unit-test-scroll-seed-value'
  const secret = 'unit-test-better-auth-secret'
  const accounts = buildScrollBenchAccounts({
    baseUrl: 'https://staging.alook.ai',
    count: SCROLL_BENCH_ACCOUNT_COUNT,
    sessionSeed: seed,
    betterAuthSecret: secret,
  })
  assert.equal(accounts.length, 4)
  assert.equal(accounts[0].discriminator, String(SCROLL_BENCH_DISCRIMINATOR_BASE))
  assert.equal(accounts[3].discriminator, String(SCROLL_BENCH_DISCRIMINATOR_BASE + 3))
  assert.notEqual(deriveScrollBenchSessionToken(seed, 0), deriveRouteBenchSessionToken(seed, 0))
  assert.notEqual(deriveScrollBenchSessionToken(seed, 0), deriveStaticSessionToken(seed, 0))
  assert.ok(accounts[0].cookie.startsWith('__Secure-better-auth.session_token='))

  assert.throws(() => assertScrollPrefixId('lt_scale_u_0001'), /Refusing non-lt_scroll_/)
  assert.throws(() => assertAllowedLoadtestTarget('https://alook.ai'), /Refusing production/)
  assert.throws(() => assertAllowedLoadtestTarget('https://www.alook.ai'), /Refusing production/)

  const staging = assertSafeD1Target({ target: 'staging', repoRoot: REPO_ROOT })
  assert.equal(staging.databaseName, EXPECTED_STAGING_D1_NAME)
  assert.equal(staging.databaseId, EXPECTED_STAGING_D1_ID)
  assert.throws(
    () => assertSafeD1Target({ target: 'staging', d1DatabaseName: FORBIDDEN_PROD_D1_NAME, repoRoot: REPO_ROOT }),
    /Refusing D1 database/,
  )
  assert.throws(
    () => assertSafeD1Target({ target: 'staging', d1DatabaseId: FORBIDDEN_PROD_D1_ID, repoRoot: REPO_ROOT }),
    /Refusing D1 database_id/,
  )
})

test('Seeder topology, batched reset, and complete teardown pass against real D1 migrations', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON;')
    const migrationFiles = (await readdir(MIGRATIONS_DIR))
      .filter(name => name.endsWith('.sql'))
      .sort()
    for (const file of migrationFiles) {
      db.exec(await readFile(join(MIGRATIONS_DIR, file), 'utf8'))
    }

    const topology = buildScrollBenchTopology()
    assert.equal(topology.messages.length, SCROLL_BENCH_MESSAGE_COUNT)
    assert.equal(topology.threads.length, SCROLL_BENCH_THREAD_COUNT)
    assert.equal(topology.users.length, 4)

    // Verify all 10 archetypes and same-origin /landing/*.webp embed assets exist
    const archetypes = new Set(topology.messages.map(m => m.archetype))
    assert.equal(archetypes.size, 10)
    const embedImgUrls = new Set(
      topology.messages
        .filter(m => m.embedsJson)
        .flatMap(m => JSON.parse(m.embedsJson))
        .map(e => e.image?.url)
        .filter(Boolean),
    )
    for (const img of SCROLL_BENCH_EMBED_IMAGES) {
      assert.ok(embedImgUrls.has(img.url), `Missing expected embed image ${img.url}`)
    }

    const accounts = buildScrollBenchAccounts({
      baseUrl: 'http://127.0.0.1:3000',
      count: 4,
      sessionSeed: 'sqlite-test-seed',
      betterAuthSecret: 'sqlite-test-secret',
    })

    // Initial seed
    const seedPacked = buildScrollBenchSeedChunks({ topology, accounts })
    for (const chunk of seedPacked.chunks) db.exec(chunk)

    const memberCount = db.prepare('SELECT COUNT(*) AS n FROM "community_server_member" WHERE "server_id" = ?').get(SCROLL_BENCH_SERVER_ID).n
    assert.equal(memberCount, 4)
    const readStates = db.prepare('SELECT "user_id", "last_read_seq" FROM "community_read_state" WHERE "channel_id" = ? ORDER BY "user_id"').all(SCROLL_BENCH_CHANNEL_ID)
    assert.equal(readStates.length, 4)
    assert.ok(readStates.every(r => r.last_read_seq === 400))
    const rxCount = db.prepare('SELECT COUNT(*) AS n FROM "community_reaction" WHERE "id" GLOB ?').get('lt_scroll_*').n
    assert.ok(rxCount > 0)

    // Simulate 250 accumulated live-arrival messages + peer read-state advancement + mention + reaction
    const extraIds = []
    const insertMsg = db.prepare('INSERT INTO "community_message" ("id", "author_id", "content", "type", "created_at", "channel_id", "seq") VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (let i = 1; i <= 250; i++) {
      const id = `live_arrival_${String(i).padStart(4, '0')}`
      extraIds.push(id)
      insertMsg.run(id, accounts[1].userId, `live arrival ${i}`, 'default', '2026-07-01T00:00:00.000Z', SCROLL_BENCH_CHANNEL_ID, 400 + i)
    }
    db.prepare('UPDATE "community_channel" SET "message_count" = 650, "last_message_at" = ? WHERE "id" = ?')
      .run('2026-07-01T00:00:00.000Z', SCROLL_BENCH_CHANNEL_ID)
    db.prepare('UPDATE "community_read_state" SET "last_read_seq" = 650 WHERE "user_id" = ? AND "channel_id" = ?')
      .run(accounts[1].userId, SCROLL_BENCH_CHANNEL_ID)
    db.prepare('INSERT INTO "community_mention" ("id", "message_id", "user_id", "kind", "read", "created_at", "channel_id", "message_seq") VALUES (?, ?, ?, ?, 0, ?, ?, ?)')
      .run('lt_scroll_mn_0001', topology.messages[0].id, accounts[0].userId, 'mention', '2026-07-01T00:00:00.000Z', SCROLL_BENCH_CHANNEL_ID, 1)

    // Verify reset batches <= 200 IDs per statement (250 -> 2 statements)
    const discoveredExtra = db.prepare(SCROLL_EXTRA_MESSAGES_DISCOVERY_SQL).all().map(r => r.id)
    assert.equal(discoveredExtra.length, 250)
    const deleteStmts = buildScrollBenchResetDeleteStatements(discoveredExtra)
    assert.equal(deleteStmts.length, 2)

    // Re-seed idempotently and verify reset of count, last_message_at, and ALL 4 read states
    const resetPacked = buildScrollBenchSeedChunks({ topology, accounts, extraMessageIds: discoveredExtra })
    for (const chunk of resetPacked.chunks) db.exec(chunk)

    const chAfterReset = db.prepare('SELECT "message_count", "last_message_at" FROM "community_channel" WHERE "id" = ?').get(SCROLL_BENCH_CHANNEL_ID)
    assert.equal(chAfterReset.message_count, 400)
    assert.equal(chAfterReset.last_message_at, topology.lastMessageAt)
    const rsAfterReset = db.prepare('SELECT "last_read_seq" FROM "community_read_state" WHERE "channel_id" = ?').all(SCROLL_BENCH_CHANNEL_ID)
    assert.equal(rsAfterReset.length, 4)
    assert.ok(rsAfterReset.every(r => r.last_read_seq === 400))

    // Teardown and verify 0 remaining rows across all 15 tables including community_reaction & community_mention
    assert.ok(SCROLL_TEARDOWN_VERIFY_TABLES.some(t => t.table === 'community_reaction'))
    assert.ok(SCROLL_TEARDOWN_VERIFY_TABLES.some(t => t.table === 'community_mention'))
    const channelIds = [SCROLL_BENCH_CHANNEL_ID, ...topology.threads.map(th => th.id)]
    const teardownPacked = buildScrollBenchTeardownChunks({ channelIds })
    for (const chunk of teardownPacked.chunks) db.exec(chunk)

    const verifyRow = db.prepare(buildScrollTeardownVerifySql()).get()
    for (const { table } of SCROLL_TEARDOWN_VERIFY_TABLES) {
      assert.equal(verifyRow[table], 0, `Expected 0 remaining rows in ${table}, got ${verifyRow[table]}`)
    }
  } finally {
    db.close()
  }
})

test('Frame calibration, frame intervals, CDP deltas, LoAF renderStart===0, and dynamic wheel clamp math', () => {
  const cal = calibrateFrameBudgetMs([16.5, 16.7, 16.6, 16.8, 16.6])
  assert.equal(cal.fallback, false)
  assert.equal(cal.clamped, false)
  assert.equal(cal.nominalFrameBudgetMs, 16.6)

  const clampedHigh = calibrateFrameBudgetMs([50, 52, 49, 51])
  assert.equal(clampedHigh.nominalFrameBudgetMs, 34)
  assert.equal(clampedHigh.clamped, true)

  const fallback = calibrateFrameBudgetMs([16.6])
  assert.equal(fallback.fallback, true)
  assert.equal(fallback.nominalFrameBudgetMs, 16.67)

  const frames = summarizeFrameIntervals([0, 16.67, 33.34, 83.34, 100.01, 133.35], 16.67)
  assert.equal(frames.recordedFrames, 5)
  assert.equal(frames.jankFramesOver25ms, 2)
  assert.equal(frames.jankFramesOver50ms, 1)
  assert.equal(frames.estimatedDroppedFrames, 3)
  assert.ok(frames.droppedFrameRatio > 0.3)

  const delta = computeCdpMetricsDelta(
    normalizeCdpPerfMetrics([
      { name: 'LayoutCount', value: 10 },
      { name: 'LayoutDuration', value: 0.02 },
      { name: 'RecalcStyleCount', value: 20 },
      { name: 'RecalcStyleDuration', value: 0.01 },
      { name: 'ScriptDuration', value: 0.1 },
    ], 1200),
    normalizeCdpPerfMetrics([
      { name: 'LayoutCount', value: 18 },
      { name: 'LayoutDuration', value: 0.055 },
      { name: 'RecalcStyleCount', value: 32 },
      { name: 'RecalcStyleDuration', value: 0.025 },
      { name: 'ScriptDuration', value: 0.19 },
    ], 1240),
  )
  assert.equal(delta.layoutCountDelta, 8)
  assert.equal(delta.layoutDurationMsDelta, 35)
  assert.equal(delta.recalcStyleCountDelta, 12)
  assert.equal(delta.recalcStyleDurationMsDelta, 15)
  assert.equal(delta.scriptDurationMsDelta, 90)
  assert.equal(delta.domNodesDelta, 40)

  const noRenderLoaf = computeLoafPhases({ startTime: 100, duration: 75, blockingDuration: 25, renderStart: 0, styleAndLayoutStart: 0 })
  assert.equal(noRenderLoaf.hasRender, false)
  assert.equal(noRenderLoaf.scriptMs, 75)
  assert.equal(noRenderLoaf.styleAndLayoutMs, 0)

  assert.equal(computeEffectiveWheelSteps({ requestedSteps: 40, fixedStartTop: 9000, minSafeScrollTop: 2625, stepPx: 240 }), 26)
  assert.throws(
    () => computeEffectiveWheelSteps({ requestedSteps: 40, fixedStartTop: 4000, minSafeScrollTop: 2625, stepPx: 240, minEffectiveSteps: 15 }),
    /Insufficient bounded scroll height/,
  )

  const sched = buildCounterbalancedSchedule(4)
  assert.deepEqual(sched.map(p => p.order), [
    ['control', 'arrivals'],
    ['arrivals', 'control'],
    ['control', 'arrivals'],
    ['arrivals', 'control'],
  ])
})

test('Full-tree CPU profile buckets all nodes before topN slice and preserves chunk:line:col', async () => {
  const nodes = [
    { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 }, children: [2, 3, 4, 5, 6] },
    { id: 2, callFrame: { functionName: '(idle)', url: '', lineNumber: -1, columnNumber: -1 }, children: [] },
    { id: 3, callFrame: { functionName: 'NumberFlowElement.didUpdate', url: 'https://staging.alook.ai/_next/static/chunks/nf.js', lineNumber: 40, columnNumber: 12 }, children: [] },
    { id: 4, callFrame: { functionName: 'useMessageListVirtualizer', url: 'https://staging.alook.ai/_next/static/chunks/list.js', lineNumber: 10, columnNumber: 4 }, children: [] },
    { id: 5, callFrame: { functionName: '(program)', url: '', lineNumber: -1, columnNumber: -1 }, children: [] },
    { id: 6, callFrame: { functionName: 't', url: 'https://staging.alook.ai/_next/static/chunks/app-abc123.js', lineNumber: 1, columnNumber: 88 }, children: [] },
  ]
  for (let i = 0; i < 20; i++) {
    const id = 10 + i
    nodes[0].children.push(id)
    nodes.push({
      id,
      callFrame: { functionName: `x${i}`, url: 'https://staging.alook.ai/_next/static/chunks/min.js', lineNumber: 0, columnNumber: i },
      children: [],
    })
  }
  const samples = [2, 3, 4, 5, 6, ...Array.from({ length: 20 }, (_, i) => 10 + i)]
  const timeDeltas = [10000, 8000, 12000, 5000, 4000, ...Array.from({ length: 20 }, () => 1000)]

  const agg = aggregateFullTreeCpuProfile({ nodes, samples, timeDeltas }, { topN: 5 })
  assert.equal(agg.hotFunctions.length, 5)
  assert.equal(agg.buckets['number-flow-animation'].selfMs, 8)
  assert.equal(agg.buckets['list-virtualizer-react-ws'].selfMs, 12)
  assert.equal(agg.buckets['browser-paint-compositing'].selfMs, 5)
  assert.equal(agg.buckets['unclassified-minified'].selfMs, 24)
  const minFn = agg.hotFunctions.find(f => f.functionName === 't')
  assert.equal(minFn.location, '/_next/static/chunks/app-abc123.js:2:89')

  const calls = []
  const fakeCdp = {
    async send(method) {
      calls.push(method)
      if (method === 'Profiler.stop') return { profile: { nodes: [], samples: [], timeDeltas: [] } }
      return {}
    },
  }
  const failed = await runScrollCpuProfile({
    cdp: fakeCdp,
    runAction: async () => { throw new Error('boom') },
  })
  assert.equal(failed.ok, false)
  assert.deepEqual(calls, ['Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start', 'Profiler.stop', 'Profiler.disable'])
})

test('CDP Tracing registers tracingComplete before end, detaches listeners in finally, flags dataLossOccurred, and splits 4 phases', async () => {
  const cdp = new EventEmitter()
  const callOrder = []
  cdp.send = async (method) => {
    callOrder.push(method)
    if (method === 'Tracing.end') {
      assert.ok(cdp.listenerCount('Tracing.tracingComplete') >= 1, 'Tracing.tracingComplete must be registered BEFORE Tracing.end')
      cdp.emit('Tracing.bufferUsage', { percentFull: 0.72 })
      cdp.emit('Tracing.dataCollected', {
        value: [
          { name: 'scroll-bench:scroll-up:start', ph: 'R', ts: 1000 },
          { name: 'UpdateLayoutTree', ph: 'X', ts: 2000, dur: 4500, args: { elementCount: 42, beginData: { stackTrace: [{ functionName: 'didUpdate', url: 'https://staging.alook.ai/number-flow.js', lineNumber: 10, columnNumber: 2 }] } } },
          { name: 'Paint', ph: 'X', ts: 3000, dur: 2500 },
          { name: 'CompositeLayers', ph: 'X', ts: 4000, dur: 1500 },
          { name: 'DroppedFrame', ph: 'I', ts: 4500 },
          { name: 'scroll-bench:scroll-up:end', ph: 'R', ts: 5000 },
          { name: 'scroll-bench:stationary-hold:start', ph: 'R', ts: 6000 },
          { name: 'Layout', ph: 'X', ts: 7000, dur: 3000, args: { beginData: { dirtyObjects: 12, stackTrace: [{ functionName: 'willUpdate', url: 'https://staging.alook.ai/number-flow.js', lineNumber: 5, columnNumber: 1 }] } } },
          { name: 'RasterTask', ph: 'X', ts: 8000, dur: 2000 },
          { name: 'scroll-bench:stationary-hold:end', ph: 'R', ts: 9000 },
        ],
      })
      queueMicrotask(() => cdp.emit('Tracing.tracingComplete', { dataLossOccurred: true }))
    }
    return {}
  }

  const res = await runScrollTracePass({
    cdp,
    keepRawTrace: true,
    runAction: async () => ({ done: true }),
  })
  assert.equal(res.ok, true)
  assert.equal(res.summary.dataLossOccurred, true)
  assert.equal(res.summary.maxBufferPercentFull, 0.72)
  assert.equal(res.summary.byPhase['scroll-up'].styleAndLayout.totalMs, 4.5)
  assert.equal(res.summary.byPhase['scroll-up'].paintAndCompositing.droppedFrames, 1)
  assert.equal(res.summary.byPhase['stationary-hold'].styleAndLayout.layout.totalMs, 3)
  assert.equal(res.summary.byPhase['stationary-hold'].paintAndCompositing.rasterTask.totalMs, 2)
  assert.equal(res.summary.overall.forcedReflows[0].bucket, 'number-flow-animation')
  assert.equal(cdp.listenerCount('Tracing.dataCollected'), 0)
  assert.equal(cdp.listenerCount('Tracing.bufferUsage'), 0)
  assert.equal(cdp.listenerCount('Tracing.tracingComplete'), 0)
  assert.deepEqual(callOrder, ['Tracing.start', 'Tracing.end'])

  const direct = summarizeScrollTrace([])
  assert.equal(direct.eventCount, 0)
  assert.equal(direct.dataLossOccurred, false)
})

test('Matched-pair report aggregation and assertNoSecretLeak (error path + pre-gzip raw trace)', async () => {
  const mkSample = (pairIndex, condition, frameP95, dropped, loafMax, layoutMs) => ({
    ok: true,
    pairIndex,
    condition,
    legs: {
      'scroll-up': {
        durationMs: 1500,
        actualScrollDeltaPx: -9600,
        historyPaginationRequests: 0,
        frameMetrics: { frameIntervalMs: { p50: 16.7, p95: frameP95, p99: frameP95 + 2, max: frameP95 + 5 }, estimatedDroppedFrames: dropped, droppedFrameRatio: 0.05, jankFramesOver25ms: dropped, jankFramesOver50ms: 0 },
        loafCount: 1,
        loafTotalMs: loafMax,
        loafMaxMs: loafMax,
        loafBlockingMs: Math.max(0, loafMax - 50),
        loafAttribution: { phaseTotals: { scriptMs: 20, styleAndLayoutMs: layoutMs, forcedStyleAndLayoutMs: 4 } },
        cdpDeltas: { layoutCountDelta: 5, layoutDurationMsDelta: layoutMs, recalcStyleCountDelta: 8, recalcStyleDurationMsDelta: 3, scriptDurationMsDelta: 30, taskDurationMsDelta: 50 },
      },
      'stationary-hold': { durationMs: 1200, actualScrollDeltaPx: 0, historyPaginationRequests: 0, frameMetrics: { frameIntervalMs: { p50: 16.7, p95: 18, p99: 19, max: 20 }, estimatedDroppedFrames: 0, droppedFrameRatio: 0, jankFramesOver25ms: 0, jankFramesOver50ms: 0 }, loafCount: 0, loafTotalMs: 0, loafMaxMs: 0, loafBlockingMs: 0, cdpDeltas: { layoutCountDelta: 1, layoutDurationMsDelta: 2, recalcStyleCountDelta: 1, recalcStyleDurationMsDelta: 1, scriptDurationMsDelta: 5, taskDurationMsDelta: 10 } },
      'scroll-down': { durationMs: 1500, actualScrollDeltaPx: 9600, historyPaginationRequests: 0, frameMetrics: { frameIntervalMs: { p50: 16.7, p95: frameP95, p99: frameP95 + 1, max: frameP95 + 3 }, estimatedDroppedFrames: dropped, droppedFrameRatio: 0.05, jankFramesOver25ms: dropped, jankFramesOver50ms: 0 }, loafCount: 1, loafTotalMs: loafMax, loafMaxMs: loafMax, loafBlockingMs: 0, cdpDeltas: { layoutCountDelta: 4, layoutDurationMsDelta: layoutMs, recalcStyleCountDelta: 6, recalcStyleDurationMsDelta: 2, scriptDurationMsDelta: 25, taskDurationMsDelta: 45 } },
      'return-to-present': { durationMs: 400, actualScrollDeltaPx: 800, returnStartDistanceFromEndPx: 800, historyPaginationRequests: 0, frameMetrics: { frameIntervalMs: { p50: 16.7, p95: 20, p99: 21, max: 22 }, estimatedDroppedFrames: 0, droppedFrameRatio: 0, jankFramesOver25ms: 0, jankFramesOver50ms: 0 }, loafCount: 0, loafTotalMs: 0, loafMaxMs: 0, loafBlockingMs: 0, cdpDeltas: { layoutCountDelta: 2, layoutDurationMsDelta: 3, recalcStyleCountDelta: 2, recalcStyleDurationMsDelta: 1, scriptDurationMsDelta: 10, taskDurationMsDelta: 20 } },
    },
  })

  const samples = [
    mkSample(0, 'control', 20, 1, 52, 10),
    mkSample(0, 'arrivals', 34, 4, 78, 18),
    mkSample(1, 'arrivals', 36, 5, 84, 22),
    mkSample(1, 'control', 22, 1, 54, 12),
  ]
  const report = summarizeScrollBench({
    metadata: {
      runId: 'test-run',
      startedAt: '2026-12-17T00:00:00.000Z',
      finishedAt: '2026-12-17T00:01:00.000Z',
      elapsedMs: 60000,
      pageErrors: 0,
      config: { baseUrl: 'https://staging.alook.ai', channelId: SCROLL_BENCH_CHANNEL_ID, pairs: 2, wheelSteps: 40, arrivalIntervalMs: 400 },
      environment: { effectiveWheelSteps: 40, frameCalibration: { nominalFrameBudgetMs: 16.67, observedMedianMs: 16.65 }, anchorGeometry: { fixedStartTop: 12000 } },
    },
    samples,
    profiles: { enabled: false },
  })
  assert.equal(report.status, 'passed')
  assert.equal(report.byLeg['scroll-up'].control.frameIntervalP95Ms.p50, 20)
  assert.equal(report.byLeg['scroll-up'].arrivals.frameIntervalP95Ms.p50, 34)
  assert.equal(report.byLeg['scroll-up'].pairedDelta.frameIntervalP95Ms.medianDelta, 14)
  assert.equal(report.attributionLimits.length, SCROLL_BENCH_ATTRIBUTION_LIMITS.length)
  const md = scrollBenchMarkdown(report)
  assert.ok(md.includes('Control also rolls `<NumberTicker>`') || md.includes('Control also rolls <NumberTicker>'))
  assert.ok(md.includes('Within-Pair Deltas (Arrivals − Control)'))

  const tmpOut = await mkdtemp(join(os.tmpdir(), 'alook-scroll-runner-test-'))
  try {
    const secret = 'super-secret-auth-key-999999'
    const seed = 'super-secret-seed-888888'
    await assert.rejects(
      () => runScrollBench(
        {
          baseUrl: 'http://127.0.0.1:3000',
          pairs: 1,
          wheelSteps: 20,
          arrivalIntervalMs: 400,
          sessionSeed: seed,
          authSecret: secret,
          outDir: join(tmpOut, 'leak-raw'),
          saveRawTrace: true,
        },
        {
          verifySession: async () => {},
          verifyFixture: async () => ({ serverId: SCROLL_BENCH_SERVER_ID, channelId: SCROLL_BENCH_CHANNEL_ID, messageCount: 400 }),
          executeBrowserProbe: async () => ({
            browserVersion: 'test',
            pageErrors: 0,
            samples: [],
            profiles: {
              enabled: true,
              tracing: { control: null, arrivals: null },
              cpu: { control: null, arrivals: null, arrivalsStationaryHold: null },
              rawTraces: { control: [{ name: 'leaked', args: { cookie: secret } }], arrivals: null },
            },
          }),
        },
      ),
      /Secret leak detected in raw-trace-control\.json/,
    )

    const cleanDir = join(tmpOut, 'clean-raw')
    const okRun = await runScrollBench(
      {
        baseUrl: 'http://127.0.0.1:3000',
        pairs: 1,
        wheelSteps: 20,
        arrivalIntervalMs: 400,
        sessionSeed: seed,
        authSecret: secret,
        outDir: cleanDir,
        saveRawTrace: true,
      },
      {
        verifySession: async () => {},
        verifyFixture: async () => ({ serverId: SCROLL_BENCH_SERVER_ID, channelId: SCROLL_BENCH_CHANNEL_ID, messageCount: 400 }),
        executeBrowserProbe: async () => ({
          browserVersion: 'test',
          pageErrors: 0,
          samples: [samples[0], samples[1]],
          profiles: {
            enabled: true,
            tracing: { control: { ok: true, summary: summarizeScrollTrace([]) }, arrivals: { ok: true, summary: summarizeScrollTrace([]) } },
            cpu: { control: null, arrivals: null, arrivalsStationaryHold: null },
            rawTraces: { control: [{ name: 'Paint', ph: 'X', ts: 10, dur: 100 }], arrivals: [{ name: 'Paint', ph: 'X', ts: 20, dur: 150 }] },
          },
        }),
      },
    )
    assert.equal(okRun.report.status, 'passed')
    const gz = await readFile(join(cleanDir, 'raw-trace-control.json.gz'))
    const parsedTrace = JSON.parse(gunzipSync(gz).toString('utf8'))
    assert.equal(parsedTrace.traceEvents[0].name, 'Paint')

    const errDir = join(tmpOut, 'partial-err')
    await assert.rejects(
      () => runScrollBench(
        {
          baseUrl: 'http://127.0.0.1:3000',
          pairs: 1,
          wheelSteps: 20,
          arrivalIntervalMs: 400,
          sessionSeed: seed,
          authSecret: secret,
          outDir: errDir,
          noProfile: true,
        },
        {
          verifySession: async () => {},
          verifyFixture: async () => ({ serverId: SCROLL_BENCH_SERVER_ID, channelId: SCROLL_BENCH_CHANNEL_ID, messageCount: 400 }),
          executeBrowserProbe: async ({ onSample }) => {
            onSample(samples[0])
            throw new Error('simulated mid-run failure')
          },
        },
      ),
      /simulated mid-run failure/,
    )
    const partialReport = JSON.parse(await readFile(join(errDir, 'report.json'), 'utf8'))
    assert.equal(partialReport.status, 'failed')
    assert.equal(partialReport.totals.attempted, 1)
  } finally {
    await rm(tmpOut, { recursive: true, force: true })
  }
})
