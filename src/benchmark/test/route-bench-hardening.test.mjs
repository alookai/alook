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
import { prepareRouteSwitchTarget, waitConversationInteractive } from '../src/route-bench/route-targets.mjs'
import { seedRichPreviewMessagesViaApi } from '../src/telemetry/rich-preview-seed.mjs'

test('evaluateVisualCommitReady enforces pathChanged, revealed/read-position-ready, non-busy, no skeleton, and visible rows', () => {
  const makeEl = ({ attrs = {}, children = [], visible = true } = {}) => ({
    visible,
    getAttribute: (name) => attrs[name] ?? null,
    closest: () => null,
    getClientRects: () => (visible ? [{ width: 100, height: 40 }] : []),
    querySelector: (sel) => children.find(c => c.matches?.includes(sel)) ?? null,
    querySelectorAll: (sel) => children.filter(c => c.matches?.includes(sel)),
  })

  const buildConversationSurface = ({
    ariaBusy = 'false',
    hasSkeleton = false,
    hasMessageMediaSkeleton = false,
    phase = 'revealed',
    readReady = 'true',
    rowVisible = true,
  } = {}) => {
    const row = Object.assign(makeEl({ visible: rowVisible }), { matches: ['[data-msg-id]'] })
    const content = Object.assign(
      makeEl({
        attrs: { 'data-initial-position-phase': phase, 'data-read-position-ready': readReady },
        children: [row],
      }),
      { matches: ['[data-message-list-content]'] },
    )
    const scroller = Object.assign(
      makeEl({ attrs: { 'aria-busy': 'false' }, children: [content] }),
      { matches: ['[data-testid="community-message-scroller"]'] },
    )
    const children = [scroller]
    if (hasSkeleton) children.push({ matches: ['[data-slot="skeleton"], [data-message-list-skeleton]'] })
    if (hasMessageMediaSkeleton) {
      children.push({
        matches: ['[data-slot="skeleton"], [data-message-list-skeleton]'],
        closest: (sel) => (sel === '[data-msg-id]' ? row : null),
      })
    }
    return makeEl({ attrs: { 'data-channel-id': 'ch-target', 'aria-busy': ariaBusy }, children })
  }

  const runCheck = (surface, pathname = '/c/channels/srv/ch-target') => evaluateVisualCommitReady({
    pathname,
    initialPath: '/c/channels/srv/ch-anchor',
    targetPathFragment: '/c/channels/srv/ch-target',
    targetChannelId: 'ch-target',
    surfaceKind: 'conversation',
    querySelector: () => null,
    querySelectorAll: () => [surface],
    isVisible: el => el.visible !== false,
  })

  // Case 1: Path has NOT changed -> FALSE even with ready surface
  assert.equal(runCheck(buildConversationSurface(), '/c/channels/srv/ch-anchor'), false)
  // Case 2: List-level skeleton present -> FALSE
  assert.equal(runCheck(buildConversationSurface({ hasSkeleton: true })), false)
  // Case 2b: In-message lazy-image skeleton inside [data-msg-id] -> TRUE (does not block readiness)
  assert.equal(runCheck(buildConversationSurface({ hasMessageMediaSkeleton: true })), true)
  // Case 2c: Both list-level skeleton and in-message skeleton -> FALSE
  assert.equal(runCheck(buildConversationSurface({ hasSkeleton: true, hasMessageMediaSkeleton: true })), false)
  // Case 3: aria-busy="true" -> FALSE
  assert.equal(runCheck(buildConversationSurface({ ariaBusy: 'true' })), false)
  // Case 4: Initial position phase still positioning (opacity-0 / pre-reveal) -> FALSE
  assert.equal(runCheck(buildConversationSurface({ phase: 'positioning' })), false)
  // Case 5: Read position not ready -> FALSE
  assert.equal(runCheck(buildConversationSurface({ readReady: 'false' })), false)
  // Case 6: Row hidden -> FALSE
  assert.equal(runCheck(buildConversationSurface({ rowVisible: false })), false)
  // Case 7: Path changed + revealed + read-ready + non-busy + no skeleton + visible row -> TRUE
  assert.equal(runCheck(buildConversationSurface()), true)
})

test('waitConversationInteractive ignores lazy-image skeletons inside [data-msg-id] while blocking list-level skeletons', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><body>
      <div id="app">
        <div data-slot="community-conversation-surface" data-channel-id="ch-rich" aria-busy="false">
          <div data-testid="community-message-scroller" style="height: 240px; overflow-y: auto">
            <div data-slot="skeleton" id="list-skeleton">loading list...</div>
            <div data-message-list-content data-initial-position-phase="revealed" data-read-position-ready="true">
              <div data-msg-id="m-overscan" style="height: 40px">
                <div data-slot="skeleton" id="msg-image-skeleton">pending lazy image</div>
              </div>
              <div data-msg-id="m-visible" style="height: 40px">visible tail message</div>
            </div>
          </div>
          <div data-testid="community-composer-input"><div contenteditable="true"></div></div>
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
    await page.goto(`http://127.0.0.1:${port}/c/channels/srv/ch-rich`)

    // List-level skeleton outside [data-msg-id] must keep readiness blocked.
    await assert.rejects(
      waitConversationInteractive(page, { channelId: 'ch-rich', pathFragment: '/ch-rich', timeoutMs: 250 }),
    )

    // Removing the list-level skeleton while leaving the [data-msg-id] lazy-image skeleton must resolve cleanly.
    await page.evaluate(() => document.getElementById('list-skeleton')?.remove())
    const paintTs = await waitConversationInteractive(page, {
      channelId: 'ch-rich',
      pathFragment: '/ch-rich',
      timeoutMs: 2000,
    })
    assert.equal(typeof paintTs, 'number')
    assert.ok(await page.locator('#msg-image-skeleton').count() === 1)
  } finally {
    if (browser) await browser.close().catch(() => {})
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
})

test('installRouteBenchObserver does not stamp firstPaintTs on skeleton or positioning phase until revealed content commits', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><body>
      <div id="app">
        <div data-slot="community-conversation-surface" data-channel-id="ch-old">
          <div data-testid="community-message-scroller">
            <div data-message-list-content data-initial-position-phase="revealed" data-read-position-ready="true">
              <div data-msg-id="m0">old</div>
            </div>
          </div>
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

    // Step 1: URL changes + skeleton renders -> must NOT stamp firstPaintTs
    await page.evaluate(() => {
      history.pushState({}, '', '/c/channels/srv/ch-new')
      document.getElementById('app').innerHTML = `
        <div data-slot="community-conversation-surface" data-channel-id="ch-new" aria-busy="true">
          <div data-testid="community-message-scroller">
            <div data-slot="skeleton">loading...</div>
          </div>
        </div>`
    })
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => setTimeout(r, 60))))
    let collected = await page.evaluate(ts => window.__ROUTE_BENCH__.collectSince(ts), clickTs)
    assert.equal(collected.firstPaintTs, null, 'URL change + skeleton must not stamp firstPaintTs')

    // Step 2: Positioning phase / opacity:0 -> must NOT stamp firstPaintTs
    const clickTsPos = await page.evaluate(() => window.__ROUTE_BENCH__.markSwitchStart({
      targetPathFragment: '/c/channels/srv/ch-new',
      targetChannelId: 'ch-new',
      surfaceKind: 'conversation',
    }))
    await page.evaluate(() => {
      document.getElementById('app').innerHTML = `
        <div data-slot="community-conversation-surface" data-channel-id="ch-new" aria-busy="false">
          <div data-testid="community-message-scroller">
            <div data-message-list-content data-initial-position-phase="positioning" data-read-position-ready="false" style="opacity:0">
              <div data-msg-id="m1" style="height:32px">hidden positioning row</div>
            </div>
          </div>
        </div>`
    })
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => setTimeout(r, 60))))
    collected = await page.evaluate(ts => window.__ROUTE_BENCH__.collectSince(ts), clickTsPos)
    assert.equal(collected.firstPaintTs, null, 'positioning phase / opacity:0 must not stamp firstPaintTs')

    // Step 3: Commit revealed + read-position-ready content -> stamps after double-rAF
    const clickTs2 = await page.evaluate(() => window.__ROUTE_BENCH__.markSwitchStart({
      targetPathFragment: '/c/channels/srv/ch-new',
      targetChannelId: 'ch-new',
      surfaceKind: 'conversation',
    }))
    await page.evaluate(() => {
      document.getElementById('app').innerHTML = `
        <div data-slot="community-conversation-surface" data-channel-id="ch-new" aria-busy="false">
          <div data-testid="community-message-scroller">
            <div data-message-list-content data-initial-position-phase="revealed" data-read-position-ready="true">
              <div data-msg-id="m1" style="height:32px">real rendered message</div>
            </div>
          </div>
        </div>`
    })
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))))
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

test('prepareRouteSwitchTarget with mobile=true clicks mobile Back button before accessing rail/channel list', async () => {
  const topology = buildScaleTopology('small')
  const anchor = topology.hotTargets.anchor
  const target = topology.hotTargets.text[0]
  const events = []
  let backVisible = true

  const makeLoc = (selector) => ({
    first() { return this },
    async count() {
      if (selector.includes('aria-label="Back"')) return backVisible ? 1 : 0
      return 1
    },
    async waitFor() { events.push(`waitFor:${selector}`) },
    async scrollIntoViewIfNeeded() {},
    async boundingBox() { return { x: 0, y: 0, width: 100, height: 32 } },
    async isVisible() { return true },
    async click() {
      events.push(`click:${selector}`)
      if (selector.includes('aria-label="Back"')) backVisible = false
      if (selector.includes(anchor.channelId)) backVisible = true
    },
  })

  const fakePage = {
    url: () => `http://localhost:3000/c/channels/${anchor.serverId}/${anchor.channelId}`,
    locator: makeLoc,
    async waitForFunction() { events.push('waitReady') },
    async evaluate(fn) {
      const src = fn.toString()
      if (src.includes('requestAnimationFrame')) return 10
      // scrollVirtualizedListToTarget probe: report target present
      return { found: true, scrolled: false, containerFound: true, scrollTop: 0, maxScrollTop: 0 }
    },
  }

  const prepared = await prepareRouteSwitchTarget({
    session: { page: fakePage },
    routeType: 'text',
    target,
    topology,
    timeoutMs: 5000,
    mobile: true,
  })
  assert.equal(prepared.targetId, target.channelId)
  const backClicks = events.filter(e => e === 'click:header button[aria-label="Back"]:visible')
  assert.ok(backClicks.length >= 2, `Expected Back clicks before anchor nav & before target switch, got events: ${JSON.stringify(events)}`)
  assert.equal(events[0], 'click:header button[aria-label="Back"]:visible')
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
  emitReq('r2', 'https://staging.alook.ai/api/community/channels/ch1/messages', 100.06, 100.14, 'total;dur=70, d1;dur=40;desc="n=3 rows_read=250"')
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
  assert.ok(summary.sequentialWaterfallMs >= 119 && summary.sequentialWaterfallMs <= 121)
  tracker.detach()
})

test('CLI parses mobile/warm-reload/budget flags and evaluateRouteBenchBudget fails closed on 0 samples or budget breach', () => {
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

  // Fail closed when 0 samples succeeded
  const zeroSampleBudget = evaluateRouteBenchBudget({}, { mobile: false, enforceBudget: true })
  assert.equal(zeroSampleBudget.passed, false)
  assert.equal(zeroSampleBudget.evaluatedCells, 0)
  assert.match(zeroSampleBudget.violations[0], /No successful samples/)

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

test('route-bench seeder includes realistic unread offsets, decision_card, and seedRichPreviewMessagesViaApi uploads real HTML/GenUI attachments', async () => {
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
  assert.match(fullSql, /, 1, 0\)/, 'expected realistic has_unread=1 cursors in account_channel_cursor')

  const calls = []
  let attSeq = 0
  const fakeFetch = async (url, opts) => {
    const pathname = new URL(url).pathname
    calls.push({ method: opts.method, pathname, body: opts.body })
    if (pathname.endsWith('/attachments')) {
      attSeq += 1
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: `att_${attSeq}` }) }
    }
    if (pathname.endsWith('/messages')) {
      return { ok: true, status: 201, text: async () => JSON.stringify({ message: { id: `msg_${attSeq}` } }) }
    }
    return { ok: false, status: 404, text: async () => 'not found' }
  }

  const seeded = await seedRichPreviewMessagesViaApi({
    baseUrl: 'http://127.0.0.1:3000',
    account: accounts[0],
    channelId: 'ch_hot_1',
    fetchFn: fakeFetch,
  })
  assert.equal(seeded.htmlAttachmentId, 'att_1')
  assert.equal(seeded.genUiAttachmentId, 'att_2')
  const msgBodies = calls.filter(c => c.pathname.endsWith('/messages')).map(c => JSON.parse(c.body))
  assert.equal(msgBodies[0].content, '[alook-html-preview](att_1)')
  assert.deepEqual(msgBodies[0].attachments, ['att_1'])
  assert.equal(msgBodies[1].content, '[alook-ui](att_2)')
  assert.deepEqual(msgBodies[1].attachments, ['att_2'])
})
