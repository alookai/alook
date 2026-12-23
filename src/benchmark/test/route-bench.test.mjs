import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  EXPECTED_STAGING_D1_ID,
  EXPECTED_STAGING_D1_NAME,
  FORBIDDEN_PROD_D1_ID,
  FORBIDDEN_PROD_D1_NAME,
  MAX_SQL_CHUNK_FILE_BYTES,
  MAX_SQL_STATEMENT_BYTES,
  ROUTE_TYPES,
  assertScalePrefixId,
} from '../src/route-bench/constants.mjs'
import {
  assertNoSecretLeak,
  buildRouteBenchAccounts,
  collectSecretRedactionValues,
  deriveRouteBenchSessionToken,
  resolveRouteBenchAuthConfig,
} from '../src/route-bench/auth.mjs'
import { deriveStaticSessionToken } from '../src/loadtest/static-session.mjs'
import { buildScaleTopology } from '../src/route-bench/topology.mjs'
import {
  assertSafeD1Target,
  buildWranglerD1Args,
  parseStagingD1BindingFromWranglerToml,
} from '../src/route-bench/d1-guard.mjs'
import {
  TEARDOWN_CHANNEL_DISCOVERY_SQL,
  TEARDOWN_VERIFY_TABLES,
  buildRouteBenchSeedChunks,
  buildRouteBenchTeardownChunks,
  buildTeardownVerifySql,
  seedRouteBench,
  teardownRouteBench,
} from '../src/route-bench/seeder.mjs'
import {
  attachNetworkTracker,
  extractInpMs,
  extractLoafSummary,
  filterEntriesSince,
  planRouteBenchTargetSequence,
} from '../src/route-bench/browser-probe.mjs'
import { mergeApiRequests } from '../src/route-bench/browser-observer.mjs'
import {
  normalizeApiEndpoint,
  sanitizeApiPath,
  sanitizeAttributionText,
  sanitizeUrl,
} from '../src/route-bench/attribution-sanitize.mjs'
import {
  extractServerTimingFromHeaders,
  normalizeResourceServerTiming,
  parseServerTimingHeader,
  summarizeApiAttribution,
} from '../src/route-bench/server-timing.mjs'
import {
  aggregateLoafAttribution,
  computeLoafPhases,
  extractLoafAttribution,
} from '../src/route-bench/loaf-attribution.mjs'
import {
  aggregateCpuProfile,
  runDiagnosticCpuProfile,
} from '../src/route-bench/cpu-profile.mjs'
import {
  DOM_REGION_NAMES,
  DOM_REGION_SELECTORS,
  collectDomBreakdownInPage,
  sanitizeDomBreakdown,
  summarizeMemoryAndDomRetention,
} from '../src/route-bench/dom-memory.mjs'
import {
  parseRouteBenchRunArgs,
  parseRouteList,
  validateRouteBenchRunOptions,
} from '../src/route-bench/cli-args.mjs'
import vm from 'node:vm'
import { routeBenchMarkdown, summarizeRouteBench } from '../src/route-bench/report.mjs'
import { runRouteBench } from '../src/route-bench/runner.mjs'
import {
  VIRTUAL_SCROLL_CONTAINERS,
  messageScrollerSelector,
  scrollVirtualizedListToTarget,
} from '../src/route-bench/virtual-scroll.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const MIGRATIONS_DIR = resolve(REPO_ROOT, 'src/web/migrations')

test('assertSafeD1Target enforces staging vs local isolation and hard-refuses prod DB', async () => {
  const staging = assertSafeD1Target({ target: 'staging', repoRoot: REPO_ROOT })
  assert.equal(staging.target, 'staging')
  assert.equal(staging.remote, true)
  assert.equal(staging.databaseName, EXPECTED_STAGING_D1_NAME)
  assert.equal(staging.databaseId, EXPECTED_STAGING_D1_ID)
  assert.equal(staging.persistTo, null)

  const stagingArgs = buildWranglerD1Args(staging, { sqlFile: '/tmp/test.sql' })
  assert.ok(stagingArgs.includes('--remote'))
  assert.ok(stagingArgs.includes(EXPECTED_STAGING_D1_NAME))
  assert.ok(!stagingArgs.includes('--persist-to'))

  // Hard-refuse --persist-to in staging mode
  assert.throws(
    () => assertSafeD1Target({ target: 'staging', persistTo: 'src/web/.wrangler/state', repoRoot: REPO_ROOT }),
    /--persist-to/i,
  )

  // Hard-refuse prod DB name & ID in staging mode
  assert.throws(
    () => assertSafeD1Target({ target: 'staging', d1DatabaseName: FORBIDDEN_PROD_D1_NAME, repoRoot: REPO_ROOT }),
    /Refusing D1 database/i,
  )
  assert.throws(
    () => assertSafeD1Target({ target: 'staging', d1DatabaseId: FORBIDDEN_PROD_D1_ID, repoRoot: REPO_ROOT }),
    /Refusing D1 database_id/i,
  )

  // Hard-refuse tampered wrangler.toml pointing staging env to prod DB ID
  const tmpDir = await mkdtemp(join(os.tmpdir(), 'alook-route-bench-toml-'))
  try {
    const poisonedToml = join(tmpDir, 'wrangler.toml')
    await writeFile(
      poisonedToml,
      `
[env.staging]
name = "alook-api-staging"
[[env.staging.d1_databases]]
binding = "DB"
database_name = "alook-app-staging"
database_id = "${FORBIDDEN_PROD_D1_ID}"
`,
    )
    assert.throws(
      () => assertSafeD1Target({ target: 'staging', wranglerConfig: poisonedToml, repoRoot: REPO_ROOT }),
      /Refusing production D1 binding/i,
    )
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }

  // Local mode hard-refuses --remote and builds --local --persist-to args
  assert.throws(
    () => assertSafeD1Target({ target: 'local', remote: true, persistTo: '/tmp/local-d1', repoRoot: REPO_ROOT }),
    /Refusing --remote/i,
  )
  const local = assertSafeD1Target({ target: 'local', persistTo: '/tmp/local-d1', repoRoot: REPO_ROOT })
  assert.equal(local.remote, false)
  const localArgs = buildWranglerD1Args(local, { sqlFile: '/tmp/seed.sql' })
  assert.ok(localArgs.includes('--local'))
  assert.ok(localArgs.includes('--persist-to'))
  assert.ok(!localArgs.includes('--remote'))
})

test('parseStagingD1BindingFromWranglerToml extracts real staging D1 binding from src/api/wrangler.toml', async () => {
  const toml = await readFile(resolve(REPO_ROOT, 'src/api/wrangler.toml'), 'utf8')
  const bindings = parseStagingD1BindingFromWranglerToml(toml)
  assert.ok(bindings.length >= 1)
  assert.equal(bindings[0].database_name, EXPECTED_STAGING_D1_NAME)
  assert.equal(bindings[0].database_id, EXPECTED_STAGING_D1_ID)
})

test('host safety and HMAC domain isolation separate lt_scale_* from lt_u_*', () => {
  const seed = 'unit-test-shared-seed-123456'
  const secret = 'unit-test-auth-secret-abcdef'

  const routeBenchToken = deriveRouteBenchSessionToken(seed, 0)
  const broadcastLoadtestToken = deriveStaticSessionToken(seed, 0)
  assert.notEqual(routeBenchToken, broadcastLoadtestToken)

  const stagingAccounts = buildRouteBenchAccounts({
    baseUrl: 'https://staging.alook.ai',
    count: 3,
    sessionSeed: seed,
    betterAuthSecret: secret,
  })
  assert.equal(stagingAccounts[0].userId, 'lt_scale_u_0001')
  assert.equal(stagingAccounts[0].sessionId, 'lt_scale_s_0001')
  assert.ok(stagingAccounts[0].cookie.startsWith('__Secure-better-auth.session_token='))

  const localAccounts = buildRouteBenchAccounts({
    baseUrl: 'http://localhost:3000',
    count: 2,
    sessionSeed: seed,
    betterAuthSecret: secret,
  })
  assert.ok(localAccounts[0].cookie.startsWith('better-auth.session_token='))

  // Refuse prod / non-staging origins
  for (const badUrl of [
    'https://alook.ai',
    'https://www.alook.ai',
    'https://api.alook.ai',
    'http://staging.alook.ai',
    'https://example.com',
  ]) {
    assert.throws(
      () => buildRouteBenchAccounts({ baseUrl: badUrl, count: 2, sessionSeed: seed, betterAuthSecret: secret }),
      /Refusing|TLS|Unsupported/i,
    )
  }

  // Staging auth config must NOT fall back to local BETTER_AUTH_SECRET
  assert.throws(
    () => resolveRouteBenchAuthConfig({}, { LOADTEST_SESSION_SEED: seed, BETTER_AUTH_SECRET: secret }, { target: 'staging' }),
    /STAGING_BETTER_AUTH_SECRET/,
  )
  const localAuth = resolveRouteBenchAuthConfig({}, { LOADTEST_SESSION_SEED: seed, BETTER_AUTH_SECRET: secret }, { target: 'local' })
  assert.equal(localAuth.betterAuthSecret, secret)
})

test('prefix guard rejects non-lt_scale_* IDs and teardown SQL exclusively uses GLOB lt_scale_*', () => {
  assert.throws(() => assertScalePrefixId('lt_u_0001', 'userId'), /Refusing non-lt_scale_\*/i)
  assert.throws(() => assertScalePrefixId('lt_scale_u_0001; DROP TABLE user', 'userId'), /Invalid characters/i)

  const teardown = buildRouteBenchTeardownChunks({ channelIds: ['lt_scale_ch_t_0001_0001', 'lt_scale_dm_0001'] })
  const allTeardownSql = teardown.chunks.join('\n')
  const verifySql = buildTeardownVerifySql()

  assert.ok(allTeardownSql.includes("GLOB 'lt_scale_*'"))
  assert.ok(verifySql.includes("GLOB 'lt_scale_*'"))
  assert.equal(/\bLIKE\b/i.test(allTeardownSql), false, 'Teardown SQL must NEVER use LIKE')
  assert.equal(/\bLIKE\b/i.test(verifySql), false, 'Teardown verification SQL must NEVER use LIKE')
  for (const { table } of TEARDOWN_VERIFY_TABLES) {
    assert.ok(verifySql.includes(`"${table}"`), `Verify SQL missing table ${table}`)
  }
})

test('full scale preset matches deep topology and dry-run chunks stay <= 64 KB per statement', async () => {
  const topology = buildScaleTopology('full')
  assert.equal(topology.summaryCounts.servers, 250)
  assert.equal(topology.summaryCounts.hotServerChannels, 100)
  assert.equal(topology.summaryCounts.hotForumPosts, 250)
  assert.equal(topology.summaryCounts.forumPosts, 250 + 4 * 25 + 5)
  assert.equal(topology.summaryCounts.dms, 20)
  assert.equal(topology.summaryCounts.textThreads, 10)
  assert.equal(topology.preset.hotMessagesPerTarget, 1000)

  const dryRunSeed = await seedRouteBench({ target: 'staging', scale: 'full', dryRun: true, repoRoot: REPO_ROOT })
  assert.equal(dryRunSeed.dryRun, true)
  assert.equal(dryRunSeed.databaseName, EXPECTED_STAGING_D1_NAME)
  assert.equal(dryRunSeed.databaseId, EXPECTED_STAGING_D1_ID)
  assert.ok(dryRunSeed.chunks > 1)
  assert.ok(dryRunSeed.maxStatementBytes > 0 && dryRunSeed.maxStatementBytes <= MAX_SQL_STATEMENT_BYTES)

  const dryRunTeardown = await teardownRouteBench({ target: 'staging', dryRun: true, repoRoot: REPO_ROOT })
  assert.equal(dryRunTeardown.dryRun, true)
  assert.equal(dryRunTeardown.databaseName, EXPECTED_STAGING_D1_NAME)
  assert.ok(dryRunTeardown.chunks >= 1)
})

test('seed and GLOB teardown execute cleanly against real SQLite with all migrations while preserving unrelated rows', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')

  const migrationFiles = (await readdir(MIGRATIONS_DIR))
    .filter(name => /^\d{4}_.+\.sql$/.test(name))
    .sort()
  assert.ok(migrationFiles.length >= 160, `Expected >= 160 migrations, found ${migrationFiles.length}`)
  for (const file of migrationFiles) {
    const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf8')
    db.exec(sql)
  }

  // Insert unrelated non-lt_scale_* rows (including tricky underscore collision ltXscale_*)
  const now = '2026-06-01T00:00:00.000Z'
  db.exec(`
    INSERT INTO "user" ("id", "name", "email", "emailVerified", "avatarVersion", "createdAt", "updatedAt", "isBot", "discriminator") VALUES
      ('ltXscale_u_keep', 'keep-user', 'keep@example.test', 1, 0, '${now}', '${now}', 0, '0001'),
      ('lt_u_0001', 'broadcast-user', 'loadtest-0001@staging.alook.invalid', 1, 0, '${now}', '${now}', 0, '1000');
    INSERT INTO "community_server" ("id", "name", "discriminator", "description", "official", "owner_id", "created_at") VALUES
      ('ltXscale_srv_keep', 'keep-server', '0001', 'must survive', 0, 'ltXscale_u_keep', '${now}');
    INSERT INTO "community_channel" ("id", "server_id", "name", "type", "created_at") VALUES
      ('ltXscale_ch_keep', 'ltXscale_srv_keep', 'general', 'text', '${now}');
    INSERT INTO "community_message" ("id", "author_id", "content", "type", "created_at", "channel_id", "seq") VALUES
      ('ltXscale_msg_keep', 'ltXscale_u_keep', 'must survive teardown', 'default', '${now}', 'ltXscale_ch_keep', 1);
  `)

  const topology = buildScaleTopology('small')
  const accounts = buildRouteBenchAccounts({
    baseUrl: 'http://localhost:3000',
    count: topology.users.length,
    sessionSeed: 'sqlite-integration-seed-1234',
    betterAuthSecret: 'sqlite-integration-secret-5678',
  })

  const packedSeed = buildRouteBenchSeedChunks({ topology, accounts, nowIso: now })
  assert.ok(packedSeed.maxStatementBytes <= MAX_SQL_STATEMENT_BYTES)
  for (const chunk of packedSeed.chunks) {
    assert.ok(Buffer.byteLength(chunk, 'utf8') <= MAX_SQL_CHUNK_FILE_BYTES)
    db.exec(chunk)
  }
  // Idempotent re-seed must succeed cleanly
  for (const chunk of packedSeed.chunks) {
    db.exec(chunk)
  }

  // Verify trigger-maintained forum post count populated accurately
  const hotForumId = topology.hotTargets.forum[0].forumId
  const forumCountRow = db.prepare('SELECT unarchived_count FROM community_forum_post_count WHERE channel_id = ?').get(hotForumId)
  assert.equal(forumCountRow.unarchived_count, topology.preset.hotForumPosts)

  // Verify seeded row counts
  const serverCount = db.prepare("SELECT COUNT(*) AS n FROM community_server WHERE id GLOB 'lt_scale_*'").get().n
  assert.equal(serverCount, topology.summaryCounts.servers)

  // Run teardown using production TEARDOWN_CHANNEL_DISCOVERY_SQL and assert child-before-parent order
  const discoveredRows = db.prepare(TEARDOWN_CHANNEL_DISCOVERY_SQL).all()
  const scaleChannels = discoveredRows.map(r => r.id)
  const parentById = new Map(
    db.prepare("SELECT id, parent_channel_id FROM community_channel WHERE id GLOB 'lt_scale_*'").all()
      .map(r => [r.id, r.parent_channel_id]),
  )
  let seenTopLevel = false
  let childCount = 0
  let topLevelCount = 0
  for (const id of scaleChannels) {
    const isTopLevel = parentById.get(id) === null
    if (isTopLevel) {
      seenTopLevel = true
      topLevelCount++
    } else {
      assert.equal(seenTopLevel, false, `Child thread channel ${id} must precede parent/top-level channels in teardown discovery`)
      childCount++
    }
  }
  assert.ok(childCount > 0 && topLevelCount > 0, 'Expected both child and top-level channels in scale dataset')

  const packedTeardown = buildRouteBenchTeardownChunks({ channelIds: scaleChannels })
  for (const chunk of packedTeardown.chunks) {
    db.exec(chunk)
  }

  // Verify 0 remaining lt_scale_* rows across all 13 tables
  const verifyRow = db.prepare(buildTeardownVerifySql()).get()
  for (const { table } of TEARDOWN_VERIFY_TABLES) {
    assert.equal(verifyRow[table], 0, `Expected 0 remaining rows in ${table}, got ${verifyRow[table]}`)
  }

  // Verify unrelated rows (including ltXscale_* which LIKE 'lt_scale_%' would have destroyed!) survived intact
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user WHERE id = 'ltXscale_u_keep'").get().n, 1)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user WHERE id = 'lt_u_0001'").get().n, 1)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM community_server WHERE id = 'ltXscale_srv_keep'").get().n, 1)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM community_message WHERE id = 'ltXscale_msg_keep'").get().n, 1)

  db.close()
})

test('CLI bounds and route allowlist validation reject invalid values', () => {
  assert.deepEqual(parseRouteList('all'), [...ROUTE_TYPES])
  assert.deepEqual(parseRouteList('server,dm,thread'), ['server', 'dm', 'thread'])
  assert.throws(() => parseRouteList('unknown'), /Unknown route type/i)
  assert.throws(() => parseRouteList('all,server'), /Cannot combine/i)

  assert.throws(() => validateRouteBenchRunOptions({ scale: 'huge' }), /Invalid --scale/i)
  assert.throws(() => validateRouteBenchRunOptions({ scale: 'small', coldSamples: 0 }), /--cold-samples/i)
  assert.throws(() => validateRouteBenchRunOptions({ scale: 'small', coldSamples: 21 }), /--cold-samples/i)
  assert.throws(() => validateRouteBenchRunOptions({ scale: 'small', warmSamples: 51 }), /--warm-samples/i)
  assert.throws(() => validateRouteBenchRunOptions({ scale: 'small', timeoutMs: 1000 }), /--timeout-ms/i)
  assert.throws(() => validateRouteBenchRunOptions({ scale: 'small', timeoutMs: 200000 }), /--timeout-ms/i)

  const parsed = parseRouteBenchRunArgs([
    '--base-url', 'http://localhost:3000',
    '--scale', 'small',
    '--routes', 'text,forum',
    '--cold-samples', '2',
    '--warm-samples', '4',
    '--timeout-ms', '15000',
  ])
  assert.equal(parsed.scale, 'small')
  assert.deepEqual(parsed.routes, ['text', 'forum'])
  assert.equal(parsed.coldSamples, 2)
  assert.equal(parsed.warmSamples, 4)
  assert.equal(parsed.timeoutMs, 15000)
})

test('Event Timing and LoAF filters drop pre-click warm-up entries strictly by startTime >= clickTs', () => {
  const clickTs = 1000
  const events = [
    { startTime: 400, duration: 240, name: 'click', interactionId: 10 },
    { startTime: 999.9, duration: 180, name: 'pointerup', interactionId: 11 },
    { startTime: 1000, duration: 16, name: 'pointerdown', interactionId: 12 },
    { startTime: 1012, duration: 32, name: 'click', interactionId: 12 },
  ]
  const loafs = [
    { startTime: 500, duration: 300, blockingDuration: 250 },
    { startTime: 999.5, duration: 120, blockingDuration: 70 },
    { startTime: 1005, duration: 64, blockingDuration: 14 },
    { startTime: 1090, duration: 52, blockingDuration: 2 },
  ]

  assert.equal(filterEntriesSince(events, clickTs).length, 2)
  assert.equal(extractInpMs(events, clickTs), 32)
  assert.deepEqual(extractLoafSummary(loafs, clickTs), { count: 2, maxMs: 64, blockingMs: 16 })
})

test('attachNetworkTracker excludes pre-click in-flight requests using CDP MonotonicTime epoch', () => {
  const cdp = new EventEmitter()
  const tracker = attachNetworkTracker(cdp)

  // Pre-click setup request started at 2893394.10s (still in-flight when reset fires)
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'req-pre-click',
    request: { url: 'http://localhost:3000/api/community/servers', method: 'GET' },
    timestamp: 2893394.10,
  })

  // Reset window at CDP Performance.getMetrics Timestamp = 2893394.37s
  tracker.reset(2893394.37)

  // Pre-click request completes AFTER reset — must be excluded
  cdp.emit('Network.responseReceived', {
    requestId: 'req-pre-click',
    response: { status: 200, timing: { sendEnd: 1.0, receiveHeadersStart: 25.0 } },
    timestamp: 2893394.40,
  })

  // Post-click request started at 2893394.38s — must be captured
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'req-post-click',
    request: { url: 'http://localhost:3000/api/community/channels/lt_scale_ch_t_0001_0002/messages?entry=1', method: 'GET' },
    timestamp: 2893394.38,
  })
  cdp.emit('Network.responseReceived', {
    requestId: 'req-post-click',
    response: { status: 200, timing: { sendEnd: 2.5, receiveHeadersStart: 16.5 } },
    timestamp: 2893394.41,
  })

  // Static /_next/static/ chunks are now captured with category='static', while unrelated URLs (e.g. /favicon.ico) are ignored
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'req-asset',
    request: { url: 'http://localhost:3000/_next/static/chunk.js', method: 'GET' },
    timestamp: 2893394.39,
  })
  cdp.emit('Network.responseReceived', {
    requestId: 'req-asset',
    response: { status: 200, timing: { sendEnd: 0.5, receiveHeadersStart: 3.0 } },
    timestamp: 2893394.40,
  })
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'req-favicon',
    request: { url: 'http://localhost:3000/favicon.ico', method: 'GET' },
    timestamp: 2893394.395,
  })
  cdp.emit('Network.responseReceived', {
    requestId: 'req-favicon',
    response: { status: 200, timing: { sendEnd: 0.5, receiveHeadersStart: 1.5 } },
    timestamp: 2893394.405,
  })

  const drained = tracker.drain()
  assert.equal(drained.length, 2)
  assert.equal(drained[0].path, '/api/community/channels/lt_scale_ch_t_0001_0002/messages?entry=1')
  assert.equal(drained[0].category, 'api')
  assert.equal(drained[0].ttfbMs, 14)
  assert.equal(drained[1].path, '/_next/static/chunk.js')
  assert.equal(drained[1].category, 'static')

  tracker.detach()
})

test('planRouteBenchTargetSequence restricts warm switches to targets hydrated in the active context', () => {
  const targets = ['t0', 't1', 't2', 't3', 't4']

  // coldSamples = 1 must NOT send warm samples to unvisited t1
  const singleCold = planRouteBenchTargetSequence({ targets, coldSamples: 1, warmSamples: 4 })
  assert.deepEqual(singleCold.hydratedIndices, [0])
  assert.deepEqual(singleCold.warmPlan.map(s => s.target), ['t0', 't0', 't0', 't0'])

  // coldSamples = 3 (< targets.length) cycles warm across only [t0, t1, t2]
  const partialCold = planRouteBenchTargetSequence({ targets, coldSamples: 3, warmSamples: 5 })
  assert.deepEqual(partialCold.hydratedIndices, [0, 1, 2])
  assert.deepEqual(partialCold.warmPlan.map(s => s.target), ['t0', 't1', 't2', 't0', 't1'])

  // coldSamples = 7 (> targets.length = 5) recycles at index 5, leaving only [t0, t1] hydrated
  const recycledCold = planRouteBenchTargetSequence({ targets, coldSamples: 7, warmSamples: 4 })
  assert.equal(recycledCold.coldPlan[5].recycleContext, true)
  assert.deepEqual(recycledCold.hydratedIndices, [0, 1])
  assert.deepEqual(recycledCold.warmPlan.map(s => s.target), ['t0', 't1', 't0', 't1'])
})

test('report aggregation computes accurate P50/P95 and blocks any secret/cookie/token leak', async () => {
  const seed = 'secret-session-seed-should-never-leak-999'
  const authSecret = 'secret-better-auth-key-should-never-leak-888'
  const accounts = buildRouteBenchAccounts({
    baseUrl: 'https://staging.alook.ai',
    count: 2,
    sessionSeed: seed,
    betterAuthSecret: authSecret,
  })
  const secretValues = collectSecretRedactionValues({ sessionSeed: seed, betterAuthSecret: authSecret, accounts })

  assert.throws(() => assertNoSecretLeak(`leaked ${seed}`, secretValues, 'test'), /Secret leak detected/i)
  assert.throws(() => assertNoSecretLeak(`leaked ${authSecret}`, secretValues, 'test'), /Secret leak detected/i)
  assert.throws(() => assertNoSecretLeak(`leaked ${accounts[0].token}`, secretValues, 'test'), /Secret leak detected/i)
  assert.throws(() => assertNoSecretLeak(`Cookie: ${accounts[0].cookie}`, secretValues, 'test'), /Secret leak detected/i)

  const outDir = await mkdtemp(join(os.tmpdir(), 'alook-route-bench-report-'))
  try {
    const fakeSamples = [10, 20, 30, 40, 100].map((v, idx) => ({
      ok: true,
      routeType: 'text',
      mode: 'cold',
      sampleIndex: idx,
      targetId: `lt_scale_ch_t_0001_000${idx + 2}`,
      apiTtfbMaxMs: v,
      apiRequests: [{ method: 'GET', path: '/api/community/channels/x/messages?entry=1', status: 200, ttfbMs: v }],
      clickToPaintMs: v * 1.2,
      inpMs: v * 0.5,
      loafCount: 1,
      loafMaxMs: v + 10,
      loafBlockingMs: Math.max(0, v - 40),
      clickToInteractiveMs: v * 2,
      beforeMetrics: { jsHeapUsedMb: 40, domNodes: 1200, cdpNodes: 2000 },
      afterMetrics: { jsHeapUsedMb: 42 + idx, domNodes: 1250 + idx * 10, cdpNodes: 2100 + idx * 20 },
      heapDeltaMb: 2 + idx,
      domNodesDelta: 50 + idx * 10,
    }))

    const { report, summaryMd } = await runRouteBench(
      {
        baseUrl: 'https://staging.alook.ai',
        scale: 'small',
        routes: 'text',
        coldSamples: 5,
        warmSamples: 1,
        sessionSeed: seed,
        authSecret,
        outDir,
      },
      {
        verifySession: async () => {},
        verifyFixture: async () => ({ serverCount: 15 }),
        executeBrowserProbe: async () => ({
          browserVersion: 'test-chromium',
          pageErrors: 0,
          samples: fakeSamples,
          peaks: {
            peakJsHeapUsedMb: 46,
            peakDomNodes: 1290,
            peakCdpNodes: 2180,
            initialJsHeapUsedMb: 40,
            finalJsHeapUsedMb: 46,
            initialDomNodes: 1200,
            finalDomNodes: 1290,
          },
        }),
      },
    )

    assert.equal(report.byRouteAndMode.text.cold.apiTtfbMs.p50, 30)
    assert.equal(report.byRouteAndMode.text.cold.apiTtfbMs.p95, 100)
    assert.equal(report.byRouteAndMode.text.cold.clickToInteractiveMs.p50, 60)
    assert.equal(report.byRouteAndMode.text.cold.clickToInteractiveMs.p95, 200)
    assert.equal(report.resources.peakJsHeapUsedMb, 46)
    assert.equal(report.resources.peakDomNodes, 1290)

    const reportDisk = await readFile(join(outDir, 'report.json'), 'utf8')
    const summaryDisk = await readFile(join(outDir, 'summary.md'), 'utf8')
    assertNoSecretLeak(reportDisk, secretValues, 'report.json')
    assertNoSecretLeak(summaryDisk, secretValues, 'summary.md')
    assert.ok(summaryMd.includes('| `text` | cold | 5/5 | 30.0 / 100.0 |'))

    // Verify summarizeRouteBench + routeBenchMarkdown direct purity
    const pureSummary = summarizeRouteBench({
      metadata: {
        runId: 'pure-run',
        startedAt: '2026-06-01T00:00:00.000Z',
        finishedAt: '2026-06-01T00:00:05.000Z',
        elapsedMs: 5000,
        config: { baseUrl: 'http://localhost:3000', scale: 'small', routes: ['text'] },
        dataset: { servers: 15, hotServerChannels: 18, hotForumPosts: 25, channelsAndPostsTotal: 95, dms: 8, textThreads: 6, hotMessagesPerTarget: 80 },
        runner: { node: process.version },
      },
      samples: fakeSamples,
    })
    assert.ok(routeBenchMarkdown(pureSummary).includes('High-Cardinality Route-Switch Benchmark'))
  } finally {
    await rm(outDir, { recursive: true, force: true })
  }
})

function createVirtualizedFakePage({
  containerTestId = 'community-channel-sidebar-scroll',
  wrapInOuterTestId = null,
  clientHeight = 400,
  scrollHeight = 4000,
  initialScrollTop = 0,
  items = [],
  onScrollHook = null,
}) {
  class FakeHTMLElement {
    constructor({ attrs = {}, style = {}, clientHeight: ch = 0, scrollHeight: sh = 0, rect = { x: 0, y: 0, width: 240, height: 36 } } = {}) {
      this.attrs = { ...attrs }
      this.style = { display: 'block', visibility: 'visible', overflowY: 'visible', ...style }
      this.clientHeight = ch
      this.scrollHeight = sh
      this._scrollTop = 0
      this._rect = rect
      this.parent = null
      this.children = []
    }
    appendChild(child) {
      child.parent = this
      this.children.push(child)
      return child
    }
    get scrollTop() {
      return this._scrollTop
    }
    set scrollTop(value) {
      const maxTop = Math.max(0, this.scrollHeight - this.clientHeight)
      const clamped = Math.max(0, Math.min(maxTop, Number(value) || 0))
      this._scrollTop = clamped
      onScrollHook?.(this)
      syncMountedItems()
    }
    getAttribute(name) {
      return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null
    }
    matches(selector) {
      if (selector === '*') return true
      const attrMatch = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/)
      if (attrMatch) {
        const [, key, val] = attrMatch
        if (!Object.hasOwn(this.attrs, key)) return false
        return val === undefined ? true : this.attrs[key] === val
      }
      return false
    }
    closest(selectorList) {
      const selectors = selectorList.split(',').map(s => s.trim()).filter(Boolean)
      let cur = this
      while (cur) {
        if (selectors.some(sel => cur.matches(sel))) return cur
        cur = cur.parent
      }
      return null
    }
    getClientRects() {
      if (this.style.display === 'none' || this.style.visibility === 'hidden') return []
      return [this._rect]
    }
    querySelectorAll(selector) {
      const results = []
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) results.push(child)
          walk(child)
        }
      }
      walk(this)
      return results
    }
  }

  const root = new FakeHTMLElement({ attrs: { id: 'root' } })
  const viewport = new FakeHTMLElement({
    attrs: wrapInOuterTestId
      ? { 'data-slot': 'scroll-area-viewport' }
      : { 'data-testid': containerTestId, 'data-slot': 'scroll-area-viewport' },
    style: { overflowY: 'auto' },
    clientHeight,
    scrollHeight,
    rect: { x: 0, y: 0, width: 260, height: clientHeight },
  })
  const spacer = new FakeHTMLElement({
    attrs: { id: 'spacer' },
    clientHeight: scrollHeight,
    scrollHeight,
  })
  viewport.appendChild(spacer)

  if (wrapInOuterTestId) {
    const outer = new FakeHTMLElement({
      attrs: { 'data-testid': wrapInOuterTestId },
      style: { overflowY: 'hidden' },
      clientHeight,
      scrollHeight: clientHeight,
      rect: { x: 0, y: 0, width: 260, height: clientHeight },
    })
    outer.appendChild(viewport)
    root.appendChild(outer)
  } else {
    root.appendChild(viewport)
  }

  const syncMountedItems = () => {
    spacer.children = []
    for (const item of items) {
      if (item.isMounted(viewport.scrollTop, viewport.clientHeight)) {
        const el = new FakeHTMLElement({
          attrs: { 'data-testid': item.testId },
          rect: { x: 8, y: item.y - viewport.scrollTop, width: 240, height: 36 },
        })
        spacer.appendChild(el)
      }
    }
  }

  viewport._scrollTop = initialScrollTop
  syncMountedItems()

  const domSandbox = {
    HTMLElement: FakeHTMLElement,
    document: {
      querySelectorAll: (selector) => root.querySelectorAll(selector),
    },
    getComputedStyle: (el) => el.style,
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0),
  }

  const runInDom = (fn, arg) => {
    const compiled = vm.runInNewContext(`(${fn.toString()})`, domSandbox)
    return compiled(arg)
  }

  const makeLocator = (selector) => {
    const find = () => root.querySelectorAll(selector)
    const loc = {
      first: () => loc,
      count: async () => find().length,
      isVisible: async () => {
        const el = find()[0]
        if (!el) return false
        return !el.closest('[hidden], [inert], [aria-hidden="true"]') && el.getClientRects().length > 0
      },
      scrollIntoViewIfNeeded: async () => {
        const el = find()[0]
        if (!el) throw new Error(`Element not mounted: ${selector}`)
      },
      boundingBox: async () => {
        const el = find()[0]
        return el ? { ...el._rect } : null
      },
    }
    return loc
  }

  return {
    viewport,
    page: {
      locator: (selector) => makeLocator(selector),
      evaluate: async (fn, arg) => runInDom(fn, arg),
      waitForFunction: async (fn, arg, { timeout = 5000 } = {}) => {
        const deadline = Date.now() + timeout
        while (Date.now() < deadline) {
          if (await runInDom(fn, arg)) return
          await new Promise(r => setTimeout(r, 10))
        }
        throw new Error(`waitForFunction timed out after ${timeout}ms`)
      },
    },
  }
}

test('scrollVirtualizedListToTarget scans virtualized lists forward, resets scrollTop=0 for earlier targets, resolves inner viewport, and reports diagnostics on timeout', async () => {
  assert.equal(
    messageScrollerSelector('lt_scale_ch_t_0001_0001'),
    '[data-slot="community-conversation-surface"][data-channel-id="lt_scale_ch_t_0001_0001"] [data-testid="community-message-scroller"]',
  )

  const lateSelector = '[data-testid="community-channel-row-lt_scale_ch_f_0001_0001"]'
  const earlySelector = '[data-testid="community-channel-row-lt_scale_ch_t_0001_0001"]'

  const { page, viewport } = createVirtualizedFakePage({
    containerTestId: 'community-channel-sidebar-scroll',
    clientHeight: 400,
    scrollHeight: 4000,
    initialScrollTop: 0,
    items: [
      {
        testId: 'community-channel-row-lt_scale_ch_t_0001_0001',
        y: 40,
        isMounted: (top) => top <= 200,
      },
      {
        testId: 'community-channel-row-lt_scale_ch_f_0001_0001',
        y: 2600,
        isMounted: (top) => top >= 2400 && top <= 3100,
      },
    ],
  })

  // 1. Late target ONLY mounts when scrollTop >= 2400; forward scan mounts and reveals it.
  assert.equal(await page.locator(lateSelector).count(), 0)
  const forwardRes = await scrollVirtualizedListToTarget(page, {
    containerSelector: VIRTUAL_SCROLL_CONTAINERS.channelSidebar,
    targetSelector: lateSelector,
    timeoutMs: 3000,
  })
  assert.equal(forwardRes.found, true)
  assert.equal(forwardRes.fastPath, false)
  assert.ok(forwardRes.steps > 0)
  assert.ok(viewport.scrollTop >= 2400)
  assert.equal(await page.locator(lateSelector).count(), 1)
  assert.equal(await page.locator(lateSelector).isVisible(), true)

  // 2. Fast path finds already-mounted visible target immediately without full rescan.
  const fastRes = await scrollVirtualizedListToTarget(page, {
    containerSelector: VIRTUAL_SCROLL_CONTAINERS.channelSidebar,
    targetSelector: lateSelector,
    timeoutMs: 3000,
  })
  assert.equal(fastRes.found, true)
  assert.equal(fastRes.fastPath, true)
  assert.equal(fastRes.passes, 0)
  assert.equal(fastRes.steps, 0)

  // 3. Starting at scrollTop=3000 (where early target is unmounted), reset to scrollTop=0 finds it.
  viewport.scrollTop = 3000
  assert.equal(await page.locator(earlySelector).count(), 0)
  const resetRes = await scrollVirtualizedListToTarget(page, {
    containerSelector: VIRTUAL_SCROLL_CONTAINERS.channelSidebar,
    targetSelector: earlySelector,
    timeoutMs: 3000,
  })
  assert.equal(resetRes.found, true)
  assert.equal(resetRes.fastPath, false)
  assert.equal(viewport.scrollTop, 0)
  assert.equal(await page.locator(earlySelector).count(), 1)
  assert.equal(await page.locator(earlySelector).isVisible(), true)

  // 4. Wrapper container resolves inner [data-slot="scroll-area-viewport"] automatically.
  const nested = createVirtualizedFakePage({
    wrapInOuterTestId: 'wrapper-scroll',
    clientHeight: 300,
    scrollHeight: 3000,
    initialScrollTop: 0,
    items: [
      {
        testId: 'nested-target-row',
        y: 2000,
        isMounted: (top) => top >= 1800,
      },
    ],
  })
  const nestedSelector = '[data-testid="nested-target-row"]'
  assert.equal(await nested.page.locator(nestedSelector).count(), 0)
  const nestedRes = await scrollVirtualizedListToTarget(nested.page, {
    containerSelector: '[data-testid="wrapper-scroll"]',
    targetSelector: nestedSelector,
    timeoutMs: 3000,
  })
  assert.equal(nestedRes.found, true)
  assert.equal(await nested.page.locator(nestedSelector).isVisible(), true)

  // 5. Missing target throws a crisp diagnostic error with viewport geometry & pass count.
  await assert.rejects(
    () => scrollVirtualizedListToTarget(page, {
      containerSelector: VIRTUAL_SCROLL_CONTAINERS.channelSidebar,
      targetSelector: '[data-testid="community-channel-row-missing-target"]',
      timeoutMs: 350,
    }),
    (err) => {
      assert.match(err.message, /timed out/i)
      assert.match(err.message, /community-channel-sidebar-scroll/)
      assert.match(err.message, /community-channel-row-missing-target/)
      assert.match(err.message, /scrollHeight=4000/)
      assert.match(err.message, /clientHeight=400/)
      assert.match(err.message, /scrollTop=\d+/)
      assert.match(err.message, /passes=\d+/)
      return true
    },
  )
})

test('runRouteBench writes partial report.json and summary.md in try/finally on mid-run failure and still rejects', async () => {
  const seed = 'partial-report-seed-must-never-leak-777'
  const authSecret = 'partial-report-auth-secret-must-never-leak-666'
  const accounts = buildRouteBenchAccounts({
    baseUrl: 'https://staging.alook.ai',
    count: 2,
    sessionSeed: seed,
    betterAuthSecret: authSecret,
  })
  const secretValues = collectSecretRedactionValues({ sessionSeed: seed, betterAuthSecret: authSecret, accounts })

  const outDir = await mkdtemp(join(os.tmpdir(), 'alook-route-bench-partial-'))
  try {
    const partialSamples = [18, 26].map((v, idx) => ({
      ok: true,
      routeType: 'text',
      mode: 'cold',
      sampleIndex: idx,
      targetId: `lt_scale_ch_t_0001_000${idx + 2}`,
      apiTtfbMaxMs: v,
      apiRequests: [{ method: 'GET', path: '/api/community/channels/x/messages?entry=1', status: 200, ttfbMs: v }],
      clickToPaintMs: v * 1.1,
      inpMs: 12,
      loafCount: 0,
      loafMaxMs: 0,
      loafBlockingMs: 0,
      clickToInteractiveMs: v * 1.8,
      beforeMetrics: { jsHeapUsedMb: 38, domNodes: 1100, cdpNodes: 1900 },
      afterMetrics: { jsHeapUsedMb: 40 + idx, domNodes: 1150 + idx * 10, cdpNodes: 1950 + idx * 10 },
      heapDeltaMb: 2 + idx,
      domNodesDelta: 50 + idx * 10,
    }))

    await assert.rejects(
      () => runRouteBench(
        {
          baseUrl: 'https://staging.alook.ai',
          scale: 'small',
          routes: 'text,forum',
          coldSamples: 2,
          warmSamples: 1,
          sessionSeed: seed,
          authSecret,
          outDir,
        },
        {
          verifySession: async () => {},
          verifyFixture: async () => ({ serverCount: 15 }),
          executeBrowserProbe: async ({ onSample, onState }) => {
            onState?.({
              browserVersion: 'test-chromium',
              pageErrors: 0,
              phase: 'route-sample',
              routeType: 'text',
              mode: 'cold',
              sampleIndex: 0,
              targetId: partialSamples[0].targetId,
              peaks: {
                peakJsHeapUsedMb: 41,
                peakDomNodes: 1160,
                peakCdpNodes: 1960,
                initialJsHeapUsedMb: 38,
                finalJsHeapUsedMb: 41,
                initialDomNodes: 1100,
                finalDomNodes: 1160,
              },
            })
            for (const s of partialSamples) onSample?.(s)
            onState?.({
              phase: 'route-sample',
              routeType: 'forum',
              mode: 'cold',
              sampleIndex: 0,
              targetId: 'lt_scale_ch_f_0001_0001',
            })
            throw new Error('scrollVirtualizedListToTarget timed out after 30000ms: target="community-channel-row-lt_scale_ch_f_0001_0001"')
          },
        },
      ),
      /scrollVirtualizedListToTarget timed out/i,
    )

    const reportDisk = await readFile(join(outDir, 'report.json'), 'utf8')
    const summaryDisk = await readFile(join(outDir, 'summary.md'), 'utf8')
    const metadataDisk = await readFile(join(outDir, 'metadata.json'), 'utf8')
    const samplesDisk = await readFile(join(outDir, 'samples.jsonl'), 'utf8')

    assertNoSecretLeak(reportDisk, secretValues, 'report.json')
    assertNoSecretLeak(summaryDisk, secretValues, 'summary.md')
    assertNoSecretLeak(metadataDisk, secretValues, 'metadata.json')
    assertNoSecretLeak(samplesDisk, secretValues, 'samples.jsonl')

    const parsedReport = JSON.parse(reportDisk)
    assert.equal(parsedReport.status, 'failed')
    assert.equal(parsedReport.completedSamples, 2)
    assert.equal(parsedReport.expectedSamples, 6)
    assert.equal(parsedReport.totals.attempted, 2)
    assert.equal(parsedReport.totals.succeeded, 2)
    assert.equal(parsedReport.failedAt?.phase, 'route-sample')
    assert.equal(parsedReport.failedAt?.routeType, 'forum')
    assert.equal(parsedReport.failedAt?.targetId, 'lt_scale_ch_f_0001_0001')
    assert.match(parsedReport.error, /scrollVirtualizedListToTarget timed out/i)
    assert.equal(parsedReport.byRouteAndMode.text.cold.succeeded, 2)
    assert.equal(parsedReport.byRouteAndMode.forum.cold.attempted, 0)

    assert.match(summaryDisk, /Status: FAILED/)
    assert.match(summaryDisk, /Completed 2\/6 samples/)
    assert.match(summaryDisk, /route=forum/)
    assert.match(summaryDisk, /\| `text` \| cold \| 2\/2 \|/)
  } finally {
    await rm(outDir, { recursive: true, force: true })
  }

  // Secret leak in mid-run failure error string MUST be rejected by assertNoSecretLeak and NOT persisted.
  const leakDir = await mkdtemp(join(os.tmpdir(), 'alook-route-bench-leak-'))
  try {
    await assert.rejects(
      () => runRouteBench(
        {
          baseUrl: 'https://staging.alook.ai',
          scale: 'small',
          routes: 'text',
          coldSamples: 1,
          warmSamples: 1,
          sessionSeed: seed,
          authSecret,
          outDir: leakDir,
        },
        {
          verifySession: async () => {},
          verifyFixture: async () => ({ serverCount: 15 }),
          executeBrowserProbe: async () => {
            throw new Error(`Probe aborted with leaked auth token: ${authSecret}`)
          },
        },
      ),
      /Secret leak detected/i,
    )

    const writtenFiles = await readdir(leakDir)
    assert.equal(writtenFiles.includes('report.json'), false, 'Leaked report.json must never be written to disk')
    assert.equal(writtenFiles.includes('summary.md'), false, 'Leaked summary.md must never be written to disk')
  } finally {
    await rm(leakDir, { recursive: true, force: true })
  }
})

test('CLI flags default cpuProfile to true, support --no-cpu-profile opt-out, and reject contradictions', () => {
  const defaultOpts = parseRouteBenchRunArgs(['--scale', 'small'])
  assert.equal(defaultOpts.cpuProfile, true)

  const optOut = parseRouteBenchRunArgs(['--scale', 'small', '--no-cpu-profile'])
  assert.equal(optOut.cpuProfile, false)

  const explicitFalse = parseRouteBenchRunArgs(['--scale', 'small', '--cpu-profile=false'])
  assert.equal(explicitFalse.cpuProfile, false)

  const explicitTrue = parseRouteBenchRunArgs(['--scale', 'small', '--cpu-profile=true'])
  assert.equal(explicitTrue.cpuProfile, true)

  assert.throws(
    () => parseRouteBenchRunArgs(['--scale', 'small', '--cpu-profile=true', '--no-cpu-profile']),
    /Cannot combine --cpu-profile=true with --no-cpu-profile/i,
  )
})

test('W3C Server-Timing parser handles present, absent, malformed, quoted, and secret-bearing headers safely', () => {
  assert.deepEqual(parseServerTimingHeader(null), [])
  assert.deepEqual(parseServerTimingHeader(''), [])
  assert.deepEqual(parseServerTimingHeader('   , ; '), [])

  const longDesc = `queries=7; detail=${'x'.repeat(250)}`
  const header = [
    'total;dur=42.567;desc="edge total"',
    'auth;dur=4.1;desc="session verified; token=super-secret-value-123"',
    'd1;dur=28.4;desc="queries=6, \\"messages\\" read";unexpected=dropme',
    'ws_do;dur=3.25;desc="2 queries"',
    ';dur=99',
    'bad name;dur=12',
    'neg;dur=-5',
    'nan;dur=not-a-number',
    `long;dur=1.2;desc="${longDesc}"`,
  ].join(', ')

  const parsed = parseServerTimingHeader(header)
  assert.equal(parsed.length, 7)

  assert.deepEqual(parsed[0], { name: 'total', durMs: 42.57, desc: 'edge total' })
  assert.equal(parsed[1].name, 'auth')
  assert.equal(parsed[1].durMs, 4.1)
  assert.equal(parsed[1].desc.includes('super-secret-value-123'), false)
  assert.ok(parsed[1].desc.includes('[redacted]'))

  assert.deepEqual(parsed[2], {
    name: 'd1',
    durMs: 28.4,
    desc: 'queries=6, "messages" read',
    queryCount: 6,
  })
  assert.deepEqual(parsed[3], {
    name: 'ws_do',
    durMs: 3.25,
    desc: '2 queries',
    queryCount: 2,
  })
  assert.deepEqual(parsed[4], { name: 'neg', durMs: null, desc: null })
  assert.deepEqual(parsed[5], { name: 'nan', durMs: null, desc: null })
  assert.equal(parsed[6].name, 'long')
  assert.ok(parsed[6].desc.length <= 120)
  assert.ok(parsed[6].desc.endsWith('...'))
  assert.equal(parsed[6].queryCount, 7)

  // Multi-line CDP header concatenation and case-insensitive header lookup
  const fromHeaders = extractServerTimingFromHeaders({
    'Server-Timing': 'total;dur=18.0\nd1;dur=9.5;desc="q=3"',
  })
  assert.equal(fromHeaders.length, 2)
  assert.equal(fromHeaders[0].name, 'total')
  assert.equal(fromHeaders[1].queryCount, 3)

  // ResourceTiming.serverTiming normalization ignores unexpected fields and clamps/sanitizes
  const rtNormalized = normalizeResourceServerTiming([
    { name: 'Total', duration: 22.123, description: 'ok', extraSecretField: 'ignore-me' },
    { name: 'bad name', duration: 5, description: 'dropped' },
    { name: 'd1', duration: -1, description: 'count=2; bearer abcdefgh123456' },
  ])
  assert.equal(rtNormalized.length, 2)
  assert.deepEqual(rtNormalized[0], { name: 'total', durMs: 22.12, desc: 'ok' })
  assert.equal(rtNormalized[1].name, 'd1')
  assert.equal(rtNormalized[1].durMs, null)
  assert.equal(rtNormalized[1].queryCount, 2)
  assert.equal(rtNormalized[1].desc.includes('abcdefgh123456'), false)

  // Track 3 exact W3C Server-Timing token format + d1_max desc secret redaction
  const track3Header = 'total;dur=48.5, auth;dur=3.2, d1;dur=31.4;desc="n=5", d1_max;dur=19.8;desc="SELECT community_message", ws_do;dur=4.1;desc="n=2"'
  const track3Parsed = parseServerTimingHeader(track3Header)
  assert.equal(track3Parsed.length, 5)
  assert.deepEqual(track3Parsed[0], { name: 'total', durMs: 48.5, desc: null })
  assert.deepEqual(track3Parsed[1], { name: 'auth', durMs: 3.2, desc: null })
  assert.deepEqual(track3Parsed[2], { name: 'd1', durMs: 31.4, desc: 'n=5', queryCount: 5 })
  assert.deepEqual(track3Parsed[3], { name: 'd1_max', durMs: 19.8, desc: 'SELECT community_message' })
  assert.deepEqual(track3Parsed[4], { name: 'ws_do', durMs: 4.1, desc: 'n=2', queryCount: 2 })

  const d1MaxWithSecret = parseServerTimingHeader(
    'd1_max;dur=22.4;desc="SELECT messages; token=d1-secret-leak-999; __Secure-better-auth.session_token=abc.def"',
  )
  assert.equal(d1MaxWithSecret.length, 1)
  assert.equal(d1MaxWithSecret[0].name, 'd1_max')
  assert.equal(d1MaxWithSecret[0].durMs, 22.4)
  assert.equal(d1MaxWithSecret[0].desc.includes('d1-secret-leak-999'), false)
  assert.equal(d1MaxWithSecret[0].desc.includes('better-auth.session_token'), false)
  assert.ok(d1MaxWithSecret[0].desc.includes('[redacted]'))

  // Control characters stripped cleanly by non-literal CONTROL_CHARS_RE
  assert.equal(
    sanitizeAttributionText(`ok\u0000\u0007\u001f\u007f\t\r\nclean`),
    'ok clean',
  )
})

test('CDP network tracker, ResourceTiming merge, and API Server-Timing aggregation compute stage breakdown and graceful n/a fallback', () => {
  const cdp = new EventEmitter()
  const tracker = attachNetworkTracker(cdp)
  tracker.reset(1000.0)

  cdp.emit('Network.requestWillBeSent', {
    requestId: 'r1',
    request: {
      url: 'https://staging.alook.ai/api/community/channels/lt_scale_ch_t_0001_0002/messages?entry=1&token=leak-me-12345',
      method: 'GET',
    },
    timestamp: 1000.01,
  })
  cdp.emit('Network.responseReceived', {
    requestId: 'r1',
    response: {
      status: 200,
      timing: { sendEnd: 1.0, receiveHeadersStart: 61.0 },
      headers: {
        'server-timing': 'total;dur=40.0, auth;dur=5.0, d1;dur=30.0;desc="n=4", d1_max;dur=18.5;desc="SELECT community_message", ws_do;dur=2.5;desc="n=2"',
      },
      encodedDataLength: 1024,
    },
    timestamp: 1000.07,
  })
  cdp.emit('Network.loadingFinished', {
    requestId: 'r1',
    timestamp: 1000.085,
    encodedDataLength: 16384,
  })

  // Second request with NO Server-Timing header (must degrade gracefully)
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'r2',
    request: {
      url: 'https://staging.alook.ai/api/community/servers/lt_scale_srv_0001/channels',
      method: 'GET',
    },
    timestamp: 1000.02,
  })
  cdp.emit('Network.responseReceived', {
    requestId: 'r2',
    response: {
      status: 200,
      timing: { sendEnd: 2.0, receiveHeadersStart: 22.0 },
      headers: {},
    },
    timestamp: 1000.04,
  })

  const drained = tracker.drain()
  tracker.detach()

  assert.equal(drained.length, 2)
  assert.equal(drained[0].path, '/api/community/channels/lt_scale_ch_t_0001_0002/messages?entry=1')
  assert.equal(drained[0].path.includes('leak-me-12345'), false)
  assert.equal(drained[0].ttfbMs, 60)
  assert.equal(drained[0].downloadMs, 15)
  assert.equal(drained[0].transferSize, 16384)
  assert.equal(drained[0].serverTiming.length, 5)

  // ResourceTiming supplement fills missing downloadMs/transferSize when loadingFinished did not fire yet
  const merged = mergeApiRequests(
    drained,
    [
      {
        name: 'https://staging.alook.ai/api/community/servers/lt_scale_srv_0001/channels',
        startTime: 505,
        requestStart: 506,
        responseStart: 526,
        responseEnd: 534,
        transferSize: 4096,
        serverTiming: [],
      },
    ],
    500,
  )
  assert.equal(merged[1].downloadMs, 8)
  assert.equal(merged[1].transferSize, 4096)

  assert.equal(
    normalizeApiEndpoint('/api/community/channels/lt_scale_ch_t_0001_0002/messages?entry=1'),
    '/api/community/channels/:channelId/messages',
  )
  assert.equal(
    normalizeApiEndpoint('/api/community/servers/lt_scale_srv_0001/channels'),
    '/api/community/servers/:serverId/channels',
  )
  assert.equal(
    sanitizeApiPath('https://staging.alook.ai/api/community/dms/lt_scale_dm_0001?limit=20&session=secret999#frag'),
    '/api/community/dms/lt_scale_dm_0001?limit=20',
  )

  const apiSummary = summarizeApiAttribution(
    [
      {
        ok: true,
        routeType: 'text',
        mode: 'cold',
        apiRequests: merged,
      },
    ],
    { activeRouteTypes: ['text'] },
  )

  const msgEndpoint = apiSummary.byEndpoint['GET /api/community/channels/:channelId/messages']
  assert.ok(msgEndpoint)
  assert.equal(msgEndpoint.hasServerTiming, true)
  assert.equal(msgEndpoint.ttfbMs.p50, 60)
  assert.equal(msgEndpoint.downloadMs.p50, 15)
  assert.equal(msgEndpoint.transferSize.p50, 16384)
  assert.equal(msgEndpoint.serverTotalMs.p50, 40)
  assert.equal(msgEndpoint.networkOverheadMs.p50, 20)
  assert.equal(msgEndpoint.stages.d1.durMs.p50, 30)
  assert.equal(msgEndpoint.stages.d1.queryCount.p50, 4)
  assert.equal(msgEndpoint.stages.auth.durMs.p50, 5)
  assert.equal(msgEndpoint.stages.ws_do.durMs.p50, 2.5)
  assert.equal(msgEndpoint.stages.ws_do.queryCount.p50, 2)
  assert.equal(msgEndpoint.stages.d1_max.durMs.p50, 18.5)
  assert.equal(msgEndpoint.stages.d1_max.slowestDesc, 'SELECT community_message')
  assert.equal(msgEndpoint.d1Max.count, 1)
  assert.equal(msgEndpoint.d1Max.durMs.p50, 18.5)
  assert.equal(msgEndpoint.d1Max.durMs.max, 18.5)
  assert.equal(msgEndpoint.d1Max.slowestDesc, 'SELECT community_message')
  assert.deepEqual(msgEndpoint.d1Max.topDescs, [
    { desc: 'SELECT community_message', count: 1, maxDurMs: 18.5, p95DurMs: 18.5 },
  ])

  const chEndpoint = apiSummary.byEndpoint['GET /api/community/servers/:serverId/channels']
  assert.ok(chEndpoint)
  assert.equal(chEndpoint.hasServerTiming, false)
  assert.equal(chEndpoint.serverTotalMs.n, 0)
  assert.equal(chEndpoint.networkOverheadMs.n, 0)
  assert.equal(chEndpoint.d1Max.count, 0)
  assert.equal(chEndpoint.d1Max.slowestDesc, null)
  assert.deepEqual(chEndpoint.d1Max.topDescs, [])
  assert.deepEqual(chEndpoint.stages, {})
})

test('LoAF phase split guards non-rendering and inverted timestamps, sanitizes URLs, and aggregates top scripts', () => {
  // 1. Standard rendering frame
  const normal = computeLoafPhases({
    startTime: 1000,
    duration: 120,
    blockingDuration: 70,
    renderStart: 1070,
    styleAndLayoutStart: 1090,
    firstUIEventTimestamp: 998,
    scripts: [{ forcedStyleAndLayoutDuration: 14.5 }, { forcedStyleAndLayoutDuration: 5.5 }],
  })
  assert.equal(normal.hasRender, true)
  assert.equal(normal.scriptMs, 70)
  assert.equal(normal.preLayoutRenderMs, 20)
  assert.equal(normal.styleAndLayoutMs, 30)
  assert.equal(normal.forcedStyleAndLayoutMs, 20)

  // 2. Non-rendering entry (renderStart === 0, styleAndLayoutStart === 0)
  const nonRender = computeLoafPhases({
    startTime: 1200,
    duration: 84,
    blockingDuration: 34,
    renderStart: 0,
    styleAndLayoutStart: 0,
  })
  assert.equal(nonRender.hasRender, false)
  assert.equal(nonRender.scriptMs, 84)
  assert.equal(nonRender.preLayoutRenderMs, 0)
  assert.equal(nonRender.styleAndLayoutMs, 0)

  // 3. Rendering frame with styleAndLayoutStart === 0
  const noStyleLayout = computeLoafPhases({
    startTime: 1300,
    duration: 90,
    blockingDuration: 40,
    renderStart: 1365,
    styleAndLayoutStart: 0,
  })
  assert.equal(noStyleLayout.hasRender, true)
  assert.equal(noStyleLayout.scriptMs, 65)
  assert.equal(noStyleLayout.preLayoutRenderMs, 25)
  assert.equal(noStyleLayout.styleAndLayoutMs, 0)

  // 4. Inverted & out-of-range timestamps must NEVER emit negative phase durations
  const edgeCases = [
    { startTime: 1000, duration: 80, renderStart: 950, styleAndLayoutStart: 940 },
    { startTime: 1000, duration: 80, renderStart: 1200, styleAndLayoutStart: 1250 },
    { startTime: 1000, duration: 80, renderStart: 1050, styleAndLayoutStart: 1020 },
    { startTime: 1000, duration: 80, renderStart: 1050, styleAndLayoutStart: 1150 },
    { startTime: 1000, duration: -20, renderStart: -5, styleAndLayoutStart: -1, scripts: [{ forcedStyleAndLayoutDuration: -10 }] },
  ]
  for (const raw of edgeCases) {
    const p = computeLoafPhases(raw)
    assert.ok(p.scriptMs >= 0, `negative scriptMs: ${p.scriptMs}`)
    assert.ok(p.preLayoutRenderMs >= 0, `negative preLayoutRenderMs: ${p.preLayoutRenderMs}`)
    assert.ok(p.styleAndLayoutMs >= 0, `negative styleAndLayoutMs: ${p.styleAndLayoutMs}`)
    assert.ok(p.forcedStyleAndLayoutMs >= 0, `negative forcedStyleAndLayoutMs: ${p.forcedStyleAndLayoutMs}`)
  }

  // 5. URL & text sanitization + clickTs filtering + aggregation
  assert.equal(
    sanitizeUrl('https://staging.alook.ai/_next/static/chunks/app-123.js?token=secret123#frag'),
    '/_next/static/chunks/app-123.js',
  )
  assert.equal(sanitizeUrl('data:text/javascript;base64,YWJj'), '[data-url]')
  assert.equal(
    sanitizeUrl(`https://staging.alook.ai/${'a'.repeat(300)}.js`).length,
    180,
  )

  const attr = extractLoafAttribution(
    [
      // Pre-click entry must be excluded
      { startTime: 900, duration: 200, renderStart: 980, styleAndLayoutStart: 990, scripts: [{ invoker: 'PRE', duration: 90 }] },
      {
        startTime: 1010,
        duration: 110,
        blockingDuration: 60,
        renderStart: 1080,
        styleAndLayoutStart: 1095,
        scripts: [
          {
            invoker: 'BUTTON.onclick',
            invokerType: 'event-listener',
            sourceURL: 'https://staging.alook.ai/_next/static/chunks/community.js?session=abc#line10',
            sourceFunctionName: 'handleChannelSelect',
            duration: 55,
            forcedStyleAndLayoutDuration: 18,
            executionStart: 1012,
          },
          {
            invoker: 'ResizeObserver.callback',
            invokerType: 'user-callback',
            sourceURL: 'https://staging.alook.ai/_next/static/chunks/virtualizer.js?key=xyz',
            sourceFunctionName: 'measureRow',
            duration: 20,
            forcedStyleAndLayoutDuration: 15,
            executionStart: 1068,
          },
        ],
      },
      {
        startTime: 1150,
        duration: 60,
        blockingDuration: 10,
        renderStart: 0,
        styleAndLayoutStart: 0,
        scripts: [
          {
            invoker: 'BUTTON.onclick',
            invokerType: 'event-listener',
            sourceURL: 'https://staging.alook.ai/_next/static/chunks/community.js?session=def',
            sourceFunctionName: 'handleChannelSelect',
            duration: 45,
            forcedStyleAndLayoutDuration: 4,
            executionStart: 1151,
          },
        ],
      },
    ],
    1000,
  )

  assert.equal(attr.count, 2)
  assert.equal(attr.renderFrameCount, 1)
  assert.equal(attr.nonRenderFrameCount, 1)
  assert.equal(attr.entries[0].scripts[0].sourceURL, '/_next/static/chunks/community.js')
  assert.equal(attr.entries[0].scripts[0].sourceURL.includes('session='), false)

  const agg = aggregateLoafAttribution(
    [{ ok: true, routeType: 'text', mode: 'warm', loafAttribution: attr }],
    { activeRouteTypes: ['text'] },
  )
  const cell = agg.byRouteAndMode.text.warm
  assert.equal(cell.entryCount, 2)
  assert.equal(cell.renderEntryCount, 1)
  assert.equal(cell.nonRenderEntryCount, 1)
  assert.equal(cell.scriptMs.max, 70)
  assert.equal(cell.preLayoutRenderMs.max, 15)
  assert.equal(cell.styleAndLayoutMs.max, 25)
  assert.equal(cell.topScripts[0].sourceFunctionName, 'handleChannelSelect')
  assert.equal(cell.topScripts[0].totalDurationMs, 100)
  assert.equal(cell.topScripts[0].totalForcedLayoutMs, 22)
  assert.equal(cell.topForcedLayoutScripts[0].sourceFunctionName, 'handleChannelSelect')
  assert.equal(cell.topForcedLayoutScripts[1].sourceFunctionName, 'measureRow')
})

test('V8 CDP CPU profile aggregation handles self/total time, recursion, idle filtering, and try/finally cleanup', async () => {
  // Call tree: (root:1) -> renderChannel:2 -> renderChannel:3 (recursive) -> parseMarkdown:4; plus (idle:5)
  const syntheticProfile = {
    startTime: 0,
    endTime: 50000,
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2, 5] },
      {
        id: 2,
        callFrame: {
          functionName: 'renderChannel',
          url: 'https://staging.alook.ai/_next/static/chunks/channel.js?token=secret123#top',
          lineNumber: 42,
        },
        children: [3],
      },
      {
        id: 3,
        callFrame: {
          functionName: 'renderChannel',
          url: 'https://staging.alook.ai/_next/static/chunks/channel.js?token=secret456',
          lineNumber: 42,
        },
        children: [4],
      },
      {
        id: 4,
        callFrame: {
          functionName: 'parseMarkdown',
          url: 'https://staging.alook.ai/_next/static/chunks/markdown.js',
          lineNumber: 120,
        },
        children: [],
      },
      { id: 5, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 }, children: [] },
    ],
    // 10ms in renderChannel(2), 10ms in recursive renderChannel(3), 20ms in parseMarkdown(4), 10ms in (idle:5)
    samples: [2, 3, 4, 4, 5],
    timeDeltas: [10000, 10000, 10000, 10000, 10000],
  }

  const summary = aggregateCpuProfile(syntheticProfile, { topN: 10 })
  assert.equal(summary.sampleCount, 5)
  assert.equal(summary.totalProfileMs, 50)
  assert.equal(summary.idleMs, 10)
  assert.equal(summary.activeCpuMs, 40)
  assert.equal(summary.hotFunctions.length, 2)
  // Both have 20ms selfMs; renderChannel has higher totalMs (40ms vs 20ms) and does NOT double-count recursion!
  assert.equal(summary.hotFunctions[0].functionName, 'renderChannel')
  assert.equal(summary.hotFunctions[0].url, '/_next/static/chunks/channel.js')
  assert.equal(summary.hotFunctions[0].lineNumber, 42)
  assert.equal(summary.hotFunctions[0].selfMs, 20)
  assert.equal(summary.hotFunctions[0].totalMs, 40)
  assert.equal(summary.hotFunctions[0].selfPct, 50)
  assert.equal(summary.hotFunctions[1].functionName, 'parseMarkdown')
  assert.equal(summary.hotFunctions[1].selfMs, 20)
  assert.equal(summary.hotFunctions[1].totalMs, 20)
  assert.equal(summary.hotFunctions[1].selfPct, 50)

  // Verify runDiagnosticCpuProfile happy path command sequence
  const happyCalls = []
  const happyCdp = {
    async send(method) {
      happyCalls.push(method)
      if (method === 'Profiler.stop') return { profile: syntheticProfile }
      return {}
    },
  }
  const happyRes = await runDiagnosticCpuProfile({
    cdp: happyCdp,
    timeoutMs: 5000,
    runSwitch: async () => ({ clickToInteractiveMs: 88.5 }),
  })
  assert.equal(happyRes.ok, true)
  assert.equal(happyRes.switchMs, 88.5)
  assert.equal(happyRes.hotFunctions[0].functionName, 'renderChannel')
  assert.deepEqual(happyCalls, [
    'Profiler.enable',
    'Profiler.setSamplingInterval',
    'Profiler.start',
    'Profiler.stop',
    'Profiler.disable',
  ])

  // Verify try/finally guarantees Profiler.stop + Profiler.disable when runSwitch throws
  const failCalls = []
  const failCdp = {
    async send(method) {
      failCalls.push(method)
      return {}
    },
  }
  const failRes = await runDiagnosticCpuProfile({
    cdp: failCdp,
    timeoutMs: 5000,
    runSwitch: async () => {
      throw new Error('switch failed with token=secret-value-xyz')
    },
  })
  assert.equal(failRes.ok, false)
  assert.equal(failRes.error.includes('secret-value-xyz'), false)
  assert.deepEqual(failCalls, [
    'Profiler.enable',
    'Profiler.setSamplingInterval',
    'Profiler.start',
    'Profiler.stop',
    'Profiler.disable',
  ])

  // Verify strict timeout triggers cleanup too
  const timeoutCalls = []
  const timeoutCdp = {
    async send(method) {
      timeoutCalls.push(method)
      return {}
    },
  }
  const timeoutRes = await runDiagnosticCpuProfile({
    cdp: timeoutCdp,
    timeoutMs: 120,
    runSwitch: () => new Promise(resolve => setTimeout(resolve, 600)),
  })
  assert.equal(timeoutRes.ok, false)
  assert.match(timeoutRes.error, /timed out/i)
  assert.ok(timeoutCalls.includes('Profiler.stop'))
  assert.ok(timeoutCalls.includes('Profiler.disable'))
})

test('per-region DOM breakdown counts verified src/web landmarks without double-counting nested overlays and tracks retention progression', () => {
  class MiniElement {
    constructor(tagName, attrs = {}) {
      this.tagName = tagName.toUpperCase()
      this.attrs = { ...attrs }
      this.children = []
      this.parent = null
    }
    appendChild(child) {
      child.parent = this
      this.children.push(child)
      return child
    }
    getAttribute(name) {
      return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null
    }
    contains(other) {
      let cur = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parent
      }
      return false
    }
    getElementsByTagName(tag) {
      const target = tag.toUpperCase()
      const out = []
      const walk = (node) => {
        for (const child of node.children) {
          if (target === '*' || child.tagName === target) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    }
    matches(selector) {
      if (selector.includes(':has(')) throw new SyntaxError('Unsupported :has in mini DOM')
      const suffixMatch = selector.match(/^\[([^=\]]+)\$="([^"]+)"\]$/)
      if (suffixMatch) {
        const [, attr, suffix] = suffixMatch
        const val = this.getAttribute(attr)
        return typeof val === 'string' && val.endsWith(suffix)
      }
      const exactMatch = selector.match(/^\[([^=\]]+)="([^"]*)"\]$/)
      if (exactMatch) {
        const [, attr, expected] = exactMatch
        return this.getAttribute(attr) === expected
      }
      const presenceMatch = selector.match(/^\[([^=\]]+)\]$/)
      if (presenceMatch) {
        return this.getAttribute(presenceMatch[1]) !== null
      }
      return false
    }
    querySelectorAll(selector) {
      const out = []
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    }
  }

  const doc = new MiniElement('html')
  const body = doc.appendChild(new MiniElement('body'))

  // ServerRail: nav + 3 buttons + 2 svgs = 6 nodes
  const rail = body.appendChild(new MiniElement('nav', { 'data-alook': 'server-rail' }))
  for (let i = 0; i < 3; i++) {
    const btn = rail.appendChild(new MiniElement('button', { 'data-testid': `srv-${i}` }))
    if (i < 2) btn.appendChild(new MiniElement('svg'))
  }

  // ChannelSidebar: aside + 4 rows = 5 nodes
  const sidebar = body.appendChild(new MiniElement('aside', { 'data-alook': 'channel-sidebar' }))
  for (let i = 0; i < 4; i++) sidebar.appendChild(new MiniElement('div'))

  // MessageList: scroller + 6 message nodes + 1 svg = 8 nodes
  const msgList = body.appendChild(new MiniElement('div', { 'data-testid': 'community-message-scroller' }))
  for (let i = 0; i < 6; i++) msgList.appendChild(new MiniElement('article'))
  msgList.appendChild(new MiniElement('svg'))

  // Composer: base + 2 buttons = 3 nodes
  const composer = body.appendChild(new MiniElement('div', { 'data-slot': 'community-composer-base' }))
  composer.appendChild(new MiniElement('div'))
  composer.appendChild(new MiniElement('button'))

  // Persistent chrome slots with -overlay/-backdrop suffixes must NOT be misclassified as Overlays
  const userBarOverlay = body.appendChild(new MiniElement('div', { 'data-slot': 'community-user-bar-overlay' }))
  userBarOverlay.appendChild(new MiniElement('span'))
  const mainBackdrop = body.appendChild(new MiniElement('div', { 'data-slot': 'community-main-backdrop' }))
  mainBackdrop.appendChild(new MiniElement('div'))
  const sidebarBackdrop = body.appendChild(new MiniElement('div', { 'data-slot': 'community-sidebar-backdrop' }))
  sidebarBackdrop.appendChild(new MiniElement('div'))
  const actionBarOverlay = body.appendChild(new MiniElement('div', { 'data-slot': 'message-block-action-bar-overlay' }))
  actionBarOverlay.appendChild(new MiniElement('button'))

  // Overlays: portal containing nested dialog-content + dialog-overlay + 2 children = 5 nodes total (must NOT double count!)
  const portal = body.appendChild(new MiniElement('div', { 'data-slot': 'dialog-portal' }))
  portal.appendChild(new MiniElement('div', { 'data-slot': 'dialog-overlay' }))
  const dialog = portal.appendChild(new MiniElement('div', { 'data-slot': 'dialog-content', role: 'dialog' }))
  dialog.appendChild(new MiniElement('h2'))
  dialog.appendChild(new MiniElement('p'))
  // Sibling explicit overlay backdrops (popover-backdrop + context-menu-backdrop = 2 nodes)
  body.appendChild(new MiniElement('div', { 'data-slot': 'popover-backdrop' }))
  body.appendChild(new MiniElement('div', { 'data-slot': 'context-menu-backdrop' }))

  const fn = vm.runInNewContext(`(${collectDomBreakdownInPage.toString()})`, {
    document: {
      querySelectorAll: (s) => doc.querySelectorAll(s),
      getElementsByTagName: (t) => doc.getElementsByTagName(t),
    },
  })
  const rawBreakdown = fn({ regionSelectors: DOM_REGION_SELECTORS, topN: 5 })
  const breakdown = sanitizeDomBreakdown(rawBreakdown, { topN: 5 })

  assert.equal(breakdown.regions.ServerRail, 6)
  assert.equal(breakdown.regions.ChannelSidebar, 5)
  assert.equal(breakdown.regions.DmSidebar, 0)
  assert.equal(breakdown.regions.ForumPostList, 0)
  assert.equal(breakdown.regions.MessageList, 8)
  assert.equal(breakdown.regions.Composer, 3)
  // 5 (dialog-portal subtree) + 1 (popover-backdrop) + 1 (context-menu-backdrop) = 7; persistent chrome excluded!
  assert.equal(breakdown.regions.Overlays, 7)
  assert.equal(breakdown.svgNodes, 3)
  assert.equal(breakdown.topContainers[0].descriptor, 'div[data-testid="community-message-scroller"]')
  assert.equal(breakdown.topContainers[0].nodes, 8)

  // Regression: ForumPostList containing [data-message-list-content] must NOT match MessageList,
  // and [data-alook="message-stream"] matches MessageList even without community-message-scroller.
  const forumDoc = new MiniElement('html')
  const forumBody = forumDoc.appendChild(new MiniElement('body'))
  const forumViewport = forumBody.appendChild(new MiniElement('div', { 'data-testid': 'community-forum-post-list', 'data-community-conversation-subtype': 'forum' }))
  const forumContent = forumViewport.appendChild(new MiniElement('div', { 'data-message-list-content': '' }))
  forumContent.appendChild(new MiniElement('article'))
  forumContent.appendChild(new MiniElement('article'))
  // Persistent chrome only (zero real overlays)
  forumBody.appendChild(new MiniElement('div', { 'data-slot': 'community-user-bar-overlay' }))
  forumBody.appendChild(new MiniElement('div', { 'data-slot': 'community-conversation-backdrop' }))
  forumBody.appendChild(new MiniElement('div', { 'data-slot': 'community-rail-folder-backdrop' }))
  forumBody.appendChild(new MiniElement('div', { 'data-slot': 'message-block-action-bar-overlay' }))

  const forumFn = vm.runInNewContext(`(${collectDomBreakdownInPage.toString()})`, {
    document: {
      querySelectorAll: (s) => forumDoc.querySelectorAll(s),
      getElementsByTagName: (t) => forumDoc.getElementsByTagName(t),
    },
  })
  const forumBreakdown = sanitizeDomBreakdown(forumFn({ regionSelectors: DOM_REGION_SELECTORS, topN: 5 }), { topN: 5 })
  assert.equal(forumBreakdown.regions.ForumPostList, 4)
  assert.equal(forumBreakdown.regions.MessageList, 0, 'ForumPostList [data-message-list-content] must not match MessageList')
  assert.equal(forumBreakdown.regions.Overlays, 0, 'Persistent community/message chrome must not match Overlays')

  const streamDoc = new MiniElement('html')
  const streamBody = streamDoc.appendChild(new MiniElement('body'))
  const streamRoot = streamBody.appendChild(new MiniElement('div', { 'data-alook': 'message-stream' }))
  streamRoot.appendChild(new MiniElement('div'))
  streamRoot.appendChild(new MiniElement('div'))
  const alertOverlay = streamBody.appendChild(new MiniElement('div', { 'data-slot': 'alert-dialog-overlay' }))
  alertOverlay.appendChild(new MiniElement('span'))
  const sheetOverlay = streamBody.appendChild(new MiniElement('div', { 'data-slot': 'sheet-overlay' }))
  sheetOverlay.appendChild(new MiniElement('span'))
  const streamFn = vm.runInNewContext(`(${collectDomBreakdownInPage.toString()})`, {
    document: {
      querySelectorAll: (s) => streamDoc.querySelectorAll(s),
      getElementsByTagName: (t) => streamDoc.getElementsByTagName(t),
    },
  })
  const streamBreakdown = sanitizeDomBreakdown(streamFn({ regionSelectors: DOM_REGION_SELECTORS, topN: 5 }), { topN: 5 })
  assert.equal(streamBreakdown.regions.MessageList, 3)
  assert.equal(streamBreakdown.regions.ForumPostList, 0)
  assert.equal(streamBreakdown.regions.Overlays, 4)

  const retention = summarizeMemoryAndDomRetention({
    samples: [
      {
        ok: true,
        routeType: 'text',
        mode: 'warm',
        heapDeltaMb: 1.5,
        domNodesDelta: 20,
        beforeMetrics: { jsHeapUsedMb: 40, domNodes: 1000, cdpNodes: 1500, jsEventListeners: 300 },
        afterMetrics: { jsHeapUsedMb: 41.5, domNodes: 1020, cdpNodes: 1540, jsEventListeners: 312, domBreakdown: breakdown },
      },
    ],
    peaks: {
      initialJsHeapUsedMb: 38,
      peakJsHeapUsedMb: 48,
      finalJsHeapUsedMb: 41.5,
      initialDomNodes: 950,
      peakDomNodes: 1200,
      finalDomNodes: 1020,
      initialCdpNodes: 1400,
      peakCdpNodes: 1800,
      finalCdpNodes: 1540,
      initialJsEventListeners: 280,
      peakJsEventListeners: 350,
      finalJsEventListeners: 312,
      initialDomBreakdown: breakdown,
      peakDomBreakdown: breakdown,
      finalDomBreakdown: breakdown,
    },
    activeRouteTypes: ['text'],
  })

  assert.deepEqual(retention.progression.jsHeapUsedMb, { initial: 38, peak: 48, final: 41.5, netDelta: 3.5 })
  assert.deepEqual(retention.progression.jsEventListeners, { initial: 280, peak: 350, final: 312, netDelta: 32 })
  assert.equal(retention.domBreakdown.byRouteAndMode.text.warm.regions.MessageList.p50, 8)
  assert.equal(retention.domBreakdown.byRouteAndMode.text.warm.jsEventListenersDelta.p50, 12)
  assert.equal(DOM_REGION_NAMES.includes('Overlays'), true)
})

test('summary.md renders full attribution tables, preserves backward-compatible report keys, and blocks secret leaks in full and partial attribution payloads', async () => {
  const seed = 'attr-seed-secret-never-leak-111'
  const authSecret = 'attr-auth-secret-never-leak-222'
  const accounts = buildRouteBenchAccounts({
    baseUrl: 'https://staging.alook.ai',
    count: 2,
    sessionSeed: seed,
    betterAuthSecret: authSecret,
  })
  const secretValues = collectSecretRedactionValues({ sessionSeed: seed, betterAuthSecret: authSecret, accounts })

  const sampleBreakdown = sanitizeDomBreakdown({
    totalNodes: 1420,
    svgNodes: 44,
    regions: {
      ServerRail: 180,
      ChannelSidebar: 240,
      DmSidebar: 0,
      ForumPostList: 0,
      MessageList: 620,
      Composer: 48,
      Overlays: 12,
    },
    topContainers: [
      { descriptor: 'div[data-testid="community-message-scroller"]', nodes: 620, svgs: 12 },
    ],
  })

  const richSamples = [
    {
      ok: true,
      routeType: 'text',
      mode: 'warm',
      sampleIndex: 0,
      targetId: 'lt_scale_ch_t_0001_0002',
      apiTtfbMaxMs: 55,
      apiRequests: [
        {
          method: 'GET',
          path: '/api/community/channels/lt_scale_ch_t_0001_0002/messages?entry=1',
          status: 200,
          ttfbMs: 55,
          downloadMs: 6,
          transferSize: 12400,
          serverTiming: parseServerTimingHeader(
            'total;dur=34.0, auth;dur=4.0, d1;dur=24.0;desc="n=3", d1_max;dur=16.2;desc="SELECT community_message", ws_do;dur=1.8;desc="n=1"',
          ),
        },
        {
          method: 'GET',
          path: '/api/community/servers/lt_scale_srv_0001/channels',
          status: 200,
          ttfbMs: 22,
          downloadMs: 3,
          transferSize: 3200,
          serverTiming: [],
        },
      ],
      clickToPaintMs: 42,
      inpMs: 96,
      loafCount: 1,
      loafMaxMs: 112,
      loafBlockingMs: 62,
      loafAttribution: extractLoafAttribution(
        [
          {
            startTime: 1005,
            duration: 112,
            blockingDuration: 62,
            renderStart: 1075,
            styleAndLayoutStart: 1090,
            scripts: [
              {
                invoker: 'BUTTON.onclick',
                invokerType: 'event-listener',
                sourceURL: 'https://staging.alook.ai/_next/static/chunks/main.js?foo=bar',
                sourceFunctionName: 'switchChannel',
                duration: 64,
                forcedStyleAndLayoutDuration: 19,
                executionStart: 1006,
              },
            ],
          },
        ],
        1000,
      ),
      clickToInteractiveMs: 148,
      beforeMetrics: { jsHeapUsedMb: 44, domNodes: 1380, cdpNodes: 2100, jsEventListeners: 410 },
      afterMetrics: {
        jsHeapUsedMb: 46.5,
        domNodes: 1420,
        cdpNodes: 2160,
        jsEventListeners: 422,
        domBreakdown: sampleBreakdown,
      },
      heapDeltaMb: 2.5,
      domNodesDelta: 40,
      cdpNodesDelta: 60,
      jsEventListenersDelta: 12,
    },
  ]

  const outDir = await mkdtemp(join(os.tmpdir(), 'alook-route-bench-attr-'))
  try {
    const { report, summaryMd } = await runRouteBench(
      {
        baseUrl: 'https://staging.alook.ai',
        scale: 'small',
        routes: 'text',
        coldSamples: 1,
        warmSamples: 1,
        sessionSeed: seed,
        authSecret,
        outDir,
      },
      {
        verifySession: async () => {},
        verifyFixture: async () => ({ serverCount: 15 }),
        executeBrowserProbe: async () => ({
          browserVersion: 'test-chromium',
          pageErrors: 0,
          samples: richSamples,
          peaks: {
            peakJsHeapUsedMb: 46.5,
            peakDomNodes: 1420,
            peakCdpNodes: 2160,
            peakJsEventListeners: 422,
            initialJsHeapUsedMb: 44,
            finalJsHeapUsedMb: 46.5,
            initialDomNodes: 1380,
            finalDomNodes: 1420,
            initialCdpNodes: 2100,
            finalCdpNodes: 2160,
            initialJsEventListeners: 410,
            finalJsEventListeners: 422,
            initialDomBreakdown: sampleBreakdown,
            peakDomBreakdown: sampleBreakdown,
            finalDomBreakdown: sampleBreakdown,
          },
          cpuProfiles: {
            text: {
              targetId: 'lt_scale_ch_t_0001_0002',
              ok: true,
              switchMs: 132,
              sampleCount: 40,
              totalProfileMs: 130,
              activeCpuMs: 95,
              idleMs: 35,
              hotFunctions: [
                {
                  functionName: 'reconcileMessageList',
                  url: '/_next/static/chunks/messages.js',
                  lineNumber: 88,
                  hitCount: 18,
                  selfMs: 42.5,
                  totalMs: 71.0,
                  selfPct: 44.74,
                },
              ],
            },
          },
        }),
      },
    )

    // Backward-compatible top-level report.json keys
    for (const legacyKey of [
      'schemaVersion',
      'kind',
      'status',
      'error',
      'failedAt',
      'completedSamples',
      'expectedSamples',
      'runId',
      'startedAt',
      'finishedAt',
      'elapsedMs',
      'config',
      'dataset',
      'runner',
      'totals',
      'resources',
      'byRouteAndMode',
      'attribution',
    ]) {
      assert.ok(Object.hasOwn(report, legacyKey), `Missing report.json top-level key: ${legacyKey}`)
    }

    assert.match(summaryMd, /## LoAF Phase Split & Top Offending Scripts/)
    assert.match(summaryMd, /switchChannel/)
    assert.match(summaryMd, /## Post-Measurement Diagnostic CPU Profiles/)
    assert.match(summaryMd, /reconcileMessageList/)
    assert.match(summaryMd, /## DOM Region Breakdown & Memory \/ Listener Retention/)
    assert.match(summaryMd, /JS Event Listeners/)
    assert.match(summaryMd, /## API Endpoint Latency & Server-Timing Breakdown/)
    assert.match(summaryMd, /d1: 24\.0\/24\.0ms \(n=3\/3\)/)
    assert.match(summaryMd, /ws_do: 1\.8\/1\.8ms \(n=1\/1\)/)
    assert.match(summaryMd, /16\.2 \/ 16\.2 \(`SELECT community_message`\)/)
    assert.match(summaryMd, /d1_max: 16\.2\/16\.2ms \(SELECT community_message\)/)
    assert.match(summaryMd, /GET \/api\/community\/servers\/:serverId\/channels` \| 1 \| 22\.0 \/ 22\.0 \| 3\.0 \/ 3\.0 \| 3200 \| n\/a \| n\/a \| n\/a \| n\/a \|/)
    assert.match(summaryMd, /## Slowest Samples \/ Outlier Drilldown/)

    const reportDisk = await readFile(join(outDir, 'report.json'), 'utf8')
    const summaryDisk = await readFile(join(outDir, 'summary.md'), 'utf8')
    assertNoSecretLeak(reportDisk, secretValues, 'report.json')
    assertNoSecretLeak(summaryDisk, secretValues, 'summary.md')

    // Disabled --no-cpu-profile renders explicit opt-out note in summary.md
    const noCpuReport = summarizeRouteBench({
      metadata: { ...report, config: { ...report.config, cpuProfile: false } },
      samples: richSamples,
      cpuProfileEnabled: false,
    })
    assert.match(routeBenchMarkdown(noCpuReport), /disabled via `--no-cpu-profile`/)
  } finally {
    await rm(outDir, { recursive: true, force: true })
  }

  // Secret leak inside attribution payload on BOTH full and try/finally partial failure paths MUST abort before disk writes
  const fullLeakDir = await mkdtemp(join(os.tmpdir(), 'alook-route-bench-attr-leak-full-'))
  try {
    await assert.rejects(
      () => runRouteBench(
        {
          baseUrl: 'https://staging.alook.ai',
          scale: 'small',
          routes: 'text',
          coldSamples: 1,
          warmSamples: 1,
          sessionSeed: seed,
          authSecret,
          outDir: fullLeakDir,
        },
        {
          verifySession: async () => {},
          verifyFixture: async () => ({ serverCount: 15 }),
          executeBrowserProbe: async () => ({
            browserVersion: 'test-chromium',
            pageErrors: 0,
            samples: richSamples,
            cpuProfiles: {
              text: {
                ok: true,
                switchMs: 50,
                sampleCount: 1,
                totalProfileMs: 50,
                activeCpuMs: 50,
                idleMs: 0,
                hotFunctions: [{ functionName: `fn_${accounts[0].token}`, url: '/a.js', lineNumber: 1, hitCount: 1, selfMs: 50, totalMs: 50, selfPct: 100 }],
              },
            },
          }),
        },
      ),
      /Secret leak detected/i,
    )
    assert.deepEqual(await readdir(fullLeakDir), [])
  } finally {
    await rm(fullLeakDir, { recursive: true, force: true })
  }

  const partialLeakDir = await mkdtemp(join(os.tmpdir(), 'alook-route-bench-attr-leak-partial-'))
  try {
    await assert.rejects(
      () => runRouteBench(
        {
          baseUrl: 'https://staging.alook.ai',
          scale: 'small',
          routes: 'text,forum',
          coldSamples: 1,
          warmSamples: 1,
          sessionSeed: seed,
          authSecret,
          outDir: partialLeakDir,
        },
        {
          verifySession: async () => {},
          verifyFixture: async () => ({ serverCount: 15 }),
          executeBrowserProbe: async ({ onSample, onState }) => {
            onSample?.({
              ...richSamples[0],
              apiRequests: [
                {
                  method: 'GET',
                  path: '/api/community/channels/x/messages',
                  status: 200,
                  ttfbMs: 20,
                  serverTiming: [{ name: 'd1', durMs: 10, desc: `leaked ${seed}` }],
                },
              ],
            })
            onState?.({ phase: 'route-sample', routeType: 'forum', mode: 'cold', sampleIndex: 0 })
            throw new Error('Mid-run timeout')
          },
        },
      ),
      /Secret leak detected/i,
    )
    assert.deepEqual(await readdir(partialLeakDir), [])
  } finally {
    await rm(partialLeakDir, { recursive: true, force: true })
  }

  // Confirm sanitizeAttributionText strips Better Auth cookie markers directly
  assert.equal(
    sanitizeAttributionText('header __Secure-better-auth.session_token=abc123.xyz ok'),
    'header [redacted] ok',
  )

  // Mid-run failure after route 1 finishes timed samples + diagnostic CPU profile persists partial attribution safely
  const partialAttrDir = await mkdtemp(join(os.tmpdir(), 'alook-route-bench-attr-partial-ok-'))
  try {
    await assert.rejects(
      () => runRouteBench(
        {
          baseUrl: 'https://staging.alook.ai',
          scale: 'small',
          routes: 'text,forum',
          coldSamples: 1,
          warmSamples: 1,
          sessionSeed: seed,
          authSecret,
          outDir: partialAttrDir,
        },
        {
          verifySession: async () => {},
          verifyFixture: async () => ({ serverCount: 15 }),
          executeBrowserProbe: async ({ onSample, onState }) => {
            onSample?.(richSamples[0])
            onState?.({
              browserVersion: 'test-chromium',
              pageErrors: 0,
              phase: 'cpu-profile',
              routeType: 'text',
              mode: 'diagnostic',
              sampleIndex: 0,
              targetId: 'lt_scale_ch_t_0001_0002',
              cpuProfiles: {
                text: {
                  targetId: 'lt_scale_ch_t_0001_0002',
                  ok: true,
                  switchMs: 120,
                  sampleCount: 20,
                  totalProfileMs: 120,
                  activeCpuMs: 90,
                  idleMs: 30,
                  hotFunctions: [
                    {
                      functionName: 'reconcileMessageList',
                      url: '/_next/static/chunks/messages.js',
                      lineNumber: 88,
                      hitCount: 12,
                      selfMs: 36,
                      totalMs: 60,
                      selfPct: 40,
                    },
                  ],
                },
              },
            })
            onState?.({ phase: 'route-sample', routeType: 'forum', mode: 'cold', sampleIndex: 0, targetId: 'lt_scale_ch_f_0001_0001' })
            throw new Error('Forum route timed out during cold sample 0')
          },
        },
      ),
      /Forum route timed out/i,
    )

    const partialReportRaw = await readFile(join(partialAttrDir, 'report.json'), 'utf8')
    const partialSummaryRaw = await readFile(join(partialAttrDir, 'summary.md'), 'utf8')
    assertNoSecretLeak(partialReportRaw, secretValues, 'partial report.json')
    assertNoSecretLeak(partialSummaryRaw, secretValues, 'partial summary.md')

    const partialReport = JSON.parse(partialReportRaw)
    assert.equal(partialReport.status, 'failed')
    assert.equal(partialReport.attribution.cpuProfiles.byRoute.text.ok, true)
    assert.equal(partialReport.attribution.cpuProfiles.byRoute.text.hotFunctions[0].functionName, 'reconcileMessageList')
    assert.equal(partialReport.attribution.loaf.byRouteAndMode.text.warm.entryCount, 1)
    assert.match(partialSummaryRaw, /Status: FAILED/)
    assert.match(partialSummaryRaw, /reconcileMessageList/)
  } finally {
    await rm(partialAttrDir, { recursive: true, force: true })
  }
})
