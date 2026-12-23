import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright'
import { api, messageEvents } from '../client.mjs'
import { COMMUNITY_CONTRACT_VERSION } from '../community-contract.mjs'
import { round2, sanitizeAttributionText } from '../route-bench/attribution-sanitize.mjs'
import {
  attachNetworkTracker,
  extractLoafSummary,
} from '../route-bench/browser-observer.mjs'
import { sampleDomBreakdown } from '../route-bench/dom-memory.mjs'
import { extractLoafAttribution } from '../route-bench/loaf-attribution.mjs'
import { MOBILE_PROFILE } from '../route-bench/constants.mjs'
import {
  SCROLL_BENCH_CHANNEL_ID,
  SCROLL_BENCH_DEFAULTS,
  SCROLL_BENCH_SERVER_ID,
} from './constants.mjs'
import {
  buildCounterbalancedSchedule,
  calibrateFrameBudgetMs,
  computeCdpMetricsDelta,
  computeEffectiveWheelSteps,
  summarizeFrameIntervals,
} from './frame-metrics.mjs'
import {
  runScrollCpuProfile,
  runScrollTracePass,
} from './profiler.mjs'
import {
  assertVisibleScrollTicker,
  dispatchTouchSwipes,
  dispatchWheelTicks,
  emitMark,
  findSafeWheelTargetPoint,
  installScrollBenchObserver,
  measurePaginationScrollJump,
  moveUntimedToFixedStartBand,
  parseCookiesForContext,
  parseScrollControlAriaLabel,
  preloadRichWindowAndLocateAnchor,
  readScrollControlStateInPage,
  readScrollerGeometry,
  samplePerfMetrics,
  verifyScrollBenchFixture,
  waitConversationReady,
  waitForNumberFlowSettled,
  waitForReturnToPresentUnmounted,
} from './scroll-oracle.mjs'

export {
  dispatchTouchSwipes,
  dispatchWheelTicks,
  findSafeWheelTargetPoint,
  installScrollBenchObserver,
  measurePaginationScrollJump,
  parseScrollControlAriaLabel,
  preloadRichWindowAndLocateAnchor,
  readScrollControlStateInPage,
  verifyScrollBenchFixture,
  waitForNumberFlowSettled,
}

export async function executeScrollJourney({
  session,
  baseUrl,
  channelId,
  peerAccounts,
  condition,
  pairIndex,
  runId,
  wheelPoint,
  fixedStartTop,
  effectiveWheelSteps,
  wheelStepPx,
  wheelStepIntervalMs,
  arrivalIntervalMs,
  nominalFrameBudgetMs,
  timeoutMs,
  mobile = false,
  requireTicker = false,
  allowPagination = false,
  emitPhaseMarks = false,
  sendArrivalFn = null,
}) {
  const { page, cdp, network, wsTracker } = session
  const isArrivals = condition === 'arrivals'
  const markerPrefix = `sb:${runId.slice(0, 8)}:${pairIndex}:${condition}:`
  let arrivalSeq = 0
  let lastSentMessageId = null
  const sentMessages = []

  const sendOneArrival = async (phaseTag) => {
    const seq = arrivalSeq++
    const sender = peerAccounts[seq % peerAccounts.length]
    const nonce = `${runId.slice(0, 8)}-${pairIndex}-${phaseTag}-${seq}`
    const content = `${markerPrefix}${phaseTag}:${seq}: **live arrival** checking detached scroll cadence and \`NumberTicker\` roll.`
    if (typeof sendArrivalFn === 'function') {
      const custom = await sendArrivalFn({ sender, channelId, content, nonce, seq, phaseTag })
      const messageId = custom?.messageId ?? null
      sentMessages.push({ seq, nonce, messageId, phaseTag, ok: Boolean(messageId) })
      if (messageId) lastSentMessageId = messageId
      return { ok: Boolean(messageId), messageId, nonce }
    }
    const res = await api(baseUrl, sender, `/api/community/channels/${encodeURIComponent(channelId)}/messages`, {
      method: 'POST',
      body: { content, nonce },
      timeoutMs,
      communityContractVersion: COMMUNITY_CONTRACT_VERSION,
    })
    const messageId = typeof res.data?.message?.id === 'string' ? res.data.message.id : null
    const ok = Boolean(res.ok && !res.parseError && !res.protocolError && messageId)
    sentMessages.push({ seq, nonce, messageId, phaseTag, ok, status: res.status })
    if (ok) lastSentMessageId = messageId
    return { ok, messageId, nonce }
  }

  const waitBrowserWsReceipt = async (targets, waitTimeoutMs) => {
    const deadline = performance.now() + waitTimeoutMs
    while (performance.now() < deadline) {
      const received = targets.filter(item =>
        (item.messageId && wsTracker.receivedById.has(item.messageId))
        || (item.nonce && wsTracker.receivedByNonce.has(item.nonce)),
      )
      if (received.length >= targets.length) return received.length
      await sleep(25)
    }
    return targets.filter(item =>
      (item.messageId && wsTracker.receivedById.has(item.messageId))
      || (item.nonce && wsTracker.receivedByNonce.has(item.nonce)),
    ).length
  }

  const setup = await moveUntimedToFixedStartBand(page, { channelId, fixedStartTop, wheelPoint, timeoutMs })
  if (requireTicker) {
    assertVisibleScrollTicker(setup.ticker, `[${condition}#${pairIndex} start]`)
  }
  const hasTicker = Boolean(setup.ticker?.visible && setup.ticker?.mode === 'scroll' && setup.ticker?.numberFlowVisible)
  const startCount = setup.ticker?.renderedCount ?? null

  let arrivalTimer = null
  const inFlightSends = new Set()
  const startBackgroundArrivals = (phaseTag) => {
    if (!isArrivals) return
    const launch = () => {
      const p = sendOneArrival(phaseTag).catch(() => ({ ok: false, messageId: null, nonce: null }))
      inFlightSends.add(p)
      p.finally(() => inFlightSends.delete(p))
    }
    launch()
    arrivalTimer = setInterval(launch, arrivalIntervalMs)
  }
  const stopBackgroundArrivals = async () => {
    if (arrivalTimer) {
      clearInterval(arrivalTimer)
      arrivalTimer = null
    }
    await Promise.allSettled(inFlightSends)
  }

  const measureLeg = async (legName, fn) => {
    const beforeGeo = await readScrollerGeometry(page, channelId)
    await page.evaluate(cid => window.__SCROLL_BENCH__.prepareTicker(cid), channelId)
    const beforePerf = await samplePerfMetrics(cdp, page)
    network.reset(beforePerf.cdpTimestampSec)
    if (emitPhaseMarks) await emitMark(page, `scroll-bench:${legName}:start`)
    const startTs = await page.evaluate(() => window.__SCROLL_BENCH__.startLeg())
    const legResult = await fn(beforeGeo)
    const collected = await page.evaluate(ts => window.__SCROLL_BENCH__.stopLeg(ts, { inspectWaapi: false }), startTs)
    if (emitPhaseMarks) await emitMark(page, `scroll-bench:${legName}:end`)
    const afterPerf = await samplePerfMetrics(cdp, page)
    const tickerAnimation = await page.evaluate(cid => window.__SCROLL_BENCH__.finalizeTicker(cid), channelId)
    const afterGeo = await readScrollerGeometry(page, channelId)
    const apiRequests = network.drain()
    const historyPaginationRequests = apiRequests.filter(req =>
      req.path.includes('/messages') && (req.path.includes('cursor=') || req.path.includes('since=')),
    ).length
    const frameMetrics = summarizeFrameIntervals(collected.frameTimestamps, nominalFrameBudgetMs)
    const loaf = extractLoafSummary(collected.loafs, startTs)
    const loafAttribution = extractLoafAttribution(collected.loafs, startTs)
    const cdpDeltas = computeCdpMetricsDelta(beforePerf, afterPerf)

    return {
      leg: legName,
      durationMs: round2(Math.max(0, collected.now - startTs)),
      startScrollTop: beforeGeo?.scrollTop ?? null,
      endScrollTop: afterGeo?.scrollTop ?? null,
      actualScrollDeltaPx: (beforeGeo && afterGeo) ? afterGeo.scrollTop - beforeGeo.scrollTop : null,
      returnStartDistanceFromEndPx: legName === 'return-to-present' ? (beforeGeo?.distanceFromEnd ?? null) : null,
      historyPaginationRequests,
      apiRequestCount: apiRequests.length,
      blankFrameCount: collected.blankFrameCount ?? 0,
      observedIframeCount: collected.observedIframeCount ?? 0,
      iframeRemountCount: collected.iframeRemountCount ?? 0,
      frameMetrics,
      loafCount: loaf.count,
      loafTotalMs: round2((collected.loafs ?? []).reduce((sum, e) => sum + Number(e?.duration ?? 0), 0)),
      loafMaxMs: round2(loaf.maxMs),
      loafBlockingMs: round2(loaf.blockingMs),
      loafAttribution,
      cdpDeltas,
      tickerAnimation,
      ...legResult,
    }
  }

  let legs = {}
  let stationaryProof = null
  try {
    // Leg 1: scroll-up through rich history (zero per-tick DOM/geometry polling inside timed leg)
    legs['scroll-up'] = await measureLeg('scroll-up', async () => {
      startBackgroundArrivals('up')
      const ticks = mobile
        ? await dispatchTouchSwipes(cdp, {
            x: wheelPoint.x,
            y: wheelPoint.y,
            steps: effectiveWheelSteps,
            deltaY: -wheelStepPx,
            intervalMs: wheelStepIntervalMs,
          })
        : await dispatchWheelTicks(page, {
            steps: effectiveWheelSteps,
            deltaY: -wheelStepPx,
            intervalMs: wheelStepIntervalMs,
          })
      await stopBackgroundArrivals()
      await sleep(180)
      return { wheelTicksExecuted: ticks }
    })

    const midState = await page.evaluate(readScrollControlStateInPage, { channelId })
    if (requireTicker) {
      assertVisibleScrollTicker(midState, `[${condition}#${pairIndex} after scroll-up]`)
      if (midState.renderedCount <= startCount) {
        throw new Error(`[${condition}#${pairIndex}] Expected scroll-up visible count (${midState.renderedCount}) > startCount (${startCount})`)
      }
    }
    if (!allowPagination && legs['scroll-up'].historyPaginationRequests > 0) {
      throw new Error(`[${condition}#${pairIndex}] Unexpected pagination request during scroll-up (${legs['scroll-up'].historyPaginationRequests})`)
    }

    // Wait for <number-flow-react> animations to settle before stationary hold so animationsstart can fire cleanly.
    const settledBeforeHold = await waitForNumberFlowSettled(page, channelId, SCROLL_BENCH_DEFAULTS.tickerSettleTimeoutMs)
    if (requireTicker) {
      assertVisibleScrollTicker(settledBeforeHold, `[${condition}#${pairIndex} pre-stationary-hold]`)
    }
    const beforeHoldCount = settledBeforeHold.renderedCount ?? null

    // Leg 2 / Checkpoint: stationary-hold (zero scroll, zero DOM/layout polling inside timed leg)
    let holdSentCount = 0
    legs['stationary-hold'] = await measureLeg('stationary-hold', async () => {
      const holdSent = []
      if (isArrivals) {
        for (let i = 0; i < SCROLL_BENCH_DEFAULTS.stationaryArrivals; i++) {
          const sent = await sendOneArrival('hold')
          if (!sent.ok) throw new Error(`[arrivals#${pairIndex}] Stationary hold arrival #${i + 1} POST failed`)
          holdSent.push(sent)
          if (i < SCROLL_BENCH_DEFAULTS.stationaryArrivals - 1) {
            await sleep(SCROLL_BENCH_DEFAULTS.stationaryArrivalIntervalMs)
          }
        }
        const wsCount = await waitBrowserWsReceipt(holdSent, Math.min(timeoutMs, 10000))
        if (wsCount < holdSent.length) {
          throw new Error(`[arrivals#${pairIndex}] Viewer browser WS received ${wsCount}/${holdSent.length} stationary arrivals`)
        }
        await sleep(250)
      } else {
        await sleep(1200)
      }
      holdSentCount = holdSent.length
      return { holdArrivalsSent: holdSent.length }
    })

    // Verify stationary-hold geometry and visible count strictly outside the timed measurement window.
    const heldScrollTop = legs['stationary-hold'].startScrollTop ?? 0
    const expectedAfterHold = isArrivals
      ? beforeHoldCount + SCROLL_BENCH_DEFAULTS.stationaryArrivals
      : beforeHoldCount
    let afterHoldState = await page.evaluate(readScrollControlStateInPage, { channelId })
    if (
      isArrivals
      && (!afterHoldState.visible || afterHoldState.renderedCount !== expectedAfterHold || afterHoldState.ariaCount !== expectedAfterHold)
    ) {
      const waitDeadline = performance.now() + Math.min(timeoutMs, 5000)
      while (performance.now() < waitDeadline) {
        afterHoldState = await page.evaluate(readScrollControlStateInPage, { channelId })
        if (afterHoldState.visible && afterHoldState.renderedCount === expectedAfterHold && afterHoldState.ariaCount === expectedAfterHold) {
          break
        }
        await sleep(30)
      }
    }
    const afterHoldGeo = await readScrollerGeometry(page, channelId)
    if (requireTicker) {
      assertVisibleScrollTicker(afterHoldState, `[${condition}#${pairIndex} stationary-hold]`)
    }
    const scrollDriftPx = afterHoldGeo ? Math.abs(afterHoldGeo.scrollTop - heldScrollTop) : 0
    if (scrollDriftPx > 1) {
      throw new Error(`[${condition}#${pairIndex}] Scroll position drifted ${scrollDriftPx}px during stationary-hold`)
    }
    if (requireTicker && afterHoldState.renderedCount !== expectedAfterHold) {
      throw new Error(`[${condition}#${pairIndex}] Stationary-hold visible count=${afterHoldState.renderedCount}, expected=${expectedAfterHold}`)
    }
    stationaryProof = {
      beforeHoldCount,
      afterHoldCount: afterHoldState.renderedCount,
      delta: typeof afterHoldState.renderedCount === 'number' && typeof beforeHoldCount === 'number'
        ? afterHoldState.renderedCount - beforeHoldCount
        : null,
      scrollDriftPx,
      holdArrivalsSent: holdSentCount,
    }

    if (requireTicker && isArrivals) {
      const holdAnim = legs['stationary-hold'].tickerAnimation
      if (holdAnim.animationsStartCount < 1) {
        throw new Error(`[arrivals#${pairIndex}] Expected animationsstart >= 1 during stationary-hold, got ${holdAnim.animationsStartCount}`)
      }
      if (!holdAnim.waapiActiveSeen) {
        throw new Error(`[arrivals#${pairIndex}] Expected active Shadow DOM WAAPI animations during stationary-hold`)
      }
    }

    const afterHoldCount = stationaryProof.afterHoldCount

    // Leg 3: scroll-down through rich history (zero per-tick DOM/geometry polling inside timed leg)
    legs['scroll-down'] = await measureLeg('scroll-down', async () => {
      startBackgroundArrivals('down')
      const ticks = mobile
        ? await dispatchTouchSwipes(cdp, {
            x: wheelPoint.x,
            y: wheelPoint.y,
            steps: effectiveWheelSteps,
            deltaY: wheelStepPx,
            intervalMs: wheelStepIntervalMs,
          })
        : await dispatchWheelTicks(page, {
            steps: effectiveWheelSteps,
            deltaY: wheelStepPx,
            intervalMs: wheelStepIntervalMs,
          })
      await stopBackgroundArrivals()
      await sleep(180)
      return { wheelTicksExecuted: ticks }
    })

    if (isArrivals && sentMessages.length > 0) {
      await waitBrowserWsReceipt(sentMessages.filter(m => m.ok), Math.min(timeoutMs, 10000))
      await sleep(100)
    }

    const endLeg2State = await page.evaluate(readScrollControlStateInPage, { channelId })
    if (requireTicker) {
      assertVisibleScrollTicker(endLeg2State, `[${condition}#${pairIndex} after scroll-down]`)
      if (endLeg2State.renderedCount >= afterHoldCount) {
        throw new Error(`[${condition}#${pairIndex}] Expected scroll-down visible count (${endLeg2State.renderedCount}) < afterHoldCount (${afterHoldCount})`)
      }
    }
    if (!allowPagination && legs['scroll-down'].historyPaginationRequests > 0) {
      throw new Error(`[${condition}#${pairIndex}] Unexpected pagination request during scroll-down (${legs['scroll-down'].historyPaginationRequests})`)
    }
    if (requireTicker && isArrivals) {
      const scrollAnimStarts = (legs['scroll-up'].tickerAnimation?.animationsStartCount ?? 0)
        + (legs['scroll-down'].tickerAnimation?.animationsStartCount ?? 0)
      const scrollWaapiSeen = Boolean(
        legs['scroll-up'].tickerAnimation?.waapiActiveSeen || legs['scroll-down'].tickerAnimation?.waapiActiveSeen,
      )
      if (scrollAnimStarts < 1 && !scrollWaapiSeen) {
        throw new Error(`[arrivals#${pairIndex}] Expected rolling ticker animation activity during scroll legs`)
      }
    }

    // Leg 4: return-to-present click (event-driven unmount detection inside timed leg; full geometry check after)
    legs['return-to-present'] = await measureLeg('return-to-present', async () => {
      const btn = page
        .locator(`[data-slot="community-conversation-surface"][data-channel-id="${channelId}"] [data-testid="community-scroll-to-present"]`)
        .first()
      if (hasTicker || (await btn.count()) > 0) {
        await btn.click({ timeout: timeoutMs })
        await waitForReturnToPresentUnmounted(page, { channelId, timeoutMs })
      } else {
        await page.evaluate((cid) => {
          const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
            .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
          const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
          if (scroller) scroller.scrollTop = scroller.scrollHeight
        }, channelId)
      }
      return {
        returnToPresentCleared: true,
        lastArrivalVisibleOnReturn: isArrivals ? Boolean(lastSentMessageId) : null,
      }
    })

    // Verify bottom attachment, unmounted pill, and final arrival visibility strictly outside the timed leg.
    await page.waitForFunction(
      ({ cid, tailTol, expectedMsgId }) => {
        const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
          .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
        if (!surface) return false
        const scroller = surface.querySelector('[data-testid="community-message-scroller"]')
        if (!scroller) return false
        const dist = Math.max(0, scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)
        if (dist > tailTol) return false
        const pill = surface.querySelector('[data-testid="community-scroll-to-present"]')
        if (pill && pill.getClientRects().length > 0) return false
        if (expectedMsgId) {
          const row = scroller.querySelector(`[data-msg-id="${expectedMsgId}"]`)
          if (!row) return false
          const sRect = scroller.getBoundingClientRect()
          const rRect = row.getBoundingClientRect()
          if (rRect.height <= 0 || rRect.bottom <= sRect.top || rRect.top >= sRect.bottom) return false
        }
        return true
      },
      {
        cid: channelId,
        tailTol: SCROLL_BENCH_DEFAULTS.tailAttachTolerancePx,
        expectedMsgId: isArrivals ? lastSentMessageId : null,
      },
      { timeout: timeoutMs },
    )

    const receivedInBrowser = sentMessages.filter(m =>
      m.ok && ((m.messageId && wsTracker.receivedById.has(m.messageId)) || wsTracker.receivedByNonce.has(m.nonce)),
    ).length

    return {
      ok: true,
      pairIndex,
      condition,
      effectiveWheelSteps,
      fixedStartTop,
      tickerVerification: {
        startCount,
        afterScrollUpCount: midState.renderedCount,
        stationaryHold: stationaryProof,
        afterScrollDownCount: endLeg2State.renderedCount,
        returnToPresentCleared: true,
        lastArrivalVisibleOnReturn: isArrivals ? Boolean(lastSentMessageId) : null,
      },
      arrivals: {
        sent: sentMessages.filter(m => m.ok).length,
        failed: sentMessages.filter(m => !m.ok).length,
        wsReceivedInBrowser: receivedInBrowser,
      },
      legs,
    }
  } catch (error) {
    await stopBackgroundArrivals()
    return {
      ok: false,
      pairIndex,
      condition,
      error: sanitizeAttributionText(error instanceof Error ? error.message : String(error), { maxLength: 400 }),
      effectiveWheelSteps,
      fixedStartTop,
      tickerVerification: {
        startCount,
        stationaryHold: stationaryProof,
      },
      arrivals: {
        sent: sentMessages.filter(m => m.ok).length,
        failed: sentMessages.filter(m => !m.ok).length,
        wsReceivedInBrowser: sentMessages.filter(m =>
          m.ok && ((m.messageId && wsTracker.receivedById.has(m.messageId)) || wsTracker.receivedByNonce.has(m.nonce)),
        ).length,
      },
      legs,
    }
  }
}

export async function runScrollBenchBrowser({
  baseUrl,
  viewerAccount,
  peerAccounts,
  serverId = SCROLL_BENCH_SERVER_ID,
  channelId = SCROLL_BENCH_CHANNEL_ID,
  runId,
  pairs = SCROLL_BENCH_DEFAULTS.pairs,
  wheelSteps = SCROLL_BENCH_DEFAULTS.wheelSteps,
  arrivalIntervalMs = SCROLL_BENCH_DEFAULTS.arrivalIntervalMs,
  timeoutMs = SCROLL_BENCH_DEFAULTS.timeoutMs,
  headless = true,
  mobile = false,
  requireTicker = false,
  testPagination = false,
  serviceWorkers = 'allow',
  profile = true,
  saveRawTrace = false,
  executablePath,
  onSample,
  onState,
}) {
  const browser = await chromium.launch({
    headless,
    ...(executablePath ? { executablePath } : {}),
    args: [
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  })

  const browserVersion = browser.version()
  const samples = []
  let pageErrors = 0
  let context = null
  let network = null
  const profiles = {
    enabled: profile !== false,
    tracing: { control: null, arrivals: null },
    cpu: { control: null, arrivals: null, arrivalsStationaryHold: null },
    rawTraces: { control: null, arrivals: null },
  }

  let cdp = null
  let paginationJump = null
  try {
    context = await browser.newContext(
      mobile
        ? {
            viewport: { ...MOBILE_PROFILE.viewport },
            deviceScaleFactor: MOBILE_PROFILE.deviceScaleFactor,
            hasTouch: MOBILE_PROFILE.hasTouch,
            isMobile: MOBILE_PROFILE.isMobile,
            serviceWorkers,
          }
        : {
            viewport: { width: 1440, height: 900 },
            serviceWorkers,
          },
    )
    await context.addCookies(parseCookiesForContext(viewerAccount.cookie, baseUrl))
    const page = await context.newPage()
    page.on('pageerror', () => { pageErrors += 1 })

    // Attach viewer-browser WS frame listener strictly before navigation.
    const wsTracker = {
      wsReady: false,
      wsDrops: 0,
      receivedById: new Map(),
      receivedByNonce: new Map(),
    }
    page.on('websocket', socket => {
      socket.on('framereceived', ({ payload }) => {
        const at = performance.now()
        if (typeof payload !== 'string') return
        let parsed
        try { parsed = JSON.parse(payload) } catch { return }
        if (parsed?.type === 'auth.ok') {
          wsTracker.wsReady = true
          return
        }
        for (const event of messageEvents(parsed)) {
          if (event.channelId !== channelId) continue
          if (event.message?.id) wsTracker.receivedById.set(event.message.id, at)
          if (event.message?.clientNonce) wsTracker.receivedByNonce.set(event.message.clientNonce, at)
        }
      })
      socket.on('close', () => {
        if (wsTracker.wsReady) wsTracker.wsDrops += 1
        wsTracker.wsReady = false
      })
    })

    await installScrollBenchObserver(page)
    cdp = await context.newCDPSession(page)
    await cdp.send('Performance.enable')
    await cdp.send('Network.enable')
    if (mobile) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: MOBILE_PROFILE.cpuThrottleRate })
    }
    network = attachNetworkTracker(cdp)

    const targetPath = `/c/channels/${encodeURIComponent(serverId)}/${encodeURIComponent(channelId)}`
    onState?.({ phase: 'navigate', browserVersion })
    await page.goto(`${baseUrl}${targetPath}`, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    await waitConversationReady(page, { channelId, pathFragment: targetPath, timeoutMs })

    const wsDeadline = performance.now() + timeoutMs
    while (!wsTracker.wsReady && performance.now() < wsDeadline) {
      await sleep(25)
    }
    if (!wsTracker.wsReady) {
      throw new Error(`Viewer browser WS did not authenticate within ${timeoutMs}ms`)
    }

    // Calibrate nominal rAF frame budget from a bounded idle window before timed pairs.
    const idleDeltas = await page.evaluate(() => window.__SCROLL_BENCH__.calibrateIdleRaf(26))
    const frameCalibration = calibrateFrameBudgetMs(idleDeltas)

    // Verify safe wheel target coordinate inside scroller with no scrollable descendant.
    const wheelPoint = await findSafeWheelTargetPoint(page, channelId)

    // Untimed 5-page preload + fixed seeded anchor capture + dynamic step clamp.
    onState?.({ phase: 'preload-anchor', browserVersion })
    const anchorGeometry = await preloadRichWindowAndLocateAnchor(page, {
      channelId,
      preloadPages: SCROLL_BENCH_DEFAULTS.preloadPages,
      wheelPoint,
      timeoutMs,
    })
    const effectiveWheelSteps = computeEffectiveWheelSteps({
      requestedSteps: wheelSteps,
      fixedStartTop: anchorGeometry.fixedStartTop,
      minSafeScrollTop: anchorGeometry.minSafeScrollTop,
      stepPx: SCROLL_BENCH_DEFAULTS.wheelStepPx,
      minEffectiveSteps: SCROLL_BENCH_DEFAULTS.minEffectiveWheelSteps,
    })

    const initialDomBreakdown = await sampleDomBreakdown(page)
    const session = { page, cdp, network, wsTracker }
    const schedule = buildCounterbalancedSchedule(pairs)

    for (const pair of schedule) {
      for (const condition of pair.order) {
        onState?.({ phase: 'timed-run', pairIndex: pair.pairIndex, condition, pageErrors, browserVersion })
        const sample = await executeScrollJourney({
          session,
          baseUrl,
          channelId,
          peerAccounts,
          condition,
          pairIndex: pair.pairIndex,
          runId,
          wheelPoint,
          fixedStartTop: anchorGeometry.fixedStartTop,
          effectiveWheelSteps,
          wheelStepPx: SCROLL_BENCH_DEFAULTS.wheelStepPx,
          wheelStepIntervalMs: SCROLL_BENCH_DEFAULTS.wheelStepIntervalMs,
          arrivalIntervalMs,
          nominalFrameBudgetMs: frameCalibration.nominalFrameBudgetMs,
          timeoutMs,
          mobile,
          requireTicker,
          allowPagination: testPagination,
          emitPhaseMarks: false,
        })
        samples.push(sample)
        onSample?.(sample)
        await sleep(800)
      }
    }

    if (testPagination) {
      onState?.({ phase: 'pagination-jump', pageErrors, browserVersion })
      paginationJump = await measurePaginationScrollJump(page, { channelId, timeoutMs })
    }

    // Separate post-timed profiling passes (Tracing then CPU Profiler)
    if (profile !== false) {
      for (const condition of ['control', 'arrivals']) {
        onState?.({ phase: 'trace-profile', condition, pageErrors, browserVersion })
        const traceRes = await runScrollTracePass({
          cdp,
          timeoutMs: Math.max(timeoutMs, 45000),
          flushTimeoutMs: SCROLL_BENCH_DEFAULTS.traceFlushTimeoutMs,
          keepRawTrace: saveRawTrace,
          runAction: () => executeScrollJourney({
            session,
            baseUrl,
            channelId,
            peerAccounts,
            condition,
            pairIndex: -1,
            runId,
            wheelPoint,
            fixedStartTop: anchorGeometry.fixedStartTop,
            effectiveWheelSteps,
            wheelStepPx: SCROLL_BENCH_DEFAULTS.wheelStepPx,
            wheelStepIntervalMs: SCROLL_BENCH_DEFAULTS.wheelStepIntervalMs,
            arrivalIntervalMs,
            nominalFrameBudgetMs: frameCalibration.nominalFrameBudgetMs,
            timeoutMs,
            mobile,
            requireTicker,
            allowPagination: testPagination,
            emitPhaseMarks: true,
          }),
        })
        profiles.tracing[condition] = {
          ok: traceRes.ok,
          error: traceRes.error ?? null,
          summary: traceRes.summary,
        }
        if (saveRawTrace && Array.isArray(traceRes.rawTraceEvents)) {
          profiles.rawTraces[condition] = traceRes.rawTraceEvents
        }
        await sleep(800)
      }

      for (const condition of ['control', 'arrivals']) {
        onState?.({ phase: 'cpu-profile', condition, pageErrors, browserVersion })
        profiles.cpu[condition] = await runScrollCpuProfile({
          cdp,
          timeoutMs: Math.max(timeoutMs, 45000),
          samplingIntervalUs: SCROLL_BENCH_DEFAULTS.cpuSamplingIntervalUs,
          runAction: () => executeScrollJourney({
            session,
            baseUrl,
            channelId,
            peerAccounts,
            condition,
            pairIndex: -2,
            runId,
            wheelPoint,
            fixedStartTop: anchorGeometry.fixedStartTop,
            effectiveWheelSteps,
            wheelStepPx: SCROLL_BENCH_DEFAULTS.wheelStepPx,
            wheelStepIntervalMs: SCROLL_BENCH_DEFAULTS.wheelStepIntervalMs,
            arrivalIntervalMs,
            nominalFrameBudgetMs: frameCalibration.nominalFrameBudgetMs,
            timeoutMs,
            mobile,
            requireTicker,
            allowPagination: testPagination,
            emitPhaseMarks: false,
          }),
        })
        await sleep(600)
      }

      // Dedicated stationary-hold CPU profile (arrivals only, zero scrolling) to separate arrival JS from scroll JS.
      onState?.({ phase: 'cpu-profile-stationary', condition: 'arrivals', pageErrors, browserVersion })
      await moveUntimedToFixedStartBand(page, { channelId, fixedStartTop: anchorGeometry.fixedStartTop, wheelPoint, timeoutMs })
      profiles.cpu.arrivalsStationaryHold = await runScrollCpuProfile({
        cdp,
        timeoutMs: Math.max(timeoutMs, 20000),
        samplingIntervalUs: SCROLL_BENCH_DEFAULTS.cpuSamplingIntervalUs,
        runAction: async () => {
          for (let i = 0; i < SCROLL_BENCH_DEFAULTS.stationaryArrivals; i++) {
            const sender = peerAccounts[i % peerAccounts.length]
            await api(baseUrl, sender, `/api/community/channels/${encodeURIComponent(channelId)}/messages`, {
              method: 'POST',
              body: {
                content: `sb:${runId.slice(0, 8)}:cpu-hold:${i}: **stationary arrival** profile sample.`,
                nonce: `${runId.slice(0, 8)}-cpu-hold-${i}`,
              },
              timeoutMs,
              communityContractVersion: COMMUNITY_CONTRACT_VERSION,
            })
            if (i < SCROLL_BENCH_DEFAULTS.stationaryArrivals - 1) {
              await sleep(SCROLL_BENCH_DEFAULTS.stationaryArrivalIntervalMs)
            }
          }
          await sleep(1000)
          return { arrivalsSent: SCROLL_BENCH_DEFAULTS.stationaryArrivals }
        },
      })
    }

    const finalDomBreakdown = await sampleDomBreakdown(page)
    return {
      browserVersion,
      pageErrors,
      wsDrops: wsTracker.wsDrops,
      frameCalibration,
      wheelPoint,
      anchorGeometry,
      effectiveWheelSteps,
      initialDomBreakdown,
      finalDomBreakdown,
      paginationJump,
      samples,
      profiles,
    }
  } finally {
    network?.detach?.()
    if (mobile && cdp) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {})
    }
    if (context) await context.close().catch(() => {})
    await browser.close().catch(() => {})
  }
}
