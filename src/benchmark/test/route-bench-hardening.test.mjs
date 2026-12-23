import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { chromium } from 'playwright'
import { resolveChromiumExecutablePath } from './_chromium-helper.mjs'
import {
  attachNetworkTracker,
  classifyTrackedUrl,
  evaluateVisualCommitReady,
  installRouteBenchObserver,
  summarizeSwitchNetwork,
} from '../src/route-bench/browser-observer.mjs'
import { parseRouteBenchRunArgs } from '../src/route-bench/cli-args.mjs'
import { evaluateRouteBenchBudget, routeBenchMarkdown, summarizeRouteBench } from '../src/route-bench/report.mjs'
import { buildRouteBenchAccounts } from '../src/route-bench/auth.mjs'
import { buildRouteBenchSeedChunks } from '../src/route-bench/seeder.mjs'
import { buildScaleTopology } from '../src/route-bench/topology.mjs'
import { parseServerTimingHeader } from '../src/route-bench/server-timing.mjs'

test('evaluateVisualCommitReady rejects URL-change with skeleton or aria-busy and only passes when visible target rows commit', () => {
  const makeEl = ({ attrs = {}, children = [], visible = true } = {}) => ({
    visible,
    getAttribute: (name) => attrs[name] ?? null,
    closest: () => null,
    getClientRects: () => (visible ? [{ width: 100, height: 40 }] : []),
    querySelector: (sel) => children.find(c => c.matches?.includes(sel)) ?? null,
    querySelectorAll: (sel) => children.filter(c => c.matches?.includes(sel)),
  })

  // Case 1: Path changed, target surface mounted, but skeleton is present -> MUST BE FALSE
  const skeletonSurface = makeEl({
    attrs: { 'data-channel-id': 'ch-target', 'aria-busy': 'false' },
    children: [
      { matches: ['[data-slot="skeleton"], [data-message-list-skeleton]'] },
      makeEl({ matches: ['[data-testid="community-message-scroller"]'], children: [makeEl({ matches: ['[data-msg-id]'] })] }),
    ],
  })
  assert.equal(
    evaluateVisualCommitReady({
      pathname: '/c/channels/srv/ch-target',
      initialPath: '/c/channels/srv/ch-anchor',
      targetPathFragment: '/c/channels/srv/ch-target',
      targetChannelId: 'ch-target',
      surfaceKind: 'conversation',
      querySelector: () => null,
      querySelectorAll: () => [skeletonSurface],
      isVisible: el => el.visible !== false,
    }),
    false,
  )

  // Case 2: Path changed, no skeleton, but aria-busy="true" -> MUST BE FALSE
  const busySurface = makeEl({
    attrs: { 'data-channel-id': 'ch-target', 'aria-busy': 'true' },
    children: [
      makeEl({ matches: ['[data-testid="community-message-scroller"]'], children: [makeEl({ matches: ['[data-msg-id]'] })] }),
    ],
  })
  assert.equal(
    evaluateVisualCommitReady({
      pathname: '/c/channels/srv/ch-target',
      initialPath: '/c/channels/srv/ch-anchor',
      targetPathFragment: '/c/channels/srv/ch-target',
      targetChannelId: 'ch-target',
      surfaceKind: 'conversation',
      querySelector: () => null,
      querySelectorAll: () => [busySurface],
      isVisible: el => el.visible !== false,
    }),
    false,
  )

  // Case 3: Path changed, surface mounted, not busy, no skeleton, visible message row -> TRUE
  const scroller = makeEl({
    attrs: { 'aria-busy': 'false' },
    children: [Object.assign(makeEl(), { matches: ['[data-msg-id]'] })],
  })
  scroller.matches = ['[data-testid="community-message-scroller"]']
  const readySurface = makeEl({
    attrs: { 'data-channel-id': 'ch-target', 'aria-busy': 'false' },
    children: [scroller],
  })
  assert.equal(
    evaluateVisualCommitReady({
      pathname: '/c/channels/srv/ch-target',
      initialPath: '/c/channels/srv/ch-anchor',
      targetPathFragment: '/c/channels/srv/ch-target',
      targetChannelId: 'ch-target',
      surfaceKind: 'conversation',
      querySelector: () => null,
      querySelectorAll: () => [readySurface],
      isVisible: el => el.visible !== false,
    }),
    true,
  )
})

test('installRouteBenchObserver does not stamp firstPaintTs on URL change with skeleton until real content replaces it', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><body>
      <div id="app">
        <div data-slot="community-conversation-surface" data-channel-id="ch-old">
          <div data-testid="community-message-scroller"><div data-msg-id="m0">old</div></div>
        </div>
      </div>
    </body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  let browser = null
  try {
    const executablePath = await resolveChromiumExecutablePath()
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
    const context = await browser.newContext()
    const page = await context.newPage()
    await installRouteBenchObserver(page)
    await page.goto(`http://127.0.0.1:${port}/c/channels/srv/ch-old`)

    const clickTs = await page.evaluate(() => window.__ROUTE_BENCH__.markSwitchStart({
      targetPathFragment: '/c/channels/srv/ch-new',
      targetChannelId: 'ch-new',
      surfaceKind: 'conversation',
    }))

    // Step 1: URL changes + skeleton renders (must NOT stamp firstPaintTs)
    await page.evaluate(() => {
      history.pushState({}, '', '/c/channels/srv/ch-new')
      document.getElementById('app').innerHTML = `
        <div data-slot="community-conversation-surface" data-channel-id="ch-new" aria-busy="true">
          <div data-testid="community-message-scroller">
            <div data-slot="skeleton">loading...</div>
          </div>
        </div>`
    })
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => setTimeout(r, 80))))
    const afterSkeleton = await page.evaluate(ts => window.__ROUTE_BENCH__.collectSince(ts), clickTs)
    assert.equal(afterSkeleton.firstPaintTs, null, 'URL change + skeleton must not stamp firstPaintTs')

    // Step 2: Re-arm observer and commit real non-busy content
    const clickTs2 = await page.evaluate(() => window.__ROUTE_BENCH__.markSwitchStart({
      targetPathFragment: '/c/channels/srv/ch-new',
      targetChannelId: 'ch-new',
      surfaceKind: 'conversation',
    }))
    await page.evaluate(() => {
      document.getElementById('app').innerHTML = `
        <div data-slot="community-conversation-surface" data-channel-id="ch-new" aria-busy="false">
          <div data-testid="community-message-scroller">
            <div data-msg-id="m1" style="height:32px">real rendered message</div>
          </div>
        </div>`
    })
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
    const afterCommit = await page.evaluate(ts => window.__ROUTE_BENCH__.collectSince(ts), clickTs2)
    assert.equal(typeof afterCommit.firstPaintTs, 'number')
    assert.ok(afterCommit.firstPaintTs >= clickTs2)
    await context.close()
  } finally {
    if (browser) await browser.close().catch(() => {})
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
})

test('network capture broadens to inbox/pages/rsc/static and summarizes duplicates, waterfall, and D1 rows_read', () => {
  assert.equal(classifyTrackedUrl('https://staging.alook.ai/api/inbox/summary'), 'api')
  assert.equal(classifyTrackedUrl('https://staging.alook.ai/api/pages/pg_123'), 'api')
  assert.equal(classifyTrackedUrl('https://staging.alook.ai/c/me?_rsc=1abc'), 'rsc')
  assert.equal(classifyTrackedUrl('https://staging.alook.ai/_next/static/chunks/app.js'), 'static')
  assert.equal(classifyTrackedUrl('https://staging.alook.ai/favicon.ico'), null)

  const parsed = parseServerTimingHeader('total;dur=48.2, d1;dur=21.5;desc="n=4 rows_read=312", d1_max;dur=12.1;desc="SELECT msg"')
  const d1Entry = parsed.find(e => e.name === 'd1')
  assert.equal(d1Entry?.queryCount, 4)
  assert.equal(d1Entry?.rowsRead, 312)

  const cdp = new EventEmitter()
  const tracker = attachNetworkTracker(cdp)
  tracker.reset(100.0)

  const emitReq = (id, url, startSec, endSec, header) => {
    cdp.emit('Network.requestWillBeSent', { requestId: id, request: { url, method: 'GET' }, timestamp: startSec })
    cdp.emit('Network.responseReceived', {
      requestId: id,
      response: { status: 200, headers: header ? { 'Server-Timing': header } : {} },
      timestamp: endSec,
    })
    cdp.emit('Network.loadingFinished', { requestId: id, timestamp: endSec, encodedDataLength: 512 })
  }

  emitReq('r1', 'https://staging.alook.ai/api/community/channels/ch1/read-state', 100.01, 100.05, 'total;dur=35;desc="ok", d1;dur=15;desc="n=2 rows_read=40"')
  // Sequential successor after r1 finishes
  emitReq('r2', 'https://staging.alook.ai/api/community/channels/ch1/messages', 100.06, 100.14, 'total;dur=70, d1;dur=40;desc="n=3 rows_read=250"')
  // Duplicate of r2
  emitReq('r3', 'https://staging.alook.ai/api/community/channels/ch1/messages', 100.07, 100.12, 'total;dur=45, d1;dur=20;desc="n=1 rows_read=50"')
  emitReq('r4', 'https://staging.alook.ai/api/inbox/summary', 100.02, 100.04, '')
  emitReq('r5', 'https://staging.alook.ai/_next/static/chunks/w2.js', 100.01, 100.03, '')

  const drained = tracker.drain()
  const summary = summarizeSwitchNetwork(drained)
  assert.equal(summary.apiRequestCount, 4)
  assert.equal(summary.staticAssetCount, 1)
  assert.equal(summary.duplicateRequestCount, 1)
  assert.equal(summary.duplicateRequests[0].path, '/api/community/channels/ch1/messages')
  assert.equal(summary.duplicateRequests[0].count, 2)
  assert.equal(summary.d1RowsRead, 340)
  // r1 (40ms) + r2 (80ms) = 120ms sequential waterfall
  assert.ok(summary.sequentialWaterfallMs >= 119 && summary.sequentialWaterfallMs <= 121)
  tracker.detach()
})

test('CLI parses mobile/warm-reload/budget flags and evaluateRouteBenchBudget enforces pass/fail', () => {
  const parsed = parseRouteBenchRunArgs([
    '--scale', 'small',
    '--routes', 'text',
    '--mobile',
    '--warm-reload-samples', '2',
    '--enforce-budget',
    '--budget', '{"maxWarmClickToInteractiveP95Ms":100}',
  ])
  assert.equal(parsed.mobile, true)
  assert.equal(parsed.networkProfile, 'fast-4g')
  assert.equal(parsed.warmReloadSamples, 2)
  assert.equal(parsed.enforceBudget, true)
  assert.equal(parsed.budgetOverrides.maxWarmClickToInteractiveP95Ms, 100)

  const report = summarizeRouteBench({
    metadata: {
      runId: 'test-run',
      startedAt: '2026-12-23T00:00:00Z',
      finishedAt: '2026-12-23T00:00:10Z',
      elapsedMs: 10000,
      pageErrors: 0,
      config: {
        baseUrl: 'http://127.0.0.1:3000',
        scale: 'small',
        routes: ['text'],
        mobile: false,
        enforceBudget: true,
        budgetOverrides: { maxWarmClickToInteractiveP95Ms: 100, maxDuplicateRequestsPerSwitch: 0 },
      },
      dataset: { servers: 15, hotServerChannels: 18, hotForumPosts: 25, channelsAndPostsTotal: 80, dms: 8, textThreads: 6, hotMessagesPerTarget: 80 },
      runner: { node: 'v22', platform: 'darwin', arch: 'arm64', cpus: 8, browser: '130' },
    },
    samples: [
      {
        ok: true,
        routeType: 'text',
        mode: 'warm',
        sampleIndex: 0,
        targetId: 'ch-1',
        clickToPaintMs: 80,
        clickToInteractiveMs: 185,
        inpMs: 30,
        loafMaxMs: 40,
        loafBlockingMs: 0,
        apiTtfbMaxMs: 12,
        apiRequestCount: 2,
        duplicateRequestCount: 1,
        sequentialWaterfallMs: 25,
        d1RowsRead: 120,
        apiRequests: [],
      },
    ],
  })

  assert.equal(report.status, 'failed')
  assert.equal(report.budget.passed, false)
  assert.equal(report.budget.violations.length, 2)
  const md = routeBenchMarkdown(report)
  assert.match(md, /## Performance Budget Gate/)
  assert.match(md, /D1 Rows Read/)
  assert.match(md, /Dup Max/)

  const okBudget = evaluateRouteBenchBudget({
    text: {
      warm: {
        succeeded: 3,
        clickToInteractiveMs: { p95: 90 },
        loafMaxMs: { p95: 40 },
        duplicateRequestCount: { max: 0 },
      },
    },
  }, { mobile: false, enforceBudget: true })
  assert.equal(okBudget.passed, true)
  assert.equal(okBudget.violations.length, 0)
})

test('route-bench seeder includes realistic unread cursor offsets and rich/decision_card message archetypes', () => {
  const topology = buildScaleTopology('small')
  const accounts = buildRouteBenchAccounts({
    baseUrl: 'http://127.0.0.1:3000',
    count: topology.users.length,
    sessionSeed: 'seed-value',
    betterAuthSecret: 'secret-value',
  })
  const packed = buildRouteBenchSeedChunks({ topology, accounts })
  const fullSql = packed.chunks.join('\n')
  assert.match(fullSql, /"decision_card"/, 'expected interactive decision_card embed in route-bench seed')
  assert.match(fullSql, /'question'/, 'expected question message type for decision_card')
  assert.match(fullSql, /Route Preview Card/, 'expected rich preview embed card')
  assert.match(fullSql, /```html/, 'expected inline HTML code block archetype')
  // Unread cursors have has_unread = 1 on a subset of hot channels
  assert.match(fullSql, /, 1, 0\)/, 'expected realistic has_unread=1 cursors in account_channel_cursor')
})
