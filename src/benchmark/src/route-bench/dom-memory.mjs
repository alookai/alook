import {
  finiteNumbers,
  round2,
  sanitizeAttributionText,
  summarizeMetric,
} from './attribution-sanitize.mjs'
import { ROUTE_TYPES } from './constants.mjs'

export const DOM_REGION_NAMES = Object.freeze([
  'ServerRail',
  'ChannelSidebar',
  'DmSidebar',
  'ForumPostList',
  'MessageList',
  'Composer',
  'Overlays',
])

export const DOM_REGION_SELECTORS = Object.freeze({
  ServerRail: Object.freeze([
    '[data-alook="server-rail"]',
    '[data-testid="community-server-rail-scroll"]',
  ]),
  ChannelSidebar: Object.freeze([
    '[data-alook="channel-sidebar"]',
    '[data-testid="community-channel-sidebar-scroll"]',
  ]),
  DmSidebar: Object.freeze([
    'aside:has([data-slot="dm-sidebar-list"])',
    '[data-slot="dm-sidebar-list"]',
  ]),
  ForumPostList: Object.freeze([
    '[data-testid="community-forum-post-list"]',
    '[data-community-conversation-subtype="forum"]',
  ]),
  MessageList: Object.freeze([
    '[data-alook="message-stream"]',
    '[data-testid="community-message-scroller"]',
  ]),
  Composer: Object.freeze([
    '[data-testid="community-composer-shell"]',
    '[data-slot="community-conversation-footer"]',
    '[data-slot="community-composer-base"]',
  ]),
  Overlays: Object.freeze([
    '[data-slot="dialog-portal"]',
    '[data-slot="alert-dialog-portal"]',
    '[data-slot="sheet-portal"]',
    '[data-slot="popover-portal"]',
    '[data-slot="dropdown-menu-portal"]',
    '[data-slot="context-menu-portal"]',
    '[data-slot="message-notification-portal"]',
    '[data-base-ui-portal]',
    '[data-slot="dialog-overlay"]',
    '[data-slot="alert-dialog-overlay"]',
    '[data-slot="sheet-overlay"]',
    '[data-slot="popover-backdrop"]',
    '[data-slot="context-menu-backdrop"]',
    '[data-slot="popover-positioner"]',
    '[data-slot="dialog-content"]',
    '[data-slot="alert-dialog-content"]',
    '[data-slot="sheet-content"]',
    '[data-slot="popover-content"]',
    '[data-slot="dropdown-menu-content"]',
    '[data-slot="dropdown-menu-sub-content"]',
    '[data-slot="context-menu-content"]',
    '[data-slot="context-menu-sub-content"]',
    '[data-slot="select-content"]',
    '[data-slot="tooltip-content"]',
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[role="tooltip"]',
    '[role="menu"]',
  ]),
})

export function collectDomBreakdownInPage({ regionSelectors, topN = 8, maxScanCandidates = 800 } = {}) {
  const safeQueryAll = (selector) => {
    try {
      return Array.from(document.querySelectorAll(selector))
    } catch {
      return []
    }
  }

  const dedupeNonNested = (nodes) => {
    const unique = []
    const seen = new Set()
    for (const node of nodes) {
      if (!node || seen.has(node)) continue
      seen.add(node)
      unique.push(node)
    }
    return unique.filter(candidate =>
      !unique.some(other => other !== candidate && typeof other.contains === 'function' && other.contains(candidate)),
    )
  }

  const countSubtreeNodes = (el) => {
    if (!el || typeof el.getElementsByTagName !== 'function') return 0
    return 1 + el.getElementsByTagName('*').length
  }

  const totalNodes = document.getElementsByTagName('*').length
  const svgNodes = document.getElementsByTagName('svg').length
  const regions = {}

  for (const [regionName, selectors] of Object.entries(regionSelectors || {})) {
    const matched = []
    const isUnionRegion = regionName === 'Overlays'
    for (const sel of selectors) {
      const found = safeQueryAll(sel)
      if (found.length > 0) {
        matched.push(...found)
        if (!isUnionRegion) break
      }
    }
    const roots = dedupeNonNested(matched)
    let count = 0
    for (const root of roots) {
      count += countSubtreeNodes(root)
    }
    regions[regionName] = count
  }

  const describeContainer = (el) => {
    const tag = String(el.tagName || 'div').toLowerCase()
    const testId = typeof el.getAttribute === 'function' ? el.getAttribute('data-testid') : null
    if (testId) return `${tag}[data-testid="${testId.slice(0, 64)}"]`
    const slot = typeof el.getAttribute === 'function' ? el.getAttribute('data-slot') : null
    if (slot) return `${tag}[data-slot="${slot.slice(0, 64)}"]`
    const alook = typeof el.getAttribute === 'function' ? el.getAttribute('data-alook') : null
    if (alook) return `${tag}[data-alook="${alook.slice(0, 64)}"]`
    const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null
    if (role) return `${tag}[role="${role.slice(0, 48)}"]`
    return tag
  }

  const candidateSelectors = ['[data-testid]', '[data-slot]', '[data-alook]', '[role]']
  const seenCandidates = new Set()
  const byDescriptor = new Map()
  let scanned = 0

  for (const sel of candidateSelectors) {
    if (scanned >= maxScanCandidates) break
    const matches = safeQueryAll(sel)
    for (const el of matches) {
      if (scanned >= maxScanCandidates) break
      if (!el || seenCandidates.has(el)) continue
      seenCandidates.add(el)
      const tag = String(el.tagName || '').toUpperCase()
      if (tag === 'HTML' || tag === 'BODY') continue
      const childCount = el.children ? el.children.length : 0
      if (childCount === 0) continue
      scanned += 1
      const nodes = countSubtreeNodes(el)
      if (nodes <= 1) continue
      const svgs = typeof el.getElementsByTagName === 'function' ? el.getElementsByTagName('svg').length : 0
      const descriptor = describeContainer(el)
      const existing = byDescriptor.get(descriptor)
      if (!existing || nodes > existing.nodes) {
        byDescriptor.set(descriptor, { descriptor, nodes, svgs })
      }
    }
  }

  const topContainers = Array.from(byDescriptor.values())
    .sort((a, b) => (b.nodes !== a.nodes ? b.nodes - a.nodes : a.descriptor.localeCompare(b.descriptor)))
    .slice(0, Math.max(1, topN))

  return {
    totalNodes,
    svgNodes,
    regions,
    topContainers,
  }
}

function nonNegativeInt(value) {
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : 0
}

export function sanitizeDomBreakdown(raw, { topN = 8 } = {}) {
  if (!raw || typeof raw !== 'object') return null
  const regions = {}
  for (const name of DOM_REGION_NAMES) {
    regions[name] = nonNegativeInt(raw.regions?.[name])
  }
  const topContainers = Array.isArray(raw.topContainers)
    ? raw.topContainers
        .filter(item => item && typeof item === 'object')
        .map(item => ({
          descriptor: sanitizeAttributionText(String(item.descriptor ?? ''), { maxLength: 100, fallback: 'element' }),
          nodes: nonNegativeInt(item.nodes),
          svgs: nonNegativeInt(item.svgs),
        }))
        .sort((a, b) => (b.nodes !== a.nodes ? b.nodes - a.nodes : a.descriptor.localeCompare(b.descriptor)))
        .slice(0, topN)
    : []

  return {
    totalNodes: nonNegativeInt(raw.totalNodes),
    svgNodes: nonNegativeInt(raw.svgNodes),
    regions,
    topContainers,
  }
}

export async function sampleDomBreakdown(page, { topN = 8 } = {}) {
  const raw = await page.evaluate(collectDomBreakdownInPage, {
    regionSelectors: DOM_REGION_SELECTORS,
    topN,
    maxScanCandidates: 800,
  })
  return sanitizeDomBreakdown(raw, { topN })
}

function buildProgression(initial, peak, final) {
  const initVal = typeof initial === 'number' && Number.isFinite(initial) ? round2(initial) : null
  const peakVal = typeof peak === 'number' && Number.isFinite(peak) ? round2(peak) : null
  const finalVal = typeof final === 'number' && Number.isFinite(final) ? round2(final) : null
  const netDelta = initVal !== null && finalVal !== null ? round2(finalVal - initVal) : null
  return {
    initial: initVal,
    peak: peakVal,
    final: finalVal,
    netDelta,
  }
}

function firstFinite(...values) {
  for (const val of values) {
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return null
}

function maxFinite(values) {
  const nums = finiteNumbers(values)
  return nums.length > 0 ? Math.max(...nums) : null
}

export function summarizeMemoryAndDomRetention({
  samples = [],
  peaks = null,
  activeRouteTypes = ROUTE_TYPES,
} = {}) {
  const okSamples = Array.isArray(samples) ? samples.filter(s => s && s.ok) : []

  const firstSample = okSamples[0] ?? null
  const lastSample = okSamples[okSamples.length - 1] ?? null

  const initialJsHeapUsedMb = firstFinite(peaks?.initialJsHeapUsedMb, firstSample?.beforeMetrics?.jsHeapUsedMb)
  const finalJsHeapUsedMb = firstFinite(peaks?.finalJsHeapUsedMb, lastSample?.afterMetrics?.jsHeapUsedMb)
  const peakJsHeapUsedMb = firstFinite(
    peaks?.peakJsHeapUsedMb,
    maxFinite(okSamples.flatMap(s => [s.beforeMetrics?.jsHeapUsedMb, s.afterMetrics?.jsHeapUsedMb])),
  )

  const initialDomNodes = firstFinite(peaks?.initialDomNodes, firstSample?.beforeMetrics?.domNodes)
  const finalDomNodes = firstFinite(peaks?.finalDomNodes, lastSample?.afterMetrics?.domNodes)
  const peakDomNodes = firstFinite(
    peaks?.peakDomNodes,
    maxFinite(okSamples.flatMap(s => [s.beforeMetrics?.domNodes, s.afterMetrics?.domNodes])),
  )

  const initialCdpNodes = firstFinite(peaks?.initialCdpNodes, firstSample?.beforeMetrics?.cdpNodes)
  const finalCdpNodes = firstFinite(peaks?.finalCdpNodes, lastSample?.afterMetrics?.cdpNodes)
  const peakCdpNodes = firstFinite(
    peaks?.peakCdpNodes,
    maxFinite(okSamples.flatMap(s => [s.beforeMetrics?.cdpNodes, s.afterMetrics?.cdpNodes])),
  )

  const initialJsEventListeners = firstFinite(
    peaks?.initialJsEventListeners,
    firstSample?.beforeMetrics?.jsEventListeners,
  )
  const finalJsEventListeners = firstFinite(
    peaks?.finalJsEventListeners,
    lastSample?.afterMetrics?.jsEventListeners,
  )
  const peakJsEventListeners = firstFinite(
    peaks?.peakJsEventListeners,
    maxFinite(okSamples.flatMap(s => [s.beforeMetrics?.jsEventListeners, s.afterMetrics?.jsEventListeners])),
  )

  let peakBreakdownFromSamples = null
  let peakBreakdownNodes = -1
  for (const sample of okSamples) {
    const bd = sanitizeDomBreakdown(sample.afterMetrics?.domBreakdown)
    if (bd && bd.totalNodes > peakBreakdownNodes) {
      peakBreakdownNodes = bd.totalNodes
      peakBreakdownFromSamples = bd
    }
  }

  const byRouteAndMode = {}
  for (const routeType of activeRouteTypes) {
    byRouteAndMode[routeType] = {}
    for (const mode of ['cold', 'warm']) {
      const group = okSamples.filter(s => s.routeType === routeType && s.mode === mode)
      const breakdowns = group
        .map(s => sanitizeDomBreakdown(s.afterMetrics?.domBreakdown))
        .filter(Boolean)

      const regions = {}
      for (const regionName of DOM_REGION_NAMES) {
        regions[regionName] = summarizeMetric(breakdowns.map(b => b.regions[regionName]))
      }

      let heaviestBreakdown = null
      for (const bd of breakdowns) {
        if (!heaviestBreakdown || bd.totalNodes > heaviestBreakdown.totalNodes) {
          heaviestBreakdown = bd
        }
      }

      const cdpNodesDeltas = group
        .map(s => (
          typeof s.afterMetrics?.cdpNodes === 'number' && typeof s.beforeMetrics?.cdpNodes === 'number'
            ? s.afterMetrics.cdpNodes - s.beforeMetrics.cdpNodes
            : null
        ))
      const listenerDeltas = group
        .map(s => (
          typeof s.afterMetrics?.jsEventListeners === 'number' && typeof s.beforeMetrics?.jsEventListeners === 'number'
            ? s.afterMetrics.jsEventListeners - s.beforeMetrics.jsEventListeners
            : null
        ))

      byRouteAndMode[routeType][mode] = {
        sampleCount: group.length,
        breakdownSampleCount: breakdowns.length,
        regions,
        svgNodes: summarizeMetric(breakdowns.map(b => b.svgNodes)),
        jsHeapDeltaMb: summarizeMetric(group.map(s => s.heapDeltaMb)),
        domNodesDelta: summarizeMetric(group.map(s => s.domNodesDelta)),
        cdpNodesDelta: summarizeMetric(cdpNodesDeltas),
        jsEventListeners: summarizeMetric(group.map(s => s.afterMetrics?.jsEventListeners)),
        jsEventListenersDelta: summarizeMetric(listenerDeltas),
        topContainers: heaviestBreakdown?.topContainers ?? [],
      }
    }
  }

  return {
    progression: {
      jsHeapUsedMb: buildProgression(initialJsHeapUsedMb, peakJsHeapUsedMb, finalJsHeapUsedMb),
      domNodes: buildProgression(initialDomNodes, peakDomNodes, finalDomNodes),
      cdpNodes: buildProgression(initialCdpNodes, peakCdpNodes, finalCdpNodes),
      jsEventListeners: buildProgression(initialJsEventListeners, peakJsEventListeners, finalJsEventListeners),
    },
    domBreakdown: {
      initial: sanitizeDomBreakdown(peaks?.initialDomBreakdown) ?? sanitizeDomBreakdown(firstSample?.beforeMetrics?.domBreakdown),
      peak: sanitizeDomBreakdown(peaks?.peakDomBreakdown) ?? peakBreakdownFromSamples,
      final: sanitizeDomBreakdown(peaks?.finalDomBreakdown) ?? sanitizeDomBreakdown(lastSample?.afterMetrics?.domBreakdown),
      byRouteAndMode,
    },
  }
}
