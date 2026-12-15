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

  // Non-community request should be ignored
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

  const drained = tracker.drain()
  assert.equal(drained.length, 1)
  assert.equal(drained[0].path, '/api/community/channels/lt_scale_ch_t_0001_0002/messages?entry=1')
  assert.equal(drained[0].ttfbMs, 14)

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
