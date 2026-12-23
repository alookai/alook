import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright'
import { resolveChromiumExecutablePath } from './_chromium-helper.mjs'
import { parseScrollBenchRunArgs } from '../src/scroll-bench/cli-args.mjs'
import {
  SCROLL_BENCH_CHANNEL_ID,
  SCROLL_BENCH_MESSAGE_COUNT,
  buildScrollBenchAccounts,
} from '../src/scroll-bench/constants.mjs'
import { evaluateScrollBenchBudget, scrollBenchMarkdown, summarizeScrollBench } from '../src/scroll-bench/report.mjs'
import {
  dispatchTouchSwipes,
  installScrollBenchObserver,
  measurePaginationScrollJump,
} from '../src/scroll-bench/scroll-oracle.mjs'
import {
  SCROLL_BENCH_RICH_PREVIEW_INSERT_AFTER_SEQ,
  buildScrollBenchSplitSeedPlan,
  buildScrollBenchTopology,
  seedScrollBench,
} from '../src/scroll-bench/seeder.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const MIGRATIONS_DIR = resolve(REPO_ROOT, 'src/web/migrations')

test('scroll-bench seeder includes inline HTML blocks and interactive decision_card archetypes', () => {
  const topology = buildScrollBenchTopology()
  assert.ok(topology.messages.some(m => m.content.includes('```html')), 'expected inline HTML archetype')
  assert.ok(topology.messages.some(m => m.type === 'question' && m.embedsJson?.includes('"decision_card"')), 'expected decision_card GenUI archetype')
})

test('scroll-bench split seed places API HTML/GenUI previews inside the active sweep band (seq 321-322) and passes D1 migrations', async () => {
  const topology = buildScrollBenchTopology()
  const accounts = buildScrollBenchAccounts({
    baseUrl: 'https://staging.alook.ai',
    sessionSeed: 'test-session-seed-for-scroll-bench',
    betterAuthSecret: 'test-auth-secret-for-scroll-bench',
  })
  const plan = buildScrollBenchSplitSeedPlan({ topology, accounts })
  assert.equal(plan.insertAfterSeq, SCROLL_BENCH_RICH_PREVIEW_INSERT_AFTER_SEQ)
  assert.ok(
    plan.insertAfterSeq >= 250 && plan.insertAfterSeq <= SCROLL_BENCH_MESSAGE_COUNT - 50,
    `Expected rich preview insert seq (${plan.insertAfterSeq}) inside the active warm 5-page sweep band`,
  )

  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON;')
    const migrationFiles = (await readdir(MIGRATIONS_DIR)).filter(f => f.endsWith('.sql')).sort()
    for (const file of migrationFiles) {
      db.exec(await readFile(join(MIGRATIONS_DIR, file), 'utf8'))
    }
    for (const chunkSql of plan.preRich.chunks) db.exec(chunkSql)

    // Simulate API message inserts landing at seq 321 (HTML preview) and seq 322 (GenUI preview)
    const preMax = db.prepare('SELECT MAX(seq) AS max_seq, MAX(created_at) AS max_ts FROM community_message WHERE channel_id = ?').get(SCROLL_BENCH_CHANNEL_ID)
    assert.equal(preMax.max_seq, 320)
    const apiTs1Ms = Date.parse(preMax.max_ts) + 1000
    const apiTs2Ms = Date.parse(preMax.max_ts) + 1500
    const insertApiMsg = db.prepare(
      'INSERT INTO community_message (id, channel_id, seq, author_id, content, type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    insertApiMsg.run('scroll_api_html_321', SCROLL_BENCH_CHANNEL_ID, 321, accounts[0].userId, 'Inline HTML preview', 'default', new Date(apiTs1Ms).toISOString())
    insertApiMsg.run('scroll_api_genui_322', SCROLL_BENCH_CHANNEL_ID, 322, accounts[1].userId, 'GenUI preview', 'default', new Date(apiTs2Ms).toISOString())

    const postRich = plan.buildPostRichChunks({ apiInsertedCount: 2, postBaseMs: apiTs2Ms + 1000 })
    for (const chunkSql of postRich.chunks) db.exec(chunkSql)

    const stats = db.prepare(
      'SELECT COUNT(*) AS cnt, MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM community_message WHERE channel_id = ?',
    ).get(SCROLL_BENCH_CHANNEL_ID)
    assert.equal(stats.cnt, SCROLL_BENCH_MESSAGE_COUNT)
    assert.equal(stats.min_seq, 1)
    assert.equal(stats.max_seq, SCROLL_BENCH_MESSAGE_COUNT)

    const channelRow = db.prepare('SELECT last_seq FROM community_channel WHERE id = ?').get(SCROLL_BENCH_CHANNEL_ID)
    assert.equal(channelRow.last_seq, SCROLL_BENCH_MESSAGE_COUNT)

    // Verify monotonic created_at across the SQL -> API -> SQL boundary
    const boundary = db.prepare(
      'SELECT seq, created_at FROM community_message WHERE channel_id = ? AND seq BETWEEN 320 AND 323 ORDER BY seq ASC',
    ).all(SCROLL_BENCH_CHANNEL_ID)
    assert.equal(boundary.length, 4)
    for (let i = 1; i < boundary.length; i++) {
      assert.ok(
        Date.parse(boundary[i].created_at) > Date.parse(boundary[i - 1].created_at),
        `Expected monotonic created_at from seq ${boundary[i - 1].seq} to ${boundary[i].seq}`,
      )
    }
  } finally {
    db.close()
  }

  // Verify seedScrollBench executes preRich -> API rich previews -> postRich in order and records seq 321/322
  const callOrder = []
  const result = await seedScrollBench({
    target: 'staging',
    remote: true,
    baseUrl: 'https://staging.alook.ai',
    repoRoot: REPO_ROOT,
    sessionSeed: 'test-session-seed-for-scroll-bench',
    authSecret: 'test-auth-secret-for-scroll-bench',
    executeWrangler: async ({ command, sqlFile }) => {
      if (command) {
        callOrder.push('discover')
        return { stdout: JSON.stringify([{ results: [] }]), stderr: '' }
      }
      if (sqlFile) {
        if (sqlFile.includes('seed-pre-')) callOrder.push('pre-rich')
        else if (sqlFile.includes('seed-post-')) callOrder.push('post-rich')
        else callOrder.push('sql-chunk')
      }
      return { stdout: JSON.stringify([{ results: [] }]), stderr: '' }
    },
    seedRichAttachmentsFn: async () => {
      callOrder.push('api-rich')
      return {
        seeded: true,
        htmlAttachmentId: 'att_html_321',
        htmlMessageId: 'msg_html_321',
        genUiAttachmentId: 'att_genui_322',
        genUiMessageId: 'msg_genui_322',
      }
    },
  })
  const preIdx = callOrder.indexOf('pre-rich')
  const apiIdx = callOrder.indexOf('api-rich')
  const postIdx = callOrder.indexOf('post-rich')
  assert.ok(preIdx >= 0 && apiIdx > preIdx && postIdx > apiIdx, `Expected pre-rich -> api-rich -> post-rich order, got ${JSON.stringify(callOrder)}`)
  assert.equal(result.richPreviews.htmlMessageSeq, 321)
  assert.equal(result.richPreviews.genUiMessageSeq, 322)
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

test('viewport-only blanking, mid-leg scroller remount counter preservation, 2.25x prefetch pagination oracle, and timeout fail-closed in Chromium', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><head><style>
      html, body { margin: 0; padding: 0; }
      .scroller { height: 400px; width: 600px; overflow-y: auto; overflow-anchor: none; position: relative; }
      .row { height: 100px; box-sizing: border-box; border-bottom: 1px solid #ddd; }
    </style></head><body>
      <div id="surface" data-slot="community-conversation-surface" data-channel-id="${SCROLL_BENCH_CHANNEL_ID}">
        <div class="scroller" data-testid="community-message-scroller">
          <div id="spacer-top" style="height:0px"></div>
          <div id="rows"></div>
        </div>
      </div>
      <script>
        function attachScrollListener(scroller) {
          scroller.addEventListener('scroll', () => {
            const threshold = scroller.clientHeight * 2.25
            if (!window.__ALLOW_PAGINATION__ || window.__PAGINATED__ || scroller.scrollTop > threshold) return
            window.__PAGINATED__ = true
            window.__PREPEND_CALLS__ = (window.__PREPEND_CALLS__ || 0) + 1
            window.__PREPEND_TRIGGER_TOP__ = scroller.scrollTop
            const rows = scroller.querySelector('#rows')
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
        }
        const initialScroller = document.querySelector('[data-testid="community-message-scroller"]')
        const initialRows = document.getElementById('rows')
        for (let i = 1; i <= 30; i++) {
          const el = document.createElement('div')
          el.className = 'row'
          el.setAttribute('data-msg-id', 'm_' + i)
          el.innerHTML = i === 3 ? '<iframe srcdoc="<p>preview</p>"></iframe>' : ('Row ' + i)
          initialRows.appendChild(el)
        }
        window.__ALLOW_PAGINATION__ = false
        window.__PAGINATED__ = false
        window.__PREPEND_CALLS__ = 0
        window.__PREPEND_TRIGGER_TOP__ = null
        attachScrollListener(initialScroller)
        window.__REPLACE_SCROLLER__ = () => {
          const surface = document.getElementById('surface')
          const oldScroller = surface.querySelector('[data-testid="community-message-scroller"]')
          const clone = oldScroller.cloneNode(true)
          oldScroller.replaceWith(clone)
          attachScrollListener(clone)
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

    // 1. Viewport-only blanking + iframe remount + mid-leg scroller replacement MUST preserve accumulated counts!
    await page.evaluate(cid => window.__SCROLL_BENCH__.prepareTicker(cid), SCROLL_BENCH_CHANNEL_ID)
    const startTs = await page.evaluate(cid => window.__SCROLL_BENCH__.startLeg(cid), SCROLL_BENCH_CHANNEL_ID)
    await page.evaluate(() => new Promise(resolve => {
      document.getElementById('spacer-top').style.height = '600px'
      const frame = document.querySelector('iframe')
      const parent = frame.parentElement
      frame.remove()
      requestAnimationFrame(() => requestAnimationFrame(() => {
        parent.appendChild(frame)
        document.getElementById('spacer-top').style.height = '0px'
        requestAnimationFrame(() => {
          // Replace the entire scroller mid-leg to exercise rafTick observer rebind
          window.__REPLACE_SCROLLER__()
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        })
      }))
    }))
    const collected = await page.evaluate(ts => window.__SCROLL_BENCH__.stopLeg(ts, { inspectWaapi: false }), startTs)
    assert.ok(collected.blankFrameCount >= 1, `Expected blankFrameCount >= 1 preserved after scroller remount, got ${collected.blankFrameCount}`)
    assert.ok(collected.observedIframeCount >= 1, `Expected observedIframeCount >= 1 preserved after scroller remount, got ${collected.observedIframeCount}`)
    assert.ok(collected.iframeRemountCount >= 1, `Expected iframeRemountCount >= 1 preserved after scroller remount, got ${collected.iframeRemountCount}`)

    // 2. Default non-custom-trigger pagination path starting from BOTTOM of a tall scroller (3000px > 2.25 * 400px = 900px)
    // Positioning must stop OUTSIDE 900px (no premature prepend!) and only cross into <=900px after capturing anchor.
    await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="community-message-scroller"]')
      scroller.scrollTop = scroller.scrollHeight
      window.__ALLOW_PAGINATION__ = true
      window.__PAGINATED__ = false
      window.__PREPEND_CALLS__ = 0
      window.__PREPEND_TRIGGER_TOP__ = null
    })
    const autoJump = await measurePaginationScrollJump(page, {
      channelId: SCROLL_BENCH_CHANNEL_ID,
      timeoutMs: 3000,
    })
    assert.equal(autoJump.ok, true, `Expected default pagination path ok=true, got ${JSON.stringify(autoJump)}`)
    assert.equal(autoJump.prependedRows, 3)
    assert.ok(autoJump.beforeScrollTop > 900, `Expected pre-trigger anchor capture outside 2.25*clientHeight (900px), got beforeScrollTop=${autoJump.beforeScrollTop}`)
    assert.ok(autoJump.scrollJumpPx <= 1, `Expected compensated default pagination jump <= 1px, got ${autoJump.scrollJumpPx}`)
    const prependCalls = await page.evaluate(() => window.__PREPEND_CALLS__)
    assert.equal(prependCalls, 1, 'Expected pagination to trigger exactly once after anchor capture')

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
