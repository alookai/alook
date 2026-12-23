import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { chromium } from 'playwright'
import { resolveChromiumExecutablePath } from './_chromium-helper.mjs'
import { parseScrollBenchRunArgs } from '../src/scroll-bench/cli-args.mjs'
import { SCROLL_BENCH_CHANNEL_ID } from '../src/scroll-bench/constants.mjs'
import { evaluateScrollBenchBudget, scrollBenchMarkdown, summarizeScrollBench } from '../src/scroll-bench/report.mjs'
import {
  dispatchTouchSwipes,
  installScrollBenchObserver,
  measurePaginationScrollJump,
} from '../src/scroll-bench/scroll-oracle.mjs'
import { buildScrollBenchTopology } from '../src/scroll-bench/seeder.mjs'

test('scroll-bench seeder includes inline HTML blocks and interactive decision_card archetypes', () => {
  const topology = buildScrollBenchTopology()
  assert.ok(topology.messages.some(m => m.content.includes('```html')), 'expected inline HTML archetype')
  assert.ok(topology.messages.some(m => m.type === 'question' && m.embedsJson?.includes('"decision_card"')), 'expected decision_card GenUI archetype')
})

test('scroll-bench CLI flags default requireTicker=false and parse mobile/pagination/budget flags', () => {
  const defaults = parseScrollBenchRunArgs([])
  assert.equal(defaults.mobile, false)
  assert.equal(defaults.requireTicker, false)
  assert.equal(defaults.testPagination, false)
  assert.equal(defaults.enforceBudget, false)

  const custom = parseScrollBenchRunArgs([
    '--mobile',
    '--require-ticker',
    '--test-pagination',
    '--enforce-budget',
    '--budget', '{"maxScrollJumpPx":6}',
  ])
  assert.equal(custom.mobile, true)
  assert.equal(custom.requireTicker, true)
  assert.equal(custom.testPagination, true)
  assert.equal(custom.enforceBudget, true)
  assert.equal(custom.budgetOverrides.maxScrollJumpPx, 6)
})

test('dispatchTouchSwipes emits touchStart -> touchMove -> touchEnd CDP events with correct finger drag direction', async () => {
  const sent = []
  const fakeCdp = {
    async send(method, params) {
      sent.push({ method, params })
    },
  }
  const executed = await dispatchTouchSwipes(fakeCdp, {
    x: 200,
    y: 400,
    steps: 2,
    deltaY: -120,
    intervalMs: 1,
    moveSubSteps: 2,
    moveStepDelayMs: 0,
  })
  assert.equal(executed, 2)
  assert.equal(sent.length, 8)
  assert.equal(sent[0].method, 'Input.dispatchTouchEvent')
  assert.equal(sent[0].params.type, 'touchStart')
  assert.equal(sent[0].params.touchPoints[0].y, 400)
  assert.equal(sent[1].params.type, 'touchMove')
  assert.equal(sent[1].params.touchPoints[0].y, 460)
  assert.equal(sent[2].params.type, 'touchMove')
  assert.equal(sent[2].params.touchPoints[0].y, 520)
  assert.equal(sent[3].params.type, 'touchEnd')
})

test('viewport-only blanking, iframe remounts, default pagination path, and pagination timeout fail-closed in Chromium', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><head><style>
      html, body { margin: 0; padding: 0; }
      .scroller { height: 400px; width: 600px; overflow-y: auto; overflow-anchor: none; position: relative; }
      .row { height: 100px; box-sizing: border-box; border-bottom: 1px solid #ddd; }
    </style></head><body>
      <div data-slot="community-conversation-surface" data-channel-id="${SCROLL_BENCH_CHANNEL_ID}">
        <div class="scroller" data-testid="community-message-scroller">
          <div id="spacer-top" style="height:0px"></div>
          <div id="rows"></div>
        </div>
      </div>
      <script>
        const scroller = document.querySelector('[data-testid="community-message-scroller"]')
        const rows = document.getElementById('rows')
        for (let i = 1; i <= 20; i++) {
          const el = document.createElement('div')
          el.className = 'row'
          el.setAttribute('data-msg-id', 'm_' + i)
          el.innerHTML = i === 3 ? '<iframe srcdoc="<p>preview</p>"></iframe>' : ('Row ' + i)
          rows.appendChild(el)
        }
        window.__ALLOW_PAGINATION__ = true
        let paginated = false
        scroller.addEventListener('scroll', () => {
          if (!window.__ALLOW_PAGINATION__ || paginated || scroller.scrollTop > 5) return
          paginated = true
          const prevHeight = scroller.scrollHeight
          for (let i = 0; i < 3; i++) {
            const el = document.createElement('div')
            el.className = 'row'
            el.setAttribute('data-msg-id', 'older_auto_' + i)
            el.textContent = 'Older auto ' + i
            rows.prepend(el)
          }
          scroller.scrollTop += (scroller.scrollHeight - prevHeight)
        })
      </script>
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
    await installScrollBenchObserver(page)
    await page.goto(`http://127.0.0.1:${port}/`)

    // 1. Viewport-only blanking (offscreen rows stay connected in DOM while visible viewport is blank!) + iframe remount
    await page.evaluate(cid => window.__SCROLL_BENCH__.prepareTicker(cid), SCROLL_BENCH_CHANNEL_ID)
    const startTs = await page.evaluate(cid => window.__SCROLL_BENCH__.startLeg(cid), SCROLL_BENCH_CHANNEL_ID)
    await page.evaluate(() => new Promise(resolve => {
      // Push all connected rows below the 400px viewport via top spacer -> 0 rows visible in viewport, 20 rows still connected!
      document.getElementById('spacer-top').style.height = '600px'
      const frame = document.querySelector('iframe')
      const parent = frame.parentElement
      frame.remove()
      requestAnimationFrame(() => requestAnimationFrame(() => {
        parent.appendChild(frame)
        document.getElementById('spacer-top').style.height = '0px'
        requestAnimationFrame(() => resolve())
      }))
    }))
    const collected = await page.evaluate(ts => window.__SCROLL_BENCH__.stopLeg(ts, { inspectWaapi: false }), startTs)
    assert.ok(collected.blankFrameCount >= 1, `Expected viewport-only blankFrameCount >= 1, got ${collected.blankFrameCount}`)
    assert.ok(collected.observedIframeCount >= 1, `Expected observedIframeCount >= 1, got ${collected.observedIframeCount}`)
    assert.ok(collected.iframeRemountCount >= 1, `Expected iframeRemountCount >= 1, got ${collected.iframeRemountCount}`)

    // 2. Default non-custom-trigger pagination path starting from BOTTOM of scroller
    await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="community-message-scroller"]')
      scroller.scrollTop = scroller.scrollHeight
    })
    const autoJump = await measurePaginationScrollJump(page, {
      channelId: SCROLL_BENCH_CHANNEL_ID,
      timeoutMs: 3000,
    })
    assert.equal(autoJump.ok, true, `Expected default pagination path ok=true, got ${JSON.stringify(autoJump)}`)
    assert.equal(autoJump.prependedRows, 3)
    assert.ok(autoJump.scrollJumpPx <= 1, `Expected compensated default pagination jump <= 1px, got ${autoJump.scrollJumpPx}`)

    // 3. Timeout with NO prepend must fail closed (reason: pagination-did-not-trigger), never false-green ok:true!
    await page.evaluate(() => { window.__ALLOW_PAGINATION__ = false })
    const noPrepend = await measurePaginationScrollJump(page, {
      channelId: SCROLL_BENCH_CHANNEL_ID,
      timeoutMs: 300,
    })
    assert.equal(noPrepend.ok, false)
    assert.equal(noPrepend.reason, 'pagination-did-not-trigger')
    assert.equal(noPrepend.scrollJumpPx, null)

    // 4. Budget fail-closed checks: 0 samples -> fail; 0 observed iframes -> fail; >8px jump -> fail
    const zeroSamples = evaluateScrollBenchBudget({}, { enforceBudget: true })
    assert.equal(zeroSamples.passed, false)
    assert.match(zeroSamples.violations[0], /No successful scroll samples/)

    const zeroIframes = evaluateScrollBenchBudget({
      'scroll-up': {
        control: {
          n: 1,
          frameIntervalP95Ms: { p95: 16.6 },
          loafMaxMs: { max: 20 },
          blankFrameCount: { max: 0 },
          observedIframeCount: { max: 0 },
          iframeRemountCount: { max: 0 },
        },
      },
    }, { enforceBudget: true })
    assert.equal(zeroIframes.passed, false)
    assert.match(zeroIframes.violations[0], /No HTML preview <iframe> was observed/)

    const passingBudget = evaluateScrollBenchBudget({
      'scroll-up': {
        control: {
          n: 1,
          frameIntervalP95Ms: { p95: 16.6 },
          loafMaxMs: { max: 20 },
          blankFrameCount: { max: 0 },
          observedIframeCount: { max: 1 },
          iframeRemountCount: { max: 0 },
        },
      },
    }, { paginationJump: autoJump, enforceBudget: true })
    assert.equal(passingBudget.passed, true)

    const report = summarizeScrollBench({
      metadata: {
        runId: 'sb-test',
        startedAt: '2026-12-23T00:00:00Z',
        finishedAt: '2026-12-23T00:00:10Z',
        elapsedMs: 10000,
        pageErrors: 0,
        config: { baseUrl: 'http://127.0.0.1:3000', channelId: SCROLL_BENCH_CHANNEL_ID, pairs: 1, wheelSteps: 20, arrivalIntervalMs: 400, enforceBudget: true },
        environment: { paginationJump: noPrepend },
      },
      samples: [],
    })
    assert.equal(report.status, 'failed')
    const md = scrollBenchMarkdown(report)
    assert.match(md, /## Pagination Scroll-Jump Oracle/)
    assert.match(md, /## Performance Budget Gate/)

    await context.close()
  } finally {
    if (browser) await browser.close().catch(() => {})
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
})
