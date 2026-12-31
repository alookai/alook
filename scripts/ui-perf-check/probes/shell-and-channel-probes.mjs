import {
  analyzeNavigationLeak,
  analyzeResizeGeometry,
  analyzeSidebarDragGeometry,
  sampleCdpMetrics,
  settleFrames,
  withCdpTrace,
} from '../lib.mjs'
import {
  alookConfig,
  LEAK_PROBE_STEADY_BUDGET,
  RICH_PREVIEW_REVISIT_FLOOR_BUDGET,
} from '../config.mjs'
import {
  analyzeColdChannelSwitchFloor,
  analyzeComposerAutocompleteFloor,
  analyzeInboxToggleFloor,
  analyzeRichPreviewRevisitFloor,
  analyzeWarmSwitchFloor,
  MENTION_OPTION_SELECTOR,
  RICH_PREVIEW_SKELETON_SELECTOR,
  settleChannelWarmVisit,
  startDomSelectorObserver,
  startIframeRemountObserver,
  stopDomSelectorObserver,
  stopIframeRemountObserver,
  waitForRichPreviewReady,
  WARM_SWITCH_SKELETON_SELECTOR,
} from './journey-floor-analyzers.mjs'
export {
  collectCommunityBootJsChunks,
  collectMessageListScalingSnapshot,
  runBootAndScalingProbes,
} from './boot-and-cold-switch-probes.mjs'
import { runInboxPopoverProbes } from './inbox-popover-probe.mjs'

export { runInboxPopoverProbes }

export function evaluateCjkImeProbeResult(imeCheck, expectedText) {
  const hazards = []
  if (!imeCheck || !imeCheck.present) {
    hazards.push({
      ruleId: 'runtime-cjk-ime-editor-missing',
      severity: 'error',
      scenario: 'composer_cjk_ime',
      reason: 'Composer .ProseMirror editor was missing during CJK IME probe',
    })
    return hazards
  }
  if (imeCheck.text !== expectedText) {
    hazards.push({
      ruleId: 'runtime-cjk-ime-text-integrity',
      severity: 'error',
      scenario: 'composer_cjk_ime',
      reason:
        `CJK IME commit corrupted text (got ${imeCheck.text.length} chars, expected ${expectedText.length})`,
    })
  }
  if (imeCheck.supportsAutospace && imeCheck.textAutospace !== 'no-autospace') {
    hazards.push({
      ruleId: 'runtime-cjk-ime-autospace-enabled',
      severity: 'error',
      scenario: 'composer_cjk_ime',
      reason: `.ProseMirror text-autospace is "${imeCheck.textAutospace || 'unset'}" (expected "no-autospace")`,
    })
  }
  return hazards
}

export {
  analyzeColdChannelSwitchFloor,
  analyzeComposerAutocompleteFloor,
  analyzeInboxToggleFloor,
  analyzeRichPreviewRevisitFloor,
  analyzeWarmSwitchFloor,
}

export async function runWarmSwitchWithFloor({
  cdp,
  page,
  scenario,
  fn,
  expectRichPreview = false,
  maxRichPreviewSkeletonFlashes = RICH_PREVIEW_REVISIT_FLOOR_BUDGET.maxSkeletonFlashes,
  withCdpTraceFn = withAlookCdpTrace,
}) {
  const attemptFloors = []
  const { result, analysis } = await withCdpTraceFn(cdp, page, scenario, async () => {
    const blockingMessageRequests = []
    const blockingPreviewRequests = []
    const onRequest = req => {
      try {
        const parsed = new URL(req.url())
        if (req.method() === 'GET' && /^\/api\/community\/channels\/[^/]+\/messages$/.test(parsed.pathname)) {
          blockingMessageRequests.push(`${parsed.pathname}${parsed.search}`)
        }
        if (
          /^\/api\/community\/channels\/[^/]+\/attachments\/[^/]+\/preview-token$/.test(parsed.pathname)
          || /^\/api\/community\/attachments\//.test(parsed.pathname)
          || parsed.pathname.includes('/html-preview')
        ) {
          blockingPreviewRequests.push(`${parsed.pathname}${parsed.search}`)
        }
      } catch {}
    }
    await startDomSelectorObserver(page, `warm-switch:${scenario}`, WARM_SWITCH_SKELETON_SELECTOR)
    await startDomSelectorObserver(page, `warm-switch-preview-skeleton:${scenario}`, RICH_PREVIEW_SKELETON_SELECTOR)
    await startIframeRemountObserver(page, `warm-switch-iframe:${scenario}`)
    page.on('request', onRequest)
    let skeletonCount = 0
    let previewSkeletonCount = 0
    let iframeStats = { disconnectedCount: 0, connectedCount: 0, remountCount: 0, observedPreviewCount: 0 }
    try {
      await fn()
    } finally {
      page.off('request', onRequest)
      skeletonCount = await stopDomSelectorObserver(page, `warm-switch:${scenario}`)
      previewSkeletonCount = await stopDomSelectorObserver(page, `warm-switch-preview-skeleton:${scenario}`)
      iframeStats = await stopIframeRemountObserver(page, `warm-switch-iframe:${scenario}`)
    }
    const floors = {
      warmSwitchFloor: analyzeWarmSwitchFloor({
        scenario,
        skeletonCount,
        blockingMessageRequests,
      }),
      richPreviewRevisitFloor: analyzeRichPreviewRevisitFloor({
        scenario,
        skeletonCount: previewSkeletonCount,
        maxSkeletonFlashes: maxRichPreviewSkeletonFlashes,
        iframeRemountCount: iframeStats.remountCount,
        blockingPreviewRequests,
        observedPreviewCount: iframeStats.observedPreviewCount,
        requireObservedPreview: expectRichPreview,
      }),
    }
    attemptFloors.push(floors)
    return floors
  })
  const selectedFloors =
    result && typeof result === 'object' && ('warmSwitchFloor' in result || 'richPreviewRevisitFloor' in result)
      ? result
      : (attemptFloors.at(-1) ?? null)
  if (selectedFloors?.warmSwitchFloor) {
    analysis.warmSwitchFloor = selectedFloors.warmSwitchFloor
    analysis.hazards.push(...selectedFloors.warmSwitchFloor.hazards)
  }
  if (selectedFloors?.richPreviewRevisitFloor) {
    analysis.richPreviewRevisitFloor = selectedFloors.richPreviewRevisitFloor
    analysis.hazards.push(...selectedFloors.richPreviewRevisitFloor.hazards)
  }
  return analysis
}

export function withAlookCdpTrace(cdp, page, scenario, fn, options = {}) {
  return withCdpTrace(cdp, page, scenario, fn, {
    ...options,
    traceOptions: options.traceOptions ?? alookConfig.trace,
  })
}

export async function waitForPainted(page, channelId, minRows = 5) {
  await page.waitForFunction(
    ({ cid, min }) => {
      const surface = cid
        ? document.querySelector(`[data-slot="community-conversation-surface"][data-channel-id="${cid}"]`)
        : document.querySelector('[data-slot="community-conversation-surface"]')
      if (!surface || surface.getAttribute('aria-busy') === 'true') return false
      const scroller = surface.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller) return false
      const hasListSkeleton = Array.from(scroller.querySelectorAll('[data-slot="skeleton"]'))
        .some(el => !el.closest('[data-html-preview], [data-msg-id]'))
      if (hasListSkeleton) return false
      return scroller.querySelectorAll('[data-msg-id]').length >= min
    },
    { cid: channelId ?? null, min: minRows },
    { timeout: 30000 },
  )
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
}

export async function runChannelInteractionProbes({
  page,
  cdp,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
  includeInboxProbes = true,
  withCdpTraceFn = withAlookCdpTrace,
  waitForPaintedFn = waitForPainted,
  settleFramesFn = settleFrames,
  waitForRichPreviewReadyFn = waitForRichPreviewReady,
  settleChannelWarmVisitFn = settleChannelWarmVisit,
}) {
  const betaRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.betaCh}"]`)
  const largeRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`)
  const betaHasUnread = await betaRow
    .locator('[data-slot="community-channel-unread-indicator"]')
    .first()
    .evaluate(el => el.getBoundingClientRect().height > 0)
    .catch(() => false)
  await settleChannelWarmVisitFn(page, dataset.serverA.betaCh, () => betaRow.click(), waitForPaintedFn, {
    expectReadAck: betaHasUnread,
    expectRichPreview: true,
  })
  await settleChannelWarmVisitFn(page, dataset.serverA.largeCh, () => largeRow.click(), waitForPaintedFn)
  await settleChannelWarmVisitFn(page, dataset.serverA.betaCh, () => betaRow.click(), waitForPaintedFn, {
    expectRichPreview: true,
  })
  await settleChannelWarmVisitFn(page, dataset.serverA.largeCh, () => largeRow.click(), waitForPaintedFn)

  coveredSurfaces.add('channel_switch')
  {
    const analysis = await runWarmSwitchWithFloor({
      cdp,
      page,
      scenario: 'warm_channel_switch',
      expectRichPreview: true,
      withCdpTraceFn,
      fn: async () => {
        await betaRow.click()
        await waitForPaintedFn(page, dataset.serverA.betaCh, 5)
        await waitForRichPreviewReadyFn(page, dataset.serverA.betaCh).catch(() => false)
        await largeRow.click()
        await waitForPaintedFn(page, dataset.serverA.largeCh, 5)
      },
    })
    scenarioTraces.push(analysis)
  }

  coveredSurfaces.add('message_hover')
  {
    const hoverBoxes = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller) return []
      const sr = scroller.getBoundingClientRect()
      const rows = Array.from(scroller.querySelectorAll('[data-msg-id]'))
      return rows
        .map(r => r.getBoundingClientRect())
        .filter(b => b.width > 10 && b.height > 10 && b.top >= sr.top + 8 && b.bottom <= sr.bottom - 8)
        .slice(0, 8)
        .map(b => ({ x: Math.round(b.left + Math.min(120, b.width * 0.4)), y: Math.round(b.top + b.height / 2) }))
    })
    const { analysis } = await withCdpTraceFn(cdp, page, 'message_hover_sweep', async () => {
      for (const pt of hoverBoxes) {
        await page.mouse.move(pt.x, pt.y)
        await settleFrames(page, 2)
      }
    })
    scenarioTraces.push(analysis)
  }

  coveredSurfaces.add('message_click')
  {
    const clickBox = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller) return null
      const sr = scroller.getBoundingClientRect()
      const rows = Array.from(scroller.querySelectorAll('[data-msg-id]'))
      for (const r of rows) {
        const b = r.getBoundingClientRect()
        if (b.width > 10 && b.height > 10 && b.top >= sr.top + 12 && b.bottom <= sr.bottom - 12) {
          return { x: Math.round(b.left + Math.min(140, b.width * 0.45)), y: Math.round(b.top + b.height / 2) }
        }
      }
      return null
    })
    if (clickBox) {
      const { analysis } = await withCdpTraceFn(cdp, page, 'message_click', async () => {
        await page.mouse.click(clickBox.x, clickBox.y)
        await settleFrames(page, 2)
      })
      scenarioTraces.push(analysis)
    }
  }

  coveredSurfaces.add('composer_typing')
  {
    const editor = page.locator('[data-testid="community-composer-input"]').first()
    if (await editor.count()) {
      const selectAllKey = process.platform === 'darwin' ? 'Meta+A' : 'Control+A'
      const clearComposer = async () => {
        await editor.click()
        await page.keyboard.press(selectAllKey).catch(() => {})
        await page.keyboard.press('Backspace').catch(() => {})
        await page.waitForTimeout(240)
        await settleFrames(page, 2)
      }
      await editor.click()
      const { analysis } = await withCdpTraceFn(
        cdp,
        page,
        'composer_typing',
        async () => {
          await page.keyboard.type('Checking O(1) style recalc!', { delay: 12 })
          await page.keyboard.press('Shift+Enter')
          await page.keyboard.type('Second line triggers height grow', { delay: 12 })
          await page.keyboard.press('Shift+Enter')
          await page.keyboard.type('Third line verifies morph budget', { delay: 12 })
          await page.waitForTimeout(260)
          await settleFrames(page, 2)
          await page.keyboard.press(selectAllKey)
          await page.keyboard.press('Backspace')
          await page.waitForTimeout(240)
          await settleFrames(page, 2)
        },
        { beforeRetry: clearComposer },
      )
      await clearComposer()
      const mentionNetworkRequests = []
      const onMentionReq = req => {
        try {
          const parsed = new URL(req.url())
          if (parsed.pathname.startsWith('/api/') && parsed.pathname !== '/api/analytics/events') {
            mentionNetworkRequests.push(`${req.method()} ${parsed.pathname}${parsed.search}`)
          }
        } catch {}
      }
      page.on('request', onMentionReq)
      let suggestionCount = 0
      try {
        await editor.click()
        await page.keyboard.type('@', { delay: 12 })
        await page.locator(MENTION_OPTION_SELECTOR).first().waitFor({ state: 'visible', timeout: 2000 }).catch(() => {})
        await page.waitForTimeout(250)
        suggestionCount = await page.locator(MENTION_OPTION_SELECTOR).count()
      } finally {
        page.off('request', onMentionReq)
        await page.keyboard.press('Escape').catch(() => {})
        await clearComposer()
      }
      const autocompleteFloor = analyzeComposerAutocompleteFloor({
        scenario: 'composer_typing',
        suggestionCount,
        networkRequests: mentionNetworkRequests,
      })
      analysis.autocompleteFloor = autocompleteFloor
      analysis.hazards.push(...autocompleteFloor.hazards)
      scenarioTraces.push(analysis)
    }
  }

  {
    const editor = page.locator('[data-testid="community-composer-input"]').first()
    if (!(await editor.count())) {
      scenarioTraces.push({
        scenario: 'composer_cjk_ime',
        metrics: {
          totalDomNodes: 0,
          recalcCount: 0,
          recalcTotalMs: 0,
          recalcMaxElements: 0,
          layoutCount: 0,
          layoutTotalMs: 0,
          layoutMaxDirtyObjects: 0,
          layoutMaxTotalObjects: 0,
          forcedReflowSites: 0,
          forcedLayoutTotalMs: 0,
          timerFireCount: 0,
          loafCount: 0,
          maxLoafMs: 0,
          clsScore: 0,
        },
        loafs: [],
        forcedReflowDiagnostics: [],
        hazards: evaluateCjkImeProbeResult(null, ''),
      })
    } else {
      const selectAllKey = process.platform === 'darwin' ? 'Meta+A' : 'Control+A'
      const clearComposer = async () => {
        await editor.click()
        await page.keyboard.press(selectAllKey).catch(() => {})
        await page.keyboard.press('Backspace').catch(() => {})
        await page.waitForTimeout(160)
        await settleFrames(page, 2)
      }
      const cjkWords = [
        { pinyin: ['j', 'ji', 'jin', 'jintian'], commit: '\u4eca\u5929' },
        { pinyin: ['z', 'zh', 'zho', 'zhongwen'], commit: '\u4e2d\u6587' },
        { pinyin: ['s', 'sh', 'shu', 'shurufa'], commit: '\u8f93\u5165\u6cd5' },
        { pinyin: ['z', 'za', 'zai'], commit: '\u5728' },
        { pinyin: ['z', 'zh', 'zhuo', 'zhuomian'], commit: '\u684c\u9762' },
        { pinyin: ['d', 'du', 'duan'], commit: '\u7aef' },
        { pinyin: ['f', 'fe', 'fei', 'feichang'], commit: '\u975e\u5e38' },
        { pinyin: ['l', 'li', 'liu', 'liuchang'], commit: '\u6d41\u7545' },
      ]
      await clearComposer()
      await editor.click()
      const { analysis } = await withCdpTraceFn(
        cdp,
        page,
        'composer_cjk_ime',
        async () => {
          for (const word of cjkWords) {
            for (const step of word.pinyin) {
              await cdp.send('Input.imeSetComposition', {
                text: step,
                selectionStart: step.length,
                selectionEnd: step.length,
              })
            }
            await cdp.send('Input.insertText', { text: word.commit })
          }
          await page.waitForTimeout(160)
          await settleFrames(page, 2)
        },
        { beforeRetry: clearComposer },
      )
      const imeCheck = await page.evaluate(() => {
        const pm = document.querySelector('[data-testid="community-composer-input"] .ProseMirror')
        if (!pm) return { present: false, text: '', textAutospace: '', supportsAutospace: false, fontSans: '' }
        const cs = getComputedStyle(pm)
        return {
          present: true,
          text: pm.textContent ?? '',
          textAutospace: cs.getPropertyValue('text-autospace').trim(),
          supportsAutospace: typeof CSS !== 'undefined' && CSS.supports('text-autospace', 'no-autospace'),
          fontSans: getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim(),
        }
      })
      const expectedText = cjkWords.map(w => w.commit).join('')
      analysis.hazards.push(...evaluateCjkImeProbeResult(imeCheck, expectedText))
      if (imeCheck.present) coveredSurfaces.add('composer_cjk_ime')
      await clearComposer()
      scenarioTraces.push(analysis)
    }
  }

  coveredSurfaces.add('message_scroll')
  {
    const scrollerBox = await page.locator('[data-testid="community-message-scroller"]').first().boundingBox()
    if (scrollerBox) {
      await page.mouse.move(scrollerBox.x + scrollerBox.width / 2, scrollerBox.y + scrollerBox.height / 2)
      const { analysis } = await withCdpTraceFn(cdp, page, 'message_list_scroll', async () => {
        for (let i = 0; i < 8; i++) {
          await page.mouse.wheel(0, -240)
          await settleFrames(page, 2)
        }
        for (let i = 0; i < 8; i++) {
          await page.mouse.wheel(0, 240)
          await settleFrames(page, 2)
        }
      })
      scenarioTraces.push(analysis)
    }
  }

  if (dataset.serverA.threadAnchorMsgId) {
    const triggerSel = `[data-testid="community-thread-indicator-${dataset.serverA.threadAnchorMsgId}"]`
    const panelSel = '[data-testid="community-thread-split-panel"]'
    const closeSel = `${panelSel} button[aria-label="Back"]`
    if (await page.locator(triggerSel).count()) {
      coveredSurfaces.add('thread_split_panel')
      const ensureThreadPanelClosed = async () => {
        const panel = page.locator(panelSel)
        if (await panel.isVisible().catch(() => false)) {
          await page.locator(closeSel).click().catch(() => {})
          await panel.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
          await settleFrames(page, 2)
        }
      }
      const threadMsgSel = `${panelSel} [data-msg-id]`
      await page.locator(triggerSel).click()
      await page.locator(panelSel).waitFor({ state: 'visible', timeout: 10000 })
      await page.locator(threadMsgSel).first().waitFor({ state: 'visible', timeout: 10000 })
      await settleFrames(page, 4)
      await ensureThreadPanelClosed()

      const { analysis } = await withCdpTraceFn(
        cdp,
        page,
        'thread_panel_toggle',
        async ({ sampleDomNodes }) => {
          await page.locator(triggerSel).click()
          await page.locator(panelSel).waitFor({ state: 'visible', timeout: 10000 })
          await page.locator(threadMsgSel).first().waitFor({ state: 'visible', timeout: 10000 })
          await settleFrames(page, 3)
          await sampleDomNodes()
          await page.locator(closeSel).click()
          await page.locator(panelSel).waitFor({ state: 'hidden', timeout: 10000 })
        },
        { beforeRetry: ensureThreadPanelClosed },
      )
      scenarioTraces.push(analysis)

      const threadSamples = []
      for (let c = 1; c <= 4; c++) {
        await page.locator(triggerSel).click()
        await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: 'visible', timeout: 10000 })
        await page.locator(closeSel).click()
        await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: 'hidden', timeout: 10000 })
        await settleFrames(page, 2)
        const m = await sampleCdpMetrics(cdp)
        threadSamples.push({ cycle: c, ...m })
      }
      leakProbes.push(
        analyzeNavigationLeak({
          cycleName: 'thread_open_close',
          samples: threadSamples,
          budget: LEAK_PROBE_STEADY_BUDGET,
        }),
      )
    }
  }

  if (includeInboxProbes) {
    await runInboxPopoverProbes({
      page,
      cdp,
      coveredSurfaces,
      scenarioTraces,
      withCdpTraceFn,
      settleFramesFn,
    })
  }

  {
    const settingsBtn = page.locator('[data-testid="community-user-settings-open"]').first()
    if (await settingsBtn.count()) {
      coveredSurfaces.add('settings_modal')
      const { analysis } = await withCdpTraceFn(cdp, page, 'settings_modal_toggle', async () => {
        await settingsBtn.click()
        await page.locator('[data-testid="community-settings-shell"]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
        await settleFrames(page, 2)
        const whatsNewBtn = page.locator('[data-testid="community-settings-whats-new"]:visible').first()
        if ((await whatsNewBtn.count()) > 0) {
          const spotlight = page.locator('[data-testid="community-feature-spotlight-dialog"]').first()
          await whatsNewBtn.click()
          await spotlight.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
          await settleFrames(page, 2)
          if (page.keyboard) await page.keyboard.press('Escape')
          await spotlight.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
          await settleFrames(page, 2)
        }
        await page.locator('[data-testid="community-settings-close"]').click()
        await page.locator('[data-testid="community-settings-shell"]').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
      })
      scenarioTraces.push(analysis)
    }
  }
}

export async function runServerResizeAndDragProbes({
  page,
  cdp,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
}) {
  let resizeGeometry = null
  let sidebarDragGeometry = null

  {
    const srvBBtn = page.locator(`[data-testid="community-server-icon-${dataset.serverB.id}"]`).first()
    const srvABtn = page.locator(`[data-testid="community-server-icon-${dataset.serverA.id}"]`).first()
    if (await srvBBtn.count() && await srvABtn.count()) {
      coveredSurfaces.add('server_switch')
      const serverBLargeRow = page.locator(`[data-testid="community-channel-row-${dataset.serverB.largeCh}"]`)
      await settleChannelWarmVisit(
        page,
        dataset.serverB.largeCh,
        async () => {
          await srvBBtn.click()
          await serverBLargeRow.waitFor({ state: 'visible', timeout: 15000 })
          await serverBLargeRow.click()
        },
        waitForPainted,
        { expectReadAck: true },
      )
      await page.waitForFunction(
        (cid) => {
          const row = document.querySelector(`[data-testid="community-channel-row-${cid}"]`)
          const dot = row?.querySelector('[data-slot="community-channel-unread-indicator"]')
          return !dot || dot.getBoundingClientRect().height === 0
        },
        dataset.serverB.largeCh,
        { timeout: 3000 },
      ).catch(() => {})
      await settleChannelWarmVisit(page, dataset.serverA.largeCh, () => srvABtn.click(), waitForPainted)
      await settleChannelWarmVisit(page, dataset.serverB.largeCh, () => srvBBtn.click(), waitForPainted)
      await settleChannelWarmVisit(page, dataset.serverA.largeCh, () => srvABtn.click(), waitForPainted)

      const analysis = await runWarmSwitchWithFloor({
        cdp,
        page,
        scenario: 'warm_server_switch',
        fn: async () => {
          await srvBBtn.click()
          await waitForPainted(page, dataset.serverB.largeCh, 5)
          await srvABtn.click()
          await waitForPainted(page, dataset.serverA.largeCh, 5)
        },
      })
      scenarioTraces.push(analysis)

      const srvSamples = []
      for (let c = 1; c <= 4; c++) {
        await srvBBtn.click()
        await waitForPainted(page, dataset.serverB.largeCh, 5)
        await srvABtn.click()
        await waitForPainted(page, dataset.serverA.largeCh, 5)
        await settleFrames(page, 2)
        const m = await sampleCdpMetrics(cdp)
        srvSamples.push({ cycle: c, ...m })
      }
      leakProbes.push(
        analyzeNavigationLeak({
          cycleName: 'server_switch',
          samples: srvSamples,
          budget: LEAK_PROBE_STEADY_BUDGET,
        }),
      )
    }
  }

  {
    coveredSurfaces.add('window_resize')
    const widths = [1400, 1200, 1000, 1150, 1400]
    let sidebarBounceMaxPx = 0
    let userBarDesyncMaxPx = 0
    const shellTops = []

    await page.setViewportSize({ width: 1400, height: 900 })
    await page.waitForTimeout(150)

    const baselineOffset = await page.evaluate(() => {
      const sb = document.querySelector('[data-alook="shell-sidebar"]')?.getBoundingClientRect()
      const ub = document.querySelector('[data-testid="community-user-bar"]')?.getBoundingClientRect()
      return sb && ub ? ub.right - sb.right : 0
    })

    await page.evaluate((baseOff) => {
      window.__uiPerfArmResize = () => {
        const readGeom = () => {
          const sidebar = document.querySelector('[data-alook="shell-sidebar"]')
          const userBar = document.querySelector('[data-testid="community-user-bar"]')
          const shell = document.querySelector('[data-slot="community-shell-root"]')
          const sbRect = sidebar?.getBoundingClientRect()
          const ubRect = userBar?.getBoundingClientRect()
          const shRect = shell?.getBoundingClientRect()
          return {
            sidebarW: sbRect ? sbRect.width : null,
            sidebarRight: sbRect ? sbRect.right : null,
            userBarRight: ubRect ? ubRect.right : null,
            shellTop: shRect ? shRect.top : null,
          }
        }
        window.__uiPerfResizePromise = new Promise(resolve => {
          let done = false
          const finish = f1 => {
            if (done) return
            done = true
            requestAnimationFrame(() => {
              setTimeout(() => {
                const f3 = readGeom()
                const f1Off = f1.sidebarRight !== null && f1.userBarRight !== null ? f1.userBarRight - f1.sidebarRight : baseOff
                const f3Off = f3.sidebarRight !== null && f3.userBarRight !== null ? f3.userBarRight - f3.sidebarRight : baseOff
                resolve({
                  sidebarBouncePx: f1.sidebarW !== null && f3.sidebarW !== null ? Math.abs(f1.sidebarW - f3.sidebarW) : 0,
                  userBarDesyncPx: Math.max(Math.abs(f1Off - baseOff), Math.abs(f3Off - baseOff)),
                  shellTop: f3.shellTop,
                })
              }, 70)
            })
          }
          const onResize = () => finish(readGeom())
          window.addEventListener('resize', onResize, { once: true })
          setTimeout(() => { window.removeEventListener('resize', onResize); finish(readGeom()) }, 1500)
        })
      }
    }, baselineOffset)

    const { analysis } = await withAlookCdpTrace(cdp, page, 'window_width_resize', async () => {
      for (let i = 1; i < widths.length; i++) {
        await page.evaluate(() => window.__uiPerfArmResize())
        await page.setViewportSize({ width: widths[i], height: 900 })
        const r = await page.evaluate(() => window.__uiPerfResizePromise)
        sidebarBounceMaxPx = Math.max(sidebarBounceMaxPx, r.sidebarBouncePx)
        userBarDesyncMaxPx = Math.max(userBarDesyncMaxPx, r.userBarDesyncPx)
        if (r.shellTop !== null) shellTops.push(r.shellTop)
      }
    })
    const shellTopDriftPx = shellTops.length >= 2 ? Math.max(...shellTops) - Math.min(...shellTops) : 0
    scenarioTraces.push(analysis)
    resizeGeometry = analyzeResizeGeometry({
      sidebarBounceMaxPx,
      shellTopDriftPx,
      userBarDesyncMaxPx,
      companionLabel: 'UserBar',
    })
  }

  {
    const handleLoc = page.locator('[data-alook="app-surface"] [data-slot="resizable-handle"]:visible').first()
    if (await handleLoc.count()) {
      coveredSurfaces.add('sidebar_drag_resize')
      const inboxTrigger = page.locator('[data-testid="community-inbox-trigger"]').first()
      if (await inboxTrigger.count()) {
        await inboxTrigger.click()
        await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
        await settleFrames(page, 2)
        await page.keyboard.press('Escape')
        await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
        await settleFrames(page, 2)
      }
      const readSidebarUserBar = () => page.evaluate(() => {
        const sb = document.querySelector('[data-alook="shell-sidebar"]')?.getBoundingClientRect()
        const ub = document.querySelector('[data-testid="community-user-bar"]')?.getBoundingClientRect()
        return {
          sidebarW: sb ? sb.width : 0,
          sidebarRight: sb ? sb.right : 0,
          userBarRight: ub ? ub.right : 0,
        }
      })
      const initGeom = await readSidebarUserBar()
      const baselineOffset = initGeom.userBarRight - initGeom.sidebarRight
      let widthAfterForward = initGeom.sidebarW
      let widthAfterReturn = initGeom.sidebarW
      let dragUserBarDesyncMaxPx = 0
      let postSwitchUserBarDesyncPx = 0

      const box1 = await handleLoc.boundingBox()
      let dragStartX = 0
      let dragStartY = 0
      if (box1) {
        dragStartX = Math.round(box1.x + box1.width / 2 + 3)
        dragStartY = Math.round(box1.y + box1.height / 2)
        await page.mouse.move(dragStartX, dragStartY)
        await page.mouse.down()
        await page.mouse.move(dragStartX + 4, dragStartY)
        await settleFrames(page, 2)
      }
      const { analysis } = await withAlookCdpTrace(cdp, page, 'sidebar_drag_resize', async () => {
        if (box1) {
          for (let step = 2; step <= 9; step++) {
            await page.mouse.move(dragStartX + step * 4, dragStartY)
            await settleFrames(page, 1)
            if (step % 4 === 0) {
              const g = await readSidebarUserBar()
              dragUserBarDesyncMaxPx = Math.max(dragUserBarDesyncMaxPx, Math.abs((g.userBarRight - g.sidebarRight) - baselineOffset))
            }
          }
          const afterFwd = await readSidebarUserBar()
          widthAfterForward = afterFwd.sidebarW
          dragUserBarDesyncMaxPx = Math.max(dragUserBarDesyncMaxPx, Math.abs((afterFwd.userBarRight - afterFwd.sidebarRight) - baselineOffset))
        }
      }, { confirmTimingBreach: false })
      await page.mouse.up()
      await settleFrames(page, 2)
      const settledFwd = await readSidebarUserBar()
      widthAfterForward = settledFwd.sidebarW
      dragUserBarDesyncMaxPx = Math.max(dragUserBarDesyncMaxPx, Math.abs((settledFwd.userBarRight - settledFwd.sidebarRight) - baselineOffset))

      const box2 = await handleLoc.boundingBox()
      if (box2) {
        const startX = Math.round(box2.x + box2.width / 2 - 3)
        const startY = Math.round(box2.y + box2.height / 2)
        await page.mouse.move(startX, startY)
        await page.mouse.down()
        for (let step = 1; step <= 8; step++) {
          await page.mouse.move(startX - step * 4, startY)
          await settleFrames(page, 1)
          if (step % 4 === 0) {
            const g = await readSidebarUserBar()
            dragUserBarDesyncMaxPx = Math.max(dragUserBarDesyncMaxPx, Math.abs((g.userBarRight - g.sidebarRight) - baselineOffset))
          }
        }
        await page.mouse.up()
        await settleFrames(page, 2)
        const afterRet = await readSidebarUserBar()
        widthAfterReturn = afterRet.sidebarW
        dragUserBarDesyncMaxPx = Math.max(dragUserBarDesyncMaxPx, Math.abs((afterRet.userBarRight - afterRet.sidebarRight) - baselineOffset))
      }

      if (await inboxTrigger.count()) {
        await inboxTrigger.click()
        await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
        await settleFrames(page, 2)
        const afterInboxOpen = await readSidebarUserBar()
        postSwitchUserBarDesyncPx = Math.max(postSwitchUserBarDesyncPx, Math.abs((afterInboxOpen.userBarRight - afterInboxOpen.sidebarRight) - baselineOffset))
        await page.keyboard.press('Escape')
        await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
        await settleFrames(page, 2)
        const afterInboxClose = await readSidebarUserBar()
        postSwitchUserBarDesyncPx = Math.max(postSwitchUserBarDesyncPx, Math.abs((afterInboxClose.userBarRight - afterInboxClose.sidebarRight) - baselineOffset))
      }

      await page.locator(`[data-testid="community-channel-row-${dataset.serverA.betaCh}"]`).click()
      await waitForPainted(page, dataset.serverA.betaCh, 5)
      await settleFrames(page, 2)
      const afterSwitch1 = await readSidebarUserBar()
      postSwitchUserBarDesyncPx = Math.max(postSwitchUserBarDesyncPx, Math.abs((afterSwitch1.userBarRight - afterSwitch1.sidebarRight) - baselineOffset))

      await page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`).click()
      await waitForPainted(page, dataset.serverA.largeCh, 5)
      await settleFrames(page, 2)
      const afterSwitch2 = await readSidebarUserBar()
      postSwitchUserBarDesyncPx = Math.max(postSwitchUserBarDesyncPx, Math.abs((afterSwitch2.userBarRight - afterSwitch2.sidebarRight) - baselineOffset))

      scenarioTraces.push(analysis)
      sidebarDragGeometry = analyzeSidebarDragGeometry({
        edgeDragDeltaPx: widthAfterForward - initGeom.sidebarW,
        returnDragDeltaPx: widthAfterForward - widthAfterReturn,
        expectedMinDeltaPx: 20,
        userBarDesyncMaxPx: dragUserBarDesyncMaxPx,
        postSwitchUserBarDesyncPx,
        companionLabel: 'UserBar',
        postSwitchLabel: 'channel switch',
      })
    }
  }

  return { resizeGeometry, sidebarDragGeometry }
}

export async function runMemberForumAndDmProbes({
  page,
  cdp,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  runDocsSheetProbeFn,
  withCdpTraceFn = withAlookCdpTrace,
  waitForPaintedFn = waitForPainted,
  settleChannelWarmVisitFn = settleChannelWarmVisit,
}) {
  {
    const memberBtn = page.locator('header button[aria-label="Member list"]:visible').first()
    if (await memberBtn.count()) {
      await memberBtn.click()
      await page.locator('[data-testid^="community-member-row-"]:visible').first().waitFor({ state: 'visible', timeout: 10000 })
      await settleFrames(page, 2)
      await page.keyboard.press('Escape')
      await page.locator('[data-testid^="community-member-row-"]:visible').first().waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
      await settleFrames(page, 2)

      coveredSurfaces.add('member_sidebar')
      const ensureMemberSidebarClosed = async () => {
        const memberRow = page.locator('[data-testid^="community-member-row-"]:visible').first()
        if (await memberRow.isVisible().catch(() => false)) {
          await page.keyboard.press('Escape')
          await memberRow.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
          await settleFrames(page, 2)
        }
      }
      const { analysis } = await withAlookCdpTrace(
        cdp,
        page,
        'member_sidebar_toggle',
        async ({ sampleDomNodes }) => {
          await memberBtn.click()
          await page.locator('[data-testid^="community-member-row-"]:visible').first().waitFor({ state: 'visible', timeout: 10000 })
          await settleFrames(page, 3)
          await sampleDomNodes()
          await page.keyboard.press('Escape')
          await page.locator('[data-testid^="community-member-row-"]:visible').first().waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
        },
        { beforeRetry: ensureMemberSidebarClosed },
      )
      scenarioTraces.push(analysis)
    }
  }

  if (dataset.serverA.forumCh) {
    const forumRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.forumCh}"]`).first()
    const largeRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`).first()
    if (await forumRow.count()) {
      await forumRow.click()
      await page.locator('[data-testid="community-forum-post-list"]').waitFor({ state: 'visible', timeout: 15000 })
      await page.locator('[data-testid^="community-forum-post-"]').first().waitFor({ state: 'visible', timeout: 15000 })
      await settleFrames(page, 3)
      await largeRow.click()
      await waitForPainted(page, dataset.serverA.largeCh, 5)

      coveredSurfaces.add('forum_channel')
      const { analysis } = await withAlookCdpTrace(cdp, page, 'forum_channel_switch_and_scroll', async () => {
        await forumRow.click()
        await page.locator('[data-testid="community-forum-post-list"]').waitFor({ state: 'visible', timeout: 15000 })
        await page.locator('[data-testid^="community-forum-post-"]').first().waitFor({ state: 'visible', timeout: 15000 })
        await settleFrames(page, 2)
        const forumBox = await page.locator('[data-testid="community-forum-post-list"]').first().boundingBox()
        if (forumBox) {
          await page.mouse.move(forumBox.x + forumBox.width / 2, forumBox.y + forumBox.height / 2)
          for (let i = 0; i < 4; i++) {
            await page.mouse.wheel(0, 240)
            await settleFrames(page, 2)
          }
        }
        await largeRow.click()
        await waitForPainted(page, dataset.serverA.largeCh, 5)
      })
      scenarioTraces.push(analysis)
    }
  }

  const docsSheetProbe = await runDocsSheetProbeFn({
    page,
    cdp,
    dataset,
    coveredSurfaces,
    scenarioTraces,
  })

  {
    await page.locator('[data-testid="community-home-button"]').click()
    const dm1Row = page.locator(`[data-testid="community-dm-row-${dataset.dm1}"]`)
    const dm2Row = page.locator(`[data-testid="community-dm-row-${dataset.dm2}"]`)
    await dm1Row.waitFor({ state: 'visible', timeout: 15000 })
    await settleChannelWarmVisitFn(page, dataset.dm1, () => dm1Row.click(), waitForPaintedFn, { expectReadAck: true })
    await settleChannelWarmVisitFn(page, dataset.dm2, () => dm2Row.click(), waitForPaintedFn, { expectReadAck: true })
    await settleChannelWarmVisitFn(page, dataset.dm1, () => dm1Row.click(), waitForPaintedFn)

    coveredSurfaces.add('dm_switch')
    const analysis = await runWarmSwitchWithFloor({
      cdp,
      page,
      scenario: 'warm_dm_switch',
      withCdpTraceFn,
      fn: async () => {
        await dm2Row.click()
        await waitForPaintedFn(page, dataset.dm2, 5)
        await dm1Row.click()
        await waitForPaintedFn(page, dataset.dm1, 5)
      },
    })
    scenarioTraces.push(analysis)
  }

  return { docsSheetProbe }
}
