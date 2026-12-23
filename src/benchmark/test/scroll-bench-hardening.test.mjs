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
  })
  assert.equal(executed, 2)
  assert.equal(sent.length, 8) // 2 steps * (1 start + 2 moves + 1 end)
  assert.equal(sent[0].method, 'Input.dispatchTouchEvent')
  assert.equal(sent[0].params.type, 'touchStart')
  assert.equal(sent[0].params.touchPoints[0].y, 400)
  // Scrolling UP (deltaY = -120) drags finger DOWN (+120) -> 460, 520
  assert.equal(sent[1].params.type, 'touchMove')
  assert.equal(sent[1].params.touchPoints[0].y, 460)
  assert.equal(sent[2].params.type, 'touchMove')
  assert.equal(sent[2].params.touchPoints[0].y, 520)
  assert.equal(sent[3].params.type, 'touchEnd')
})

test('blankFrameCount, iframeRemountCount, and measurePaginationScrollJump detect real UX regressions in Chromium', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><head><style>
      html, body { margin: 0; padding: 0; }
      .scroller { height: 400px; width: 600px; overflow-y: auto; overflow-anchor: none; position: relative; }
      .row { height: 100px; box-sizing: border-box; border-bottom: 1px solid #ddd; }
    </style></head><body>
      <div data-slot="community-conversation-surface" data-channel-id="${SCROLL_BENCH_CHANNEL_ID}">
        <div class="scroller" data-testid="community-message-scroller">
          <div id="rows"></div>
        </div>
      </div>
      <script>
        const rows = document.getElementById('rows')
        for (let i = 1; i <= 10; i++) {
          const el = document.createElement('div')
          el.className = 'row'
          el.setAttribute('data-msg-id', 'm_' + i)
          el.innerHTML = i === 5 ? '<iframe srcdoc="<p>preview</p>"></iframe>' : ('Row ' + i)
          rows.appendChild(el)
        }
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

    // 1. Detect blanking frame + iframe remount during scroll leg
    const startTs = await page.evaluate(cid => window.__SCROLL_BENCH__.startLeg(cid), SCROLL_BENCH_CHANNEL_ID)
    await page.evaluate(() => new Promise(resolve => {
      const rows = document.getElementById('rows')
      const saved = rows.innerHTML
      rows.innerHTML = ''
      requestAnimationFrame(() => requestAnimationFrame(() => {
        rows.innerHTML = saved
        requestAnimationFrame(() => resolve())
      }))
    }))
    const collected = await page.evaluate(ts => window.__SCROLL_BENCH__.stopLeg(ts, { inspectWaapi: false }), startTs)
    assert.ok(collected.blankFrameCount >= 1, `Expected blankFrameCount >= 1, got ${collected.blankFrameCount}`)
    assert.ok(collected.iframeRemountCount >= 1, `Expected iframeRemountCount >= 1, got ${collected.iframeRemountCount}`)

    // 2. Pagination scroll-jump oracle: compensated prepend stays <= 8px
    await page.evaluate(() => {
      document.querySelector('[data-testid="community-message-scroller"]').scrollTop = 200
    })
    const stableJump = await measurePaginationScrollJump(page, {
      channelId: SCROLL_BENCH_CHANNEL_ID,
      triggerPrependFn: () => page.evaluate(() => {
        const scroller = document.querySelector('[data-testid="community-message-scroller"]')
        const rows = document.getElementById('rows')
        const prevHeight = scroller.scrollHeight
        for (let i = 0; i < 3; i++) {
          const el = document.createElement('div')
          el.className = 'row'
          el.setAttribute('data-msg-id', 'older_ok_' + i)
          el.textContent = 'Older ' + i
          rows.prepend(el)
        }
        scroller.scrollTop += (scroller.scrollHeight - prevHeight)
      }),
    })
    assert.equal(stableJump.ok, true)
    assert.ok(stableJump.scrollJumpPx <= 1, `Expected compensated scrollJumpPx <= 1, got ${stableJump.scrollJumpPx}`)

    // 3. Uncompensated prepend jumps by 300px (> 8px budget!)
    const badJump = await measurePaginationScrollJump(page, {
      channelId: SCROLL_BENCH_CHANNEL_ID,
      triggerPrependFn: () => page.evaluate(() => {
        const rows = document.getElementById('rows')
        for (let i = 0; i < 3; i++) {
          const el = document.createElement('div')
          el.className = 'row'
          el.setAttribute('data-msg-id', 'older_bad_' + i)
          el.textContent = 'Older bad ' + i
          rows.prepend(el)
        }
      }),
    })
    assert.equal(badJump.ok, true)
    assert.ok(badJump.scrollJumpPx > 100, `Expected uncompensated jump > 100px, got ${badJump.scrollJumpPx}`)

    const budgetCheck = evaluateScrollBenchBudget({
      'scroll-up': {
        control: {
          n: 1,
          frameIntervalP95Ms: { p95: 18 },
          loafMaxMs: { max: 40 },
          blankFrameCount: { max: collected.blankFrameCount },
          iframeRemountCount: { max: collected.iframeRemountCount },
        },
      },
    }, { paginationJump: badJump, enforceBudget: true })
    assert.equal(budgetCheck.passed, false)
    assert.equal(budgetCheck.violations.length, 3)

    const report = summarizeScrollBench({
      metadata: {
        runId: 'sb-test',
        startedAt: '2026-12-23T00:00:00Z',
        finishedAt: '2026-12-23T00:00:10Z',
        elapsedMs: 10000,
        pageErrors: 0,
        config: { baseUrl: 'http://127.0.0.1:3000', channelId: SCROLL_BENCH_CHANNEL_ID, pairs: 1, wheelSteps: 20, arrivalIntervalMs: 400, enforceBudget: true },
        environment: { paginationJump: badJump },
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
