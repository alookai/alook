import { COLD_CHANNEL_SWITCH_BUDGET, INBOX_TOGGLE_FLOOR_BUDGET } from '../config.mjs'

export const WARM_SWITCH_SKELETON_SELECTOR =
  '[data-message-list-skeleton], [data-slot="community-conversation-surface"] [data-slot="skeleton"]:not([data-html-preview] [data-slot="skeleton"])'
export const UNKNOWN_SUBTYPE_SKELETON_SELECTOR =
  '[data-community-conversation-subtype="unknown"]'
export const INBOX_BACKDROP_SELECTOR =
  '[data-slot="inbox-backdrop"]'
export const INBOX_ERROR_SELECTOR =
  '[role="dialog"][aria-label="Inbox"] [role="alert"]'
export const INBOX_SKELETON_SELECTOR =
  '[data-slot="inbox-pinned-skeleton"], [role="dialog"][aria-label="Inbox"] [data-slot="skeleton"]'
export const MENTION_OPTION_SELECTOR = '[data-testid^="community-mention-option-"]'
export const RICH_PREVIEW_SKELETON_SELECTOR =
  '[data-html-preview][data-html-preview-status="loading"], [data-html-preview]:has([data-slot="skeleton"])'
export const RICH_PREVIEW_FRAME_SELECTOR =
  '[data-html-preview][data-html-preview-status="ready"], iframe[data-testid^="community-html-preview-frame-"]'

function roundStageMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.round(value * 100) / 100
}

export function formatColdChannelSwitchStages(stages) {
  if (!stages) return ''
  const { clickToFetchStartMs, messagesApiMs, fetchEndToPaintMs } = stages
  if (clickToFetchStartMs == null && messagesApiMs == null && fetchEndToPaintMs == null) return ''
  return (
    `click->fetch=${clickToFetchStartMs ?? 'n/a'}ms, ` +
    `api=${messagesApiMs ?? 'n/a'}ms, ` +
    `fetch->paint=${fetchEndToPaintMs ?? 'n/a'}ms`
  )
}

export function analyzeColdChannelSwitchFloor({
  scenario = 'cold_channel_switch',
  clickToPaintMs = 0,
  clickToFetchStartMs = null,
  messagesApiMs = null,
  fetchEndToPaintMs = null,
  budget = COLD_CHANNEL_SWITCH_BUDGET,
}) {
  const roundedMs = Math.round(Number(clickToPaintMs ?? 0) * 100) / 100
  const maxClickToPaintMs = Number(budget?.maxClickToPaintMs ?? COLD_CHANNEL_SWITCH_BUDGET.maxClickToPaintMs)
  const stages = {
    clickToFetchStartMs: roundStageMs(clickToFetchStartMs),
    messagesApiMs: roundStageMs(messagesApiMs),
    fetchEndToPaintMs: roundStageMs(fetchEndToPaintMs),
  }
  const stageText = formatColdChannelSwitchStages(stages)
  const hazards = []
  if (roundedMs > maxClickToPaintMs) {
    hazards.push({
      ruleId: 'runtime-cold-channel-switch-budget',
      category: 'cold-channel-switch-floor',
      severity: 'error',
      scenario,
      clickToPaintMs: roundedMs,
      maxClickToPaintMs,
      stages,
      reason:
        `Cold channel switch "${scenario}" took ${roundedMs}ms click-to-paint ` +
        `(budget: <= ${maxClickToPaintMs}ms${stageText ? `; ${stageText}` : ''}).`,
    })
  }
  return {
    scenario,
    clickToPaintMs: roundedMs,
    stages,
    budget: { maxClickToPaintMs },
    hazards,
  }
}

export function analyzeThemeSwitchFloor({
  scenario = 'theme_switch',
  transitionsCompleted = 0,
  expectedTransitions = 2,
  modeMismatches = [],
}) {
  const hazards = []
  if (transitionsCompleted < expectedTransitions) {
    hazards.push({
      ruleId: 'runtime-theme-switch-incomplete',
      category: 'theme-switch-floor',
      severity: 'error',
      scenario,
      transitionsCompleted,
      expectedTransitions,
      reason: `Theme switch "${scenario}" completed ${transitionsCompleted}/${expectedTransitions} mode transitions.`,
    })
  }
  if (modeMismatches.length > 0) {
    hazards.push({
      ruleId: 'runtime-theme-switch-mode-mismatch',
      category: 'theme-switch-floor',
      severity: 'error',
      scenario,
      modeMismatches,
      reason: `Theme switch "${scenario}" observed root attribute/class drift: ${modeMismatches.join('; ')}.`,
    })
  }
  return {
    scenario,
    transitionsCompleted,
    expectedTransitions,
    modeMismatches,
    hazards,
  }
}

export function analyzeInboxJumpFloor({
  scenario = 'inbox_channel_jump',
  skeletonCount = 0,
  blockingMessageRequests = [],
  backdropStillMountedOnCommit = false,
}) {
  const hazards = []
  if (skeletonCount > 0) {
    hazards.push({
      ruleId: 'runtime-inbox-jump-skeleton-flash',
      category: 'inbox-jump-floor',
      severity: 'error',
      scenario,
      skeletonCount,
      reason: `Inbox channel jump "${scenario}" flashed ${skeletonCount} skeleton node(s) (budget: 0).`,
    })
  }
  if (blockingMessageRequests.length > 0) {
    hazards.push({
      ruleId: 'runtime-inbox-jump-blocking-messages',
      category: 'inbox-jump-floor',
      severity: 'error',
      scenario,
      blockingMessageRequests,
      reason: `Inbox channel jump "${scenario}" fired ${blockingMessageRequests.length} blocking /messages request(s) after hover warmup (budget: 0): ${blockingMessageRequests.join(', ')}.`,
    })
  }
  if (backdropStillMountedOnCommit) {
    hazards.push({
      ruleId: 'runtime-inbox-jump-backdrop-overlap',
      category: 'inbox-jump-floor',
      severity: 'error',
      scenario,
      reason: `Inbox channel jump "${scenario}" left [data-slot="inbox-backdrop"] mounted while destination channel painted.`,
    })
  }
  return {
    scenario,
    skeletonCount,
    blockingMessageRequests,
    backdropStillMountedOnCommit,
    hazards,
  }
}

export function analyzeThreadOpenFloor({
  scenario = 'thread_first_open_and_create',
  unknownSkeletonCount = 0,
  createdThreadId = null,
  requireCreatedThread = false,
  newThreadMessageRequests = [],
  redundantOpenerRequests = [],
}) {
  const hazards = []
  if (unknownSkeletonCount > 0) {
    hazards.push({
      ruleId: 'runtime-thread-unknown-skeleton-flash',
      category: 'thread-open-floor',
      severity: 'error',
      scenario,
      unknownSkeletonCount,
      reason: `Thread open "${scenario}" fell back to unknown-subtype skeleton ${unknownSkeletonCount} time(s) (budget: 0).`,
    })
  }
  if (requireCreatedThread && !createdThreadId) {
    hazards.push({
      ruleId: 'runtime-thread-create-not-exercised',
      category: 'thread-open-floor',
      severity: 'error',
      scenario,
      reason: `Thread probe "${scenario}" did not complete a POST /api/community/channels thread creation step.`,
    })
  }
  if (newThreadMessageRequests.length > 0) {
    hazards.push({
      ruleId: 'runtime-thread-create-followup-messages',
      category: 'thread-open-floor',
      severity: 'error',
      scenario,
      newThreadMessageRequests,
      reason: `Newly created 0-message thread in "${scenario}" fired ${newThreadMessageRequests.length} redundant GET /messages request(s) (budget: 0): ${newThreadMessageRequests.join(', ')}.`,
    })
  }
  if (redundantOpenerRequests.length > 0) {
    hazards.push({
      ruleId: 'runtime-thread-redundant-opener-fetch',
      category: 'thread-open-floor',
      severity: 'error',
      scenario,
      redundantOpenerRequests,
      reason: `Thread open "${scenario}" fired ${redundantOpenerRequests.length} redundant GET /messages/:openerId request(s) (budget: 0): ${redundantOpenerRequests.join(', ')}.`,
    })
  }
  return {
    scenario,
    unknownSkeletonCount,
    createdThreadId,
    newThreadMessageRequests,
    redundantOpenerRequests,
    hazards,
  }
}

export function analyzeWarmSwitchFloor({
  scenario,
  skeletonCount = 0,
  blockingMessageRequests = [],
}) {
  const hazards = []
  if (skeletonCount > 0) {
    hazards.push({
      ruleId: 'runtime-warm-switch-skeleton-flash',
      category: 'warm-switch-floor',
      severity: 'error',
      scenario,
      skeletonCount,
      reason: `Warm switch "${scenario}" flashed ${skeletonCount} message/conversation skeleton node(s) (budget: 0).`,
    })
  }
  if (blockingMessageRequests.length > 0) {
    hazards.push({
      ruleId: 'runtime-warm-switch-blocking-messages',
      category: 'warm-switch-floor',
      severity: 'error',
      scenario,
      blockingMessageRequests,
      reason: `Warm switch "${scenario}" fired ${blockingMessageRequests.length} blocking /messages request(s) before paint (budget: 0): ${blockingMessageRequests.join(', ')}.`,
    })
  }
  return {
    scenario,
    skeletonCount,
    blockingMessageRequests,
    hazards,
  }
}

export function analyzeComposerAutocompleteFloor({
  scenario = 'composer_typing',
  suggestionCount = 0,
  networkRequests = [],
}) {
  const hazards = []
  if (suggestionCount < 1) {
    hazards.push({
      ruleId: 'runtime-composer-mention-missing-suggestions',
      category: 'autocomplete-floor',
      severity: 'error',
      scenario,
      suggestionCount,
      reason: `Composer "@" autocomplete during "${scenario}" rendered ${suggestionCount} suggestion(s) (expected ≥ 1).`,
    })
  }
  if (networkRequests.length > 0) {
    hazards.push({
      ruleId: 'runtime-composer-mention-network-fetch',
      category: 'autocomplete-floor',
      severity: 'error',
      scenario,
      networkRequests,
      reason: `Composer "@" autocomplete during "${scenario}" triggered ${networkRequests.length} network request(s) (budget: 0): ${networkRequests.join(', ')}.`,
    })
  }
  return {
    scenario,
    suggestionCount,
    networkRequests,
    hazards,
  }
}

export function analyzeInboxToggleFloor({
  scenario = 'popover_inbox_toggle',
  loadErrorCount = 0,
  skeletonCount = 0,
  attentionRequests = [],
  messageRequests = [],
  firstVisibleMotionMs = null,
  messagesPaintedMs = null,
  requireWallClock = false,
  budget = INBOX_TOGGLE_FLOOR_BUDGET,
}) {
  const hazards = []
  if (loadErrorCount > budget.maxLoadErrors) {
    hazards.push({
      ruleId: 'runtime-inbox-load-error-flash',
      category: 'inbox-floor',
      severity: 'error',
      scenario,
      loadErrorCount,
      reason: `Cached Inbox reopen "${scenario}" rendered ${loadErrorCount} <AttentionLoadError /> alert(s) (budget: ≤ ${budget.maxLoadErrors}).`,
    })
  }
  if (skeletonCount > budget.maxSkeletonFlashes) {
    hazards.push({
      ruleId: 'runtime-inbox-skeleton-flash',
      category: 'inbox-floor',
      severity: 'error',
      scenario,
      skeletonCount,
      reason: `Cached Inbox reopen "${scenario}" flashed ${skeletonCount} skeleton node(s) (budget: ≤ ${budget.maxSkeletonFlashes}).`,
    })
  }
  if (attentionRequests.length > budget.maxAttentionRequestsOnCachedReopen) {
    hazards.push({
      ruleId: 'runtime-inbox-cached-reopen-attention-fetch',
      category: 'inbox-floor',
      severity: 'error',
      scenario,
      attentionRequests,
      reason: `Cached Inbox reopen "${scenario}" fired ${attentionRequests.length} /users/me/attention request(s) (budget: ≤ ${budget.maxAttentionRequestsOnCachedReopen}).`,
    })
  }
  if (budget.forbidMessagesWaterfall && messageRequests.length > 0) {
    hazards.push({
      ruleId: 'runtime-inbox-messages-waterfall',
      category: 'inbox-floor',
      severity: 'error',
      scenario,
      messageRequests,
      reason: `Cached Inbox reopen "${scenario}" triggered ${messageRequests.length} /messages waterfall request(s) (budget: 0): ${messageRequests.join(', ')}.`,
    })
  }
  const roundedMotionMs = firstVisibleMotionMs != null && Number.isFinite(Number(firstVisibleMotionMs))
    ? Math.round(Number(firstVisibleMotionMs) * 100) / 100
    : null
  const roundedMessagesMs = messagesPaintedMs != null && Number.isFinite(Number(messagesPaintedMs))
    ? Math.round(Number(messagesPaintedMs) * 100) / 100
    : null
  if (requireWallClock && Number.isFinite(budget.maxFirstVisibleMotionMs) && roundedMotionMs === null) {
    hazards.push({
      ruleId: 'runtime-inbox-first-visible-motion-missing',
      category: 'inbox-floor',
      severity: 'error',
      scenario,
      maxFirstVisibleMotionMs: budget.maxFirstVisibleMotionMs,
      reason:
        `Inbox open "${scenario}" did not record pointerdown->first-visible-motion timing ` +
        `(fail-closed; check selector drift or open timeout).`,
    })
  } else if (
    roundedMotionMs !== null
    && Number.isFinite(budget.maxFirstVisibleMotionMs)
    && roundedMotionMs > budget.maxFirstVisibleMotionMs
  ) {
    hazards.push({
      ruleId: 'runtime-inbox-first-visible-motion-budget',
      category: 'inbox-floor',
      severity: 'error',
      scenario,
      firstVisibleMotionMs: roundedMotionMs,
      maxFirstVisibleMotionMs: budget.maxFirstVisibleMotionMs,
      reason:
        `Inbox open "${scenario}" took ${roundedMotionMs}ms from pointerdown to first visible card motion ` +
        `(budget: <= ${budget.maxFirstVisibleMotionMs}ms).`,
    })
  }
  if (requireWallClock && Number.isFinite(budget.maxMessagesPaintedMs) && roundedMessagesMs === null) {
    hazards.push({
      ruleId: 'runtime-inbox-messages-painted-missing',
      category: 'inbox-floor',
      severity: 'error',
      scenario,
      maxMessagesPaintedMs: budget.maxMessagesPaintedMs,
      reason:
        `Inbox open "${scenario}" did not record pointerdown->messages-painted timing ` +
        `(fail-closed; check selector drift or open timeout).`,
    })
  } else if (
    roundedMessagesMs !== null
    && Number.isFinite(budget.maxMessagesPaintedMs)
    && roundedMessagesMs > budget.maxMessagesPaintedMs
  ) {
    hazards.push({
      ruleId: 'runtime-inbox-messages-painted-budget',
      category: 'inbox-floor',
      severity: 'error',
      scenario,
      messagesPaintedMs: roundedMessagesMs,
      maxMessagesPaintedMs: budget.maxMessagesPaintedMs,
      reason:
        `Inbox open "${scenario}" took ${roundedMessagesMs}ms from pointerdown to first messages paint ` +
        `(budget: <= ${budget.maxMessagesPaintedMs}ms).`,
    })
  }
  return {
    scenario,
    loadErrorCount,
    skeletonCount,
    attentionRequests,
    messageRequests,
    firstVisibleMotionMs: roundedMotionMs,
    messagesPaintedMs: roundedMessagesMs,
    budget: {
      maxFirstVisibleMotionMs: budget.maxFirstVisibleMotionMs ?? null,
      maxMessagesPaintedMs: budget.maxMessagesPaintedMs ?? null,
    },
    hazards,
  }
}

export function analyzeRichPreviewRevisitFloor({
  scenario = 'warm_rich_preview_revisit',
  skeletonCount = 0,
  maxSkeletonFlashes = 0,
  iframeRemountCount = 0,
  blockingPreviewRequests = [],
  observedPreviewCount = 0,
  requireObservedPreview = false,
}) {
  const hazards = []
  if (requireObservedPreview && observedPreviewCount < 1) {
    hazards.push({
      ruleId: 'runtime-rich-preview-revisit-not-observed',
      category: 'rich-preview-revisit-floor',
      severity: 'error',
      scenario,
      observedPreviewCount,
      reason: `Warm rich-preview revisit "${scenario}" observed 0 preview/iframe nodes; refusing vacuous pass.`,
    })
  }
  if (skeletonCount > maxSkeletonFlashes) {
    hazards.push({
      ruleId: 'runtime-rich-preview-revisit-skeleton-flash',
      category: 'rich-preview-revisit-floor',
      severity: 'error',
      scenario,
      skeletonCount,
      maxSkeletonFlashes,
      reason: `Warm rich-preview revisit "${scenario}" flashed ${skeletonCount} skeleton node(s) (budget: ≤ ${maxSkeletonFlashes}).`,
    })
  }
  if (iframeRemountCount > 0) {
    hazards.push({
      ruleId: 'runtime-rich-preview-revisit-iframe-remount',
      category: 'rich-preview-revisit-floor',
      severity: 'error',
      scenario,
      iframeRemountCount,
      reason: `Warm rich-preview revisit "${scenario}" remounted ${iframeRemountCount} preview <iframe> node(s) (budget: 0).`,
    })
  }
  if (blockingPreviewRequests.length > 0) {
    hazards.push({
      ruleId: 'runtime-rich-preview-revisit-blocking-fetch',
      category: 'rich-preview-revisit-floor',
      severity: 'error',
      scenario,
      blockingPreviewRequests,
      reason: `Warm rich-preview revisit "${scenario}" fired ${blockingPreviewRequests.length} blocking preview/attachment request(s) (budget: 0): ${blockingPreviewRequests.join(', ')}.`,
    })
  }
  return {
    scenario,
    observedPreviewCount,
    requireObservedPreview,
    skeletonCount,
    maxSkeletonFlashes,
    iframeRemountCount,
    blockingPreviewRequests,
    hazards,
  }
}

export async function startIframeRemountObserver(page, key) {
  if (typeof page?.evaluate !== 'function') return
  await page.evaluate((observerKey) => {
    const READY_PREVIEW_SELECTOR = '[data-html-preview][data-html-preview-status="ready"]'
    const PREVIEW_IFRAME_SELECTOR = 'iframe[data-testid^="community-html-preview-frame-"]'
    const store = (window.__uiPerfIframeObservers ??= {})
    store[observerKey]?.disconnect?.()
    let disconnectedCount = 0
    let connectedCount = 0
    let remountCount = 0
    let pendingAnonymousRemounts = 0
    const mountsByFrameKey = new Map()
    const readyPreviewKeys = new Set()
    const collectElements = (node, selector) => {
      if (node === document) return Array.from(document.querySelectorAll(selector))
      if (!(node instanceof Element)) return []
      const out = []
      if (node.matches(selector)) out.push(node)
      if (node.childElementCount > 0) out.push(...node.querySelectorAll(selector))
      return out
    }
    const frameKeyOf = (iframe) =>
      iframe.getAttribute('data-testid')
      || iframe.getAttribute('title')
      || iframe.getAttribute('src')
      || ''
    const recordReadyPreview = (el) => {
      const keyStr = el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.tagName
      readyPreviewKeys.add(keyStr)
    }
    const isReadyPreviewIframe = (iframe) => {
      if (!iframe.matches(PREVIEW_IFRAME_SELECTOR)) return false
      const host = iframe.closest('[data-html-preview]')
      return !host || host.getAttribute('data-html-preview-status') === 'ready'
    }
    const scanReadyPreviews = (root) => {
      for (const preview of collectElements(root, READY_PREVIEW_SELECTOR)) {
        recordReadyPreview(preview)
      }
      for (const iframe of collectElements(root, PREVIEW_IFRAME_SELECTOR)) {
        if (isReadyPreviewIframe(iframe)) recordReadyPreview(iframe)
      }
    }
    for (const iframe of document.querySelectorAll('iframe')) {
      const k = frameKeyOf(iframe)
      if (k) mountsByFrameKey.set(k, (mountsByFrameKey.get(k) ?? 0) + 1)
    }
    scanReadyPreviews(document)
    const observer = new MutationObserver((records) => {
      for (const rec of records) {
        if (rec.type === 'attributes' && rec.target instanceof Element) {
          if (rec.target.matches(READY_PREVIEW_SELECTOR)) {
            scanReadyPreviews(rec.target)
          }
          continue
        }
        for (const removed of rec.removedNodes) {
          const iframes = collectElements(removed, 'iframe')
          for (const iframe of iframes) {
            disconnectedCount += 1
            if (!frameKeyOf(iframe)) pendingAnonymousRemounts += 1
          }
        }
        for (const added of rec.addedNodes) {
          const iframes = collectElements(added, 'iframe')
          for (const iframe of iframes) {
            connectedCount += 1
            const k = frameKeyOf(iframe)
            if (k) {
              const next = (mountsByFrameKey.get(k) ?? 0) + 1
              mountsByFrameKey.set(k, next)
              if (next > 1) remountCount += 1
            } else if (pendingAnonymousRemounts > 0) {
              pendingAnonymousRemounts -= 1
              remountCount += 1
            }
          }
          scanReadyPreviews(added)
        }
      }
    })
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-html-preview-status'],
    })
    store[observerKey] = {
      disconnect: () => {
        scanReadyPreviews(document)
        observer.disconnect()
        delete store[observerKey]
        return {
          disconnectedCount,
          connectedCount,
          remountCount,
          observedPreviewCount: readyPreviewKeys.size,
        }
      },
    }
  }, key)
}

export async function waitForRichPreviewReady(page, channelId, { timeoutMs = 10000 } = {}) {
  await page.waitForFunction(
    ({ cid }) => {
      const surface = cid
        ? document.querySelector(`[data-slot="community-conversation-surface"][data-channel-id="${cid}"]`)
        : document.querySelector('[data-slot="community-conversation-surface"]')
      if (!surface) return false
      if (surface.querySelector('[data-html-preview][data-html-preview-status="ready"]')) return true
      const iframes = surface.querySelectorAll('iframe[data-testid^="community-html-preview-frame-"]')
      for (const iframe of iframes) {
        const host = iframe.closest('[data-html-preview]')
        if (!host || host.getAttribute('data-html-preview-status') === 'ready') return true
      }
      return false
    },
    { cid: channelId ?? null },
    { timeout: timeoutMs },
  )
  return true
}

export async function stopIframeRemountObserver(page, key) {
  if (typeof page?.evaluate !== 'function') {
    return { disconnectedCount: 0, connectedCount: 0, remountCount: 0, observedPreviewCount: 0 }
  }
  return page.evaluate((observerKey) => {
    const store = window.__uiPerfIframeObservers
    return store?.[observerKey]?.disconnect?.() ?? { disconnectedCount: 0, connectedCount: 0, remountCount: 0, observedPreviewCount: 0 }
  }, key)
}

export async function startDomSelectorObserver(page, key, selector) {
  await page.evaluate(({ observerKey, targetSelector }) => {
    const store = (window.__uiPerfDomObservers ??= {})
    store[observerKey]?.disconnect?.()
    let seen = 0
    const check = () => {
      const count = document.querySelectorAll(targetSelector).length
      if (count > seen) seen = count
    }
    const observer = new MutationObserver(check)
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true })
    check()
    store[observerKey] = {
      disconnect: () => {
        check()
        observer.disconnect()
        delete store[observerKey]
        return seen
      },
    }
  }, { observerKey: key, targetSelector: selector })
}

export async function stopDomSelectorObserver(page, key) {
  return page.evaluate((observerKey) => {
    const store = window.__uiPerfDomObservers
    return store?.[observerKey]?.disconnect?.() ?? 0
  }, key)
}

export async function collectApiRequestsDuring(page, baseOrigin, fn, { slicePreviousEntries = false } = {}) {
  const prevCount = slicePreviousEntries
    ? await page.evaluate(() => performance.getEntriesByType('resource').length)
    : 0
  const records = []
  const reqMap = new Map()
  const onRequest = req => {
    try {
      const parsed = new URL(req.url())
      if (parsed.origin !== baseOrigin) return
      if (!parsed.pathname.startsWith('/api/community/') && !parsed.pathname.startsWith('/api/work/')) return
      if (/\/(?:avatar|icon|attachments)(?:\/|$)/.test(parsed.pathname)) return
      const record = {
        method: req.method(),
        pathname: parsed.pathname,
        search: parsed.search,
        url: parsed.href,
        status: null,
        failed: false,
        startTime: performance.now(),
        responseEnd: null,
      }
      records.push(record)
      reqMap.set(req, record)
    } catch {}
  }
  const onResponse = res => {
    const record = reqMap.get(res.request())
    if (record) record.status = res.status()
  }
  const onFinished = req => {
    const record = reqMap.get(req)
    if (record) record.responseEnd = performance.now()
  }
  const onFailed = req => {
    const record = reqMap.get(req)
    if (record) {
      record.failed = true
      record.responseEnd = performance.now()
    }
  }
  page.on('request', onRequest)
  page.on('response', onResponse)
  page.on('requestfinished', onFinished)
  page.on('requestfailed', onFailed)
  try {
    await fn()
  } finally {
    page.off('request', onRequest)
    page.off('response', onResponse)
    page.off('requestfinished', onFinished)
    page.off('requestfailed', onFailed)
  }
  const resourceTimings = await page.evaluate(offset =>
    performance.getEntriesByType('resource').slice(offset).map(entry => ({
      name: entry.name,
      startTime: entry.startTime,
      responseEnd: entry.responseEnd,
    })),
  prevCount)
  const timingByUrl = new Map()
  for (const entry of resourceTimings) {
    const queue = timingByUrl.get(entry.name) ?? []
    queue.push(entry)
    timingByUrl.set(entry.name, queue)
  }
  for (const record of records) {
    const matched = timingByUrl.get(record.url)?.shift()
    if (matched) {
      record.startTime = matched.startTime
      record.responseEnd = matched.responseEnd
    }
  }
  return records
}

export async function settleChannelWarmVisit(
  page,
  channelId,
  triggerFn,
  waitForPaintedFn,
  { expectReadAck = false, expectRichPreview = false, readAckTimeoutMs = 900 } = {},
) {
  let inflight = 0
  let readAckSettled = false
  let resolveIdle = null
  let resolveReadAck = null
  const matchPath = url => {
    try {
      const { pathname } = new URL(url)
      if (pathname === `/api/community/channels/${channelId}/messages`) return 'messages'
      if (pathname === `/api/community/channels/${channelId}/read`) return 'read'
    } catch {}
    return null
  }
  const onReq = req => {
    const kind = matchPath(req.url())
    if (!kind) return
    inflight++
  }
  const onDone = req => {
    const kind = matchPath(req.url())
    if (!kind) return
    inflight = Math.max(0, inflight - 1)
    if (kind === 'read') {
      readAckSettled = true
      resolveReadAck?.()
    }
    if (inflight === 0 && resolveIdle) resolveIdle()
  }
  page.on('request', onReq)
  page.on('requestfinished', onDone)
  page.on('requestfailed', onDone)
  try {
    await triggerFn()
    await waitForPaintedFn(page, channelId, 5)
    if ((expectRichPreview || expectReadAck) && typeof page?.locator === 'function') {
      const scrollToPresentBtn = page.locator('[data-testid="community-scroll-to-present"]').first()
      if (await scrollToPresentBtn.isVisible().catch(() => false)) {
        await scrollToPresentBtn.click().catch(() => {})
        await scrollToPresentBtn.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      }
    }
    if (expectRichPreview) {
      await waitForRichPreviewReady(page, channelId)
    }
    if (expectReadAck && !readAckSettled) {
      await Promise.race([
        new Promise(r => { resolveReadAck = r }),
        page.waitForTimeout(readAckTimeoutMs),
      ])
    } else {
      await page.waitForTimeout(150)
    }
    if (inflight > 0) {
      await Promise.race([
        new Promise(r => { resolveIdle = r }),
        page.waitForTimeout(3000),
      ])
    }
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
  } finally {
    page.off('request', onReq)
    page.off('requestfinished', onDone)
    page.off('requestfailed', onDone)
  }
}
