import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import http from 'node:http'
import { chromium } from 'playwright'
import { resolveChromiumExecutablePath } from './_chromium-helper.mjs'
import { attachNetworkTracker } from '../src/route-bench/browser-observer.mjs'
import { messageEvents } from '../src/client.mjs'
import { SCROLL_BENCH_CHANNEL_ID } from '../src/scroll-bench/constants.mjs'
import {
  executeScrollJourney,
  findSafeWheelTargetPoint,
  installScrollBenchObserver,
  parseScrollControlAriaLabel,
  preloadRichWindowAndLocateAnchor,
  readScrollControlStateInPage,
  waitForNumberFlowSettled,
} from '../src/scroll-bench/browser-probe.mjs'
import { waitConversationReady } from '../src/scroll-bench/scroll-oracle.mjs'

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  let header
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length])
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([header, payload])
}

test('Loopback 127.0.0.1:0 Chromium control proves light-DOM number-ticker oracle, zero DOM/WAAPI polling in timed legs, settle, WAAPI, WS, and bidirectional scroll', async () => {
  const wsSockets = new Set()
  const server = http.createServer((request, response) => {
    const urlPath = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    if (urlPath === '/fixture') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; height: 100%; font-family: sans-serif; }
  .shell { display: flex; height: 900px; width: 1440px; }
  .primary { position: relative; flex: 1; display: flex; flex-direction: column; height: 900px; }
  .scroller { flex: 1; overflow-y: auto; position: relative; padding-left: 48px; }
  .row { height: 120px; box-sizing: border-box; border-bottom: 1px solid #eee; padding: 8px 16px; }
  .nested-code { overflow-y: auto; height: 40px; width: 200px; }
  .nested-inner { height: 160px; }
  .footer { position: relative; height: 72px; border-top: 1px solid #ddd; display: flex; align-items: center; justify-content: center; }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px; border-radius: 999px; border: 1px solid #ccc; background: #fff; cursor: pointer; }
  .ticker { display: inline-flex; align-items: center; line-height: 1; font-variant-numeric: tabular-nums; }
  .ticker-track { display: inline-flex; align-items: center; }
  .ticker-slot { position: relative; display: inline-flex; height: 1.15em; align-items: center; justify-content: center; overflow-y: clip; line-height: 1; }
  .ticker-active { display: inline-block; line-height: 1; }
  .split { width: 300px; border-left: 1px solid #ddd; }
</style>
</head>
<body>
<div class="shell">
  <div class="primary" data-slot="community-conversation-surface" data-channel-id="${SCROLL_BENCH_CHANNEL_ID}">
    <div class="scroller" data-testid="community-message-scroller">
      <div data-message-list-content data-initial-position-phase="revealed" data-read-position-ready="true">
        <div id="rows" data-message-rows></div>
      </div>
    </div>
    <div class="footer" data-slot="community-conversation-footer">
      <div id="accessory" data-testid="community-composer-accessory-rail"></div>
      <div data-testid="community-composer-input"><div contenteditable="true"></div></div>
    </div>
  </div>
  <div class="split" data-testid="community-thread-split-panel">
    <div data-slot="community-conversation-surface" data-channel-id="${SCROLL_BENCH_CHANNEL_ID}">
      <button data-testid="community-scroll-to-present" aria-label="Scroll to bottom, 999 more below">999</button>
    </div>
  </div>
</div>
<script type="module">
  const formatter = new Intl.NumberFormat();
  const scroller = document.querySelector('[data-testid="community-message-scroller"]');
  const rowsEl = document.getElementById('rows');
  const accessoryEl = document.getElementById('accessory');
  let totalRows = 120;
  const ROW_H = 120;

  function appendRow(id, text) {
    const div = document.createElement('div');
    div.className = 'row';
    div.dataset.msgId = id;
    div.innerHTML = '<div>' + text + '</div><div class="nested-code"><div class="nested-inner">code</div></div>';
    rowsEl.appendChild(div);
  }

  for (let i = 1; i <= totalRows; i++) {
    appendRow('lt_scroll_msg_' + String(i).padStart(4, '0'), 'Rich message #' + i);
  }
  scroller.scrollTop = scroller.scrollHeight;

  function createLightDomTicker() {
    const host = document.createElement('span');
    host.dataset.slot = 'number-ticker';
    host.className = 'ticker';
    const track = document.createElement('span');
    track.setAttribute('aria-hidden', 'true');
    track.className = 'ticker-track';
    host.appendChild(track);
    let prevValue = null;
    let prevChars = new Map();
    let rollId = 0;
    let activeRoll = null;

    function cancelRoll() {
      rollId += 1;
      if (!activeRoll) return;
      for (const anim of activeRoll.animations) {
        try { anim.cancel(); } catch {}
      }
      for (const ghost of activeRoll.ghosts) ghost.remove();
      activeRoll = null;
    }

    function update(nextValue) {
      const formatted = formatter.format(nextValue);
      host.setAttribute('aria-label', formatted);
      const chars = Array.from(formatted);
      const nextMap = new Map();
      const tokens = chars.map((ch, idx) => {
        const key = 'pos:' + (chars.length - 1 - idx);
        nextMap.set(key, ch);
        return { key, ch };
      });
      const wasInitial = prevValue === null;
      const direction = wasInitial || nextValue >= prevValue ? 1 : -1;
      const oldChars = prevChars;
      prevValue = nextValue;
      prevChars = nextMap;

      cancelRoll();
      track.textContent = '';
      const animations = [];
      const ghosts = [];
      const currentRollId = rollId;
      for (const token of tokens) {
        const slot = document.createElement('span');
        slot.className = 'ticker-slot';
        slot.dataset.tickerSlot = token.key;
        const active = document.createElement('span');
        active.className = 'ticker-active';
        active.dataset.tickerPart = 'active';
        active.textContent = token.ch;
        slot.appendChild(active);
        track.appendChild(slot);

        if (!wasInitial && oldChars.get(token.key) !== token.ch) {
          const prevChar = oldChars.get(token.key);
          if (prevChar !== undefined) {
            const ghost = document.createElement('span');
            ghost.setAttribute('aria-hidden', 'true');
            ghost.dataset.tickerPart = 'exiting';
            ghost.textContent = prevChar;
            ghost.style.position = 'absolute';
            ghost.style.inset = '0';
            ghost.style.pointerEvents = 'none';
            slot.appendChild(ghost);
            ghosts.push(ghost);
            animations.push(
              ghost.animate(
                [{ transform: 'translate3d(0, 0%, 0)' }, { transform: 'translate3d(0, ' + (direction > 0 ? '-100%' : '100%') + ', 0)' }],
                { duration: 260, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'none' },
              ),
              ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: 'ease-out', fill: 'none' }),
            );
          }
          animations.push(
            active.animate(
              [{ transform: 'translate3d(0, ' + (direction > 0 ? '100%' : '-100%') + ', 0)' }, { transform: 'translate3d(0, 0%, 0)' }],
              { duration: 260, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'none' },
            ),
            active.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out', fill: 'none' }),
          );
        }
      }
      if (animations.length > 0) {
        activeRoll = { rollId: currentRollId, animations, ghosts };
        host.dispatchEvent(new CustomEvent('animationsstart'));
        Promise.allSettled(animations.map(a => a.finished)).then(() => {
          for (const ghost of ghosts) ghost.remove();
          if (rollId !== currentRollId || activeRoll?.rollId !== currentRollId) return;
          activeRoll = null;
          host.dispatchEvent(new CustomEvent('animationsfinish'));
        });
      }
    }

    return { host, update };
  }

  let pillBtn = null;
  let tickerApi = null;
  let lastCount = 0;

  function computeBelow() {
    const dist = Math.max(0, scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
    if (dist <= 40) return 0;
    return Math.max(1, Math.ceil(dist / ROW_H));
  }

  function renderPill() {
    const count = computeBelow();
    if (count <= 0) {
      if (pillBtn) { pillBtn.remove(); pillBtn = null; tickerApi = null; lastCount = 0; }
      return;
    }
    if (!pillBtn) {
      pillBtn = document.createElement('button');
      pillBtn.type = 'button';
      pillBtn.className = 'pill';
      pillBtn.dataset.testid = 'community-scroll-to-present';
      pillBtn.addEventListener('click', () => {
        scroller.scrollTop = scroller.scrollHeight;
        renderPill();
      });
      tickerApi = createLightDomTicker();
      pillBtn.appendChild(tickerApi.host);
      accessoryEl.appendChild(pillBtn);
    }
    pillBtn.setAttribute('aria-label', 'Scroll to bottom, ' + count + ' more below');
    if (count !== lastCount) {
      lastCount = count;
      tickerApi.update(count);
    }
  }

  scroller.addEventListener('scroll', () => renderPill());

  const ws = new WebSocket('ws://' + location.host + '/ws');
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'community:message.create') {
      totalRows += 1;
      appendRow(msg.message.id, msg.message.content);
      renderPill();
    }
  });
</script>
</body>
</html>`)
      return
    }
    response.writeHead(404)
    response.end('not found')
  })

  server.on('upgrade', (request, socket) => {
    const key = request.headers['sec-websocket-key']
    if (!key) { socket.destroy(); return }
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    wsSockets.add(socket)
    socket.on('close', () => wsSockets.delete(socket))
    socket.write(encodeWsTextFrame(JSON.stringify({ type: 'auth.ok' })))
  })

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  const executablePath = await resolveChromiumExecutablePath()
  let browser = null
  try {
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
    const page = await context.newPage()
    const wsTracker = { wsReady: false, wsDrops: 0, receivedById: new Map(), receivedByNonce: new Map() }
    page.on('websocket', socket => {
      socket.on('framereceived', ({ payload }) => {
        if (typeof payload !== 'string') return
        const parsed = JSON.parse(payload)
        if (parsed?.type === 'auth.ok') { wsTracker.wsReady = true; return }
        for (const ev of messageEvents(parsed)) {
          if (ev.channelId !== SCROLL_BENCH_CHANNEL_ID) continue
          if (ev.message?.id) wsTracker.receivedById.set(ev.message.id, performance.now())
          if (ev.message?.clientNonce) wsTracker.receivedByNonce.set(ev.message.clientNonce, performance.now())
        }
      })
    })
    await installScrollBenchObserver(page)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Performance.enable')
    await cdp.send('Network.enable')
    const network = attachNetworkTracker(cdp)

    await page.goto(`${baseUrl}/fixture`, { waitUntil: 'domcontentloaded' })
    const wsDeadline = performance.now() + 5000
    while (!wsTracker.wsReady && performance.now() < wsDeadline) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(wsTracker.wsReady, true)

    // Verify safe wheel point avoids nested scrollable .nested-code
    const wheelPoint = await findSafeWheelTargetPoint(page, SCROLL_BENCH_CHANNEL_ID)
    assert.equal(wheelPoint.ok, true)

    // Detach and prove light-DOM [data-ticker-part="active"] excludes ephemeral [data-ticker-part="exiting"] ghosts mid-roll
    await page.mouse.move(wheelPoint.x, wheelPoint.y)
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -240)
    await new Promise(r => setTimeout(r, 40))

    const rawDiagnostics = await page.evaluate((cid) => {
      const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
        .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
      const btn = surface.querySelector('[data-testid="community-scroll-to-present"]')
      const ticker = btn.querySelector('[data-slot="number-ticker"]')
      return {
        hasTicker: Boolean(ticker),
        exitingGhostCount: ticker.querySelectorAll('[data-ticker-part="exiting"]').length,
        rawText: ticker.textContent,
        activeText: [...ticker.querySelectorAll('[data-ticker-part="active"]')].map(n => n.textContent).join(''),
      }
    }, SCROLL_BENCH_CHANNEL_ID)
    assert.equal(rawDiagnostics.hasTicker, true)
    assert.ok(rawDiagnostics.exitingGhostCount >= 1, 'Expected ephemeral exiting ghost digits mid-roll')
    assert.notEqual(rawDiagnostics.rawText, rawDiagnostics.activeText)

    const oracleState = await page.evaluate(readScrollControlStateInPage, { channelId: SCROLL_BENCH_CHANNEL_ID })
    assert.equal(oracleState.visible, true)
    assert.equal(oracleState.mode, 'scroll')
    assert.equal(oracleState.numberFlowVisible, true)
    assert.equal(oracleState.renderedCount, oracleState.ariaCount)
    assert.notEqual(oracleState.renderedCount, 999)
    assert.deepEqual(parseScrollControlAriaLabel(oracleState.ariaLabel), { mode: 'scroll', count: oracleState.ariaCount })

    const settled = await waitForNumberFlowSettled(page, SCROLL_BENCH_CHANNEL_ID, 1200)
    assert.equal(settled.activeAnimations, 0)
    const settledGhosts = await page.evaluate((cid) => {
      const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
        .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
      const ticker = surface.querySelector('[data-testid="community-scroll-to-present"] [data-slot="number-ticker"]')
      return {
        exitingCount: ticker.querySelectorAll('[data-ticker-part="exiting"]').length,
        textContent: ticker.textContent,
      }
    }, SCROLL_BENCH_CHANNEL_ID)
    assert.equal(settledGhosts.exitingCount, 0)
    assert.equal(settledGhosts.textContent, String(settled.renderedCount))

    // Prove rafTick makes ZERO DOM queries, ZERO .closest() calls, and ZERO getAnimations() calls across frames
    const rafDomStats = await page.evaluate(async (cid) => {
      window.__SCROLL_BENCH__.prepareTicker(cid)
      let qsaCalls = 0
      let closestCalls = 0
      let getAnimationsCalls = 0
      const origQsa = Document.prototype.querySelectorAll
      const origClosest = Element.prototype.closest
      const origElGetAnims = Element.prototype.getAnimations
      const origShadowGetAnims = ShadowRoot.prototype.getAnimations
      Document.prototype.querySelectorAll = function (...args) {
        qsaCalls += 1
        return origQsa.apply(this, args)
      }
      Element.prototype.closest = function (...args) {
        closestCalls += 1
        return origClosest.apply(this, args)
      }
      Element.prototype.getAnimations = function (...args) {
        getAnimationsCalls += 1
        return origElGetAnims.apply(this, args)
      }
      ShadowRoot.prototype.getAnimations = function (...args) {
        getAnimationsCalls += 1
        return origShadowGetAnims.apply(this, args)
      }
      try {
        const startTs = window.__SCROLL_BENCH__.startLeg()
        await new Promise(r => setTimeout(r, 180))
        const collected = window.__SCROLL_BENCH__.stopLeg(startTs, { inspectWaapi: false })
        return {
          frames: collected.frameTimestamps.length,
          qsaCalls,
          closestCalls,
          getAnimationsCalls,
        }
      } finally {
        Document.prototype.querySelectorAll = origQsa
        Element.prototype.closest = origClosest
        Element.prototype.getAnimations = origElGetAnims
        ShadowRoot.prototype.getAnimations = origShadowGetAnims
        window.__SCROLL_BENCH__.finalizeTicker(cid)
      }
    }, SCROLL_BENCH_CHANNEL_ID)
    assert.ok(rafDomStats.frames >= 5, `Expected >= 5 rAF frames, got ${rafDomStats.frames}`)
    assert.equal(rafDomStats.qsaCalls, 0)
    assert.equal(rafDomStats.closestCalls, 0)
    assert.equal(rafDomStats.getAnimationsCalls, 0)

    // Spy on page.evaluate during executeScrollJourney to prove 0 DOM/layout polls inside scroll-up, stationary-hold, and scroll-down
    let inTimedLeg = false
    const evalsInsideLegs = []
    let currentLegEvalCount = 0
    const origEvaluate = page.evaluate.bind(page)
    page.evaluate = async function wrappedEvaluate(fn, ...args) {
      const fnStr = typeof fn === 'function' ? fn.toString() : String(fn)
      if (fnStr.includes('window.__SCROLL_BENCH__.startLeg')) {
        inTimedLeg = true
        currentLegEvalCount = 0
        return origEvaluate(fn, ...args)
      }
      if (fnStr.includes('window.__SCROLL_BENCH__.stopLeg')) {
        inTimedLeg = false
        evalsInsideLegs.push(currentLegEvalCount)
        return origEvaluate(fn, ...args)
      }
      if (inTimedLeg) {
        currentLegEvalCount += 1
      }
      return origEvaluate(fn, ...args)
    }

    let msgCounter = 0
    const sendArrivalFn = async ({ content, nonce }) => {
      msgCounter += 1
      const messageId = `live_loopback_${msgCounter}`
      const frame = JSON.stringify({
        type: 'community:message.create',
        channelId: SCROLL_BENCH_CHANNEL_ID,
        message: { id: messageId, content, clientNonce: nonce },
      })
      for (const sock of wsSockets) sock.write(encodeWsTextFrame(frame))
      return { messageId }
    }

    const session = { page, cdp, network, wsTracker }
    const controlRun = await executeScrollJourney({
      session,
      baseUrl,
      channelId: SCROLL_BENCH_CHANNEL_ID,
      peerAccounts: [{ userId: 'lt_scroll_u_0002' }],
      condition: 'control',
      pairIndex: 0,
      runId: 'loopback-test-run',
      wheelPoint,
      fixedStartTop: 12000,
      effectiveWheelSteps: 16,
      wheelStepPx: 240,
      wheelStepIntervalMs: 18,
      arrivalIntervalMs: 250,
      nominalFrameBudgetMs: 16.67,
      timeoutMs: 10000,
      sendArrivalFn,
    })
    assert.equal(controlRun.ok, true, `Control failed: ${controlRun.error}`)
    assert.equal(controlRun.tickerVerification.stationaryHold.delta, 0)
    // Control legs: scroll-up=0, stationary-hold=0, scroll-down=0, return-to-present=1 (MutationObserver unmount waiter)
    assert.deepEqual(evalsInsideLegs.slice(0, 4), [0, 0, 0, 1])

    const arrivalsRun = await executeScrollJourney({
      session,
      baseUrl,
      channelId: SCROLL_BENCH_CHANNEL_ID,
      peerAccounts: [{ userId: 'lt_scroll_u_0002' }],
      condition: 'arrivals',
      pairIndex: 0,
      runId: 'loopback-test-run',
      wheelPoint,
      fixedStartTop: 12000,
      effectiveWheelSteps: 16,
      wheelStepPx: 240,
      wheelStepIntervalMs: 18,
      arrivalIntervalMs: 250,
      nominalFrameBudgetMs: 16.67,
      timeoutMs: 10000,
      sendArrivalFn,
    })
    assert.equal(arrivalsRun.ok, true, `Arrivals failed: ${arrivalsRun.error}`)
    assert.equal(arrivalsRun.tickerVerification.stationaryHold.delta, 3)
    assert.equal(arrivalsRun.tickerVerification.returnToPresentCleared, true)
    assert.equal(arrivalsRun.tickerVerification.lastArrivalVisibleOnReturn, true)
    assert.ok(arrivalsRun.arrivals.wsReceivedInBrowser >= 3)
    assert.ok(arrivalsRun.legs['stationary-hold'].tickerAnimation.animationsStartCount >= 1)
    assert.equal(arrivalsRun.legs['stationary-hold'].tickerAnimation.waapiActiveSeen, true)
    // Arrivals legs: scroll-up=0, stationary-hold=0, scroll-down=0, return-to-present=1
    assert.deepEqual(evalsInsideLegs.slice(4, 8), [0, 0, 0, 1])

    page.evaluate = origEvaluate
    network.detach()
    await context.close()
  } finally {
    if (browser) await browser.close().catch(() => {})
    for (const sock of wsSockets) sock.destroy()
    server.closeAllConnections?.()
    await new Promise(resolveClose => server.close(resolveClose))
  }
})

test('preloadRichWindowAndLocateAnchor counts cursor HTTP responses on a virtualized list (>500ms TTFB) and hides scroll-to-present before anchoring', async () => {
  const olderRequests = []
  const server = http.createServer((request, response) => {
    const parsedUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (parsedUrl.pathname === `/api/community/channels/${SCROLL_BENCH_CHANNEL_ID}/messages`) {
      const cursor = parsedUrl.searchParams.get('cursor')
      if (cursor) olderRequests.push(cursor)
      // Simulate realistic >500ms Staging TTFB to prove no blind 450ms sleep race
      setTimeout(() => {
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ ok: true, cursor, added: 50 }))
      }, 550)
      return
    }
    if (parsedUrl.pathname === '/virtualized') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; height: 100%; font-family: sans-serif; }
  .primary { display: flex; flex-direction: column; height: 900px; width: 1440px; }
  .scroller { flex: 1; overflow-y: auto; position: relative; }
  .spacer { position: relative; width: 100%; }
  .row { position: absolute; left: 0; right: 0; height: 120px; box-sizing: border-box; border-bottom: 1px solid #eee; padding: 8px 16px; }
  .footer { height: 72px; border-top: 1px solid #ddd; display: flex; align-items: center; justify-content: center; }
  .pill { padding: 4px 12px; border-radius: 999px; border: 1px solid #ccc; background: #fff; }
</style>
</head>
<body>
<div class="primary" data-slot="community-conversation-surface" data-channel-id="${SCROLL_BENCH_CHANNEL_ID}">
  <div class="scroller" data-testid="community-message-scroller">
    <div data-message-list-content data-initial-position-phase="revealed" data-read-position-ready="true">
      <div id="spacer" class="spacer"></div>
    </div>
  </div>
  <div class="footer">
    <div id="accessory"></div>
    <div data-testid="community-composer-input"><div contenteditable="true"></div></div>
  </div>
</div>
<script>
  const CHANNEL_ID = ${JSON.stringify(SCROLL_BENCH_CHANNEL_ID)};
  const scroller = document.querySelector('[data-testid="community-message-scroller"]');
  const spacer = document.getElementById('spacer');
  const accessory = document.getElementById('accessory');
  const ROW_H = 120;
  const WINDOW_SIZE = 18;
  let totalLoaded = 50; // starts with messages 351..400
  let fetchedPages = 0;
  let fetching = false;
  let pillBtn = null;
  let hideTimer = null;

  function renderVirtualWindow() {
    spacer.style.height = (totalLoaded * ROW_H) + 'px';
    const firstIndex = Math.max(0, Math.min(totalLoaded - WINDOW_SIZE, Math.floor(scroller.scrollTop / ROW_H) - 2));
    const lastIndex = Math.min(totalLoaded, firstIndex + WINDOW_SIZE);
    const startMsgNum = 400 - totalLoaded + 1;
    spacer.innerHTML = '';
    for (let i = firstIndex; i < lastIndex; i++) {
      const msgNum = startMsgNum + i;
      const div = document.createElement('div');
      div.className = 'row';
      div.dataset.msgId = 'lt_scroll_msg_' + String(msgNum).padStart(4, '0');
      div.style.top = (i * ROW_H) + 'px';
      div.textContent = 'Virtualized row #' + msgNum;
      spacer.appendChild(div);
    }
  }

  function updatePill() {
    const dist = Math.max(0, scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
    if (dist > 40) {
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
      if (!pillBtn) {
        pillBtn = document.createElement('button');
        pillBtn.className = 'pill';
        pillBtn.dataset.testid = 'community-scroll-to-present';
        pillBtn.setAttribute('aria-label', 'Scroll to bottom, 10 more below');
        pillBtn.textContent = '10';
        accessory.appendChild(pillBtn);
      }
    } else if (pillBtn && !hideTimer) {
      // Delay pill hide slightly to prove preload waits for scroll-to-present to clear
      hideTimer = setTimeout(() => {
        if (pillBtn) { pillBtn.remove(); pillBtn = null; }
        hideTimer = null;
      }, 80);
    }
  }

  async function maybeFetchOlder() {
    if (fetching || fetchedPages >= 4 || scroller.scrollTop > 220) return;
    fetching = true;
    const nextPage = fetchedPages + 1;
    try {
      const res = await fetch('/api/community/channels/' + encodeURIComponent(CHANNEL_ID) + '/messages?cursor=page_' + nextPage);
      if (res.ok) {
        await res.json();
        fetchedPages += 1;
        totalLoaded += 50;
        const addedPx = 50 * ROW_H;
        renderVirtualWindow();
        scroller.scrollTop += addedPx;
        renderVirtualWindow();
        updatePill();
      }
    } finally {
      fetching = false;
    }
  }

  scroller.addEventListener('scroll', () => {
    renderVirtualWindow();
    updatePill();
    maybeFetchOlder();
  });

  renderVirtualWindow();
  scroller.scrollTop = scroller.scrollHeight;
  renderVirtualWindow();
</script>
</body>
</html>`)
      return
    }
    response.writeHead(404)
    response.end('not found')
  })

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  const executablePath = await resolveChromiumExecutablePath()
  let browser = null
  try {
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
    const page = await context.newPage()
    await page.goto(`${baseUrl}/virtualized`, { waitUntil: 'domcontentloaded' })
    const wheelPoint = await findSafeWheelTargetPoint(page, SCROLL_BENCH_CHANNEL_ID)

    const anchor = await preloadRichWindowAndLocateAnchor(page, {
      channelId: SCROLL_BENCH_CHANNEL_ID,
      preloadPages: 5,
      wheelPoint,
      timeoutMs: 10000,
    })

    assert.equal(olderRequests.length, 4)
    assert.equal(anchor.preloadedOlderPages, 4)
    assert.ok(anchor.loadedMessageCount <= 20, `Expected virtualized DOM <= 20 rows, got ${anchor.loadedMessageCount}`)
    assert.equal(anchor.scrollHeight, 250 * 120)
    assert.ok(anchor.seededAnchorTop !== null && anchor.seededAnchorTop > 20000)

    const finalPillState = await page.evaluate(readScrollControlStateInPage, { channelId: SCROLL_BENCH_CHANNEL_ID })
    assert.equal(finalPillState.visible, false)

    await context.close()
  } finally {
    if (browser) await browser.close().catch(() => {})
    server.closeAllConnections?.()
    await new Promise(resolveClose => server.close(resolveClose))
  }
})

test('Legacy Shadow DOM <number-flow-react> fallback still reads active digits, latches WAAPI via animationsstart, and settles', async () => {
  const server = http.createServer((request, response) => {
    const urlPath = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    if (urlPath === '/legacy-shadow') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body>
<div data-slot="community-conversation-surface" data-channel-id="${SCROLL_BENCH_CHANNEL_ID}" style="width:400px;height:200px">
  <button id="pill" data-testid="community-scroll-to-present" aria-label="Scroll to bottom, 12 more below" style="display:inline-flex;padding:4px 12px">
    <number-flow-react id="nf" style="display:inline-block"></number-flow-react>
  </button>
</div>
<script>
  class LegacyNumberFlowStub extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._section = document.createElement('span');
      this._section.className = 'section';
      this.shadowRoot.appendChild(this._section);
    }
    setCount(nextCount, animate = false) {
      this._section.innerHTML = '';
      for (const ch of String(nextCount)) {
        const digit = document.createElement('span');
        digit.className = 'digit';
        const active = document.createElement('span');
        active.className = 'digit__num';
        active.textContent = ch;
        const inert = document.createElement('span');
        inert.className = 'digit__num';
        inert.setAttribute('inert', '');
        inert.textContent = '9';
        digit.append(active, inert);
        this._section.appendChild(digit);
        if (animate) {
          active.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, fill: 'none' });
        }
      }
      if (animate) {
        this.dispatchEvent(new CustomEvent('animationsstart'));
        setTimeout(() => this.dispatchEvent(new CustomEvent('animationsfinish')), 200);
      }
    }
  }
  customElements.define('number-flow-react', LegacyNumberFlowStub);
  const nf = document.getElementById('nf');
  nf.setCount(12, false);
  window.__TRIGGER_LEGACY_TICK__ = (count) => {
    document.getElementById('pill').setAttribute('aria-label', 'Scroll to bottom, ' + count + ' more below');
    nf.setCount(count, true);
  };
</script>
</body>
</html>`)
      return
    }
    response.writeHead(404)
    response.end('not found')
  })

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  const executablePath = await resolveChromiumExecutablePath()
  let browser = null
  try {
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
    const context = await browser.newContext({ viewport: { width: 800, height: 400 }, serviceWorkers: 'block' })
    const page = await context.newPage()
    await installScrollBenchObserver(page)
    await page.goto(`${baseUrl}/legacy-shadow`, { waitUntil: 'domcontentloaded' })

    const initialState = await page.evaluate(readScrollControlStateInPage, { channelId: SCROLL_BENCH_CHANNEL_ID })
    assert.equal(initialState.visible, true)
    assert.equal(initialState.numberFlowVisible, true)
    assert.equal(initialState.renderedCount, 12)
    assert.equal(initialState.ariaCount, 12)

    const legResult = await page.evaluate(async (cid) => {
      window.__SCROLL_BENCH__.prepareTicker(cid)
      const startTs = window.__SCROLL_BENCH__.startLeg(cid)
      window.__TRIGGER_LEGACY_TICK__(15)
      await new Promise(r => setTimeout(r, 260))
      return window.__SCROLL_BENCH__.stopLeg(startTs)
    }, SCROLL_BENCH_CHANNEL_ID)

    assert.equal(legResult.ticker.animationsStartCount, 1)
    assert.equal(legResult.ticker.animationsFinishCount, 1)
    assert.equal(legResult.ticker.waapiActiveSeen, true)

    const settled = await waitForNumberFlowSettled(page, SCROLL_BENCH_CHANNEL_ID, 1000)
    assert.equal(settled.renderedCount, 15)
    assert.equal(settled.activeAnimations, 0)

    await context.close()
  } finally {
    if (browser) await browser.close().catch(() => {})
    server.closeAllConnections?.()
    await new Promise(resolveClose => server.close(resolveClose))
  }
})

test('waitConversationReady ignores lazy-image skeletons inside [data-msg-id] while blocking list-level skeletons', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><body>
      <div data-slot="community-conversation-surface" data-channel-id="${SCROLL_BENCH_CHANNEL_ID}" aria-busy="false">
        <div data-testid="community-message-scroller" style="height: 240px; overflow-y: auto">
          <div data-slot="skeleton" id="list-skeleton">loading list...</div>
          <div data-message-list-content data-initial-position-phase="revealed" data-read-position-ready="true">
            <div data-msg-id="lt_scroll_msg_0390" style="height: 40px">
              <div data-slot="skeleton" id="overscan-lazy-image-skeleton">pending lazy image</div>
            </div>
            <div data-msg-id="lt_scroll_msg_0400" style="height: 40px">visible tail message</div>
          </div>
        </div>
        <div data-testid="community-composer-input"><div contenteditable="true"></div></div>
      </div>
    </body></html>`)
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  const executablePath = await resolveChromiumExecutablePath()
  let browser = null
  try {
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
    const context = await browser.newContext({ viewport: { width: 800, height: 400 }, serviceWorkers: 'block' })
    const page = await context.newPage()
    await page.goto(`http://127.0.0.1:${port}/c/channels/srv/${SCROLL_BENCH_CHANNEL_ID}`, { waitUntil: 'domcontentloaded' })

    // List-level skeleton outside [data-msg-id] must keep waitConversationReady blocked.
    await assert.rejects(
      waitConversationReady(page, {
        channelId: SCROLL_BENCH_CHANNEL_ID,
        pathFragment: `/${SCROLL_BENCH_CHANNEL_ID}`,
        timeoutMs: 250,
      }),
    )

    // Removing the list-level skeleton while leaving the [data-msg-id] lazy-image skeleton must resolve immediately.
    await page.evaluate(() => document.getElementById('list-skeleton')?.remove())
    await waitConversationReady(page, {
      channelId: SCROLL_BENCH_CHANNEL_ID,
      pathFragment: `/${SCROLL_BENCH_CHANNEL_ID}`,
      timeoutMs: 2000,
    })
    assert.equal(await page.locator('#overscan-lazy-image-skeleton').count(), 1)

    await context.close()
  } finally {
    if (browser) await browser.close().catch(() => {})
    server.closeAllConnections?.()
    await new Promise(resolveClose => server.close(resolveClose))
  }
})
