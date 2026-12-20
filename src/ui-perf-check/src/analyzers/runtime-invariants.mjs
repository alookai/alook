function round2(n) {
  return Math.round(n * 100) / 100
}

export function analyzeListScaling({
  surface,
  smallItems,
  smallDomNodes,
  smallMountedRows = null,
  largeItems,
  largeDomNodes,
  largeMountedRows = null,
}) {
  const deltaItems = largeItems - smallItems
  const deltaDom = largeDomNodes - smallDomNodes
  const nodesPerExtraItem = deltaItems > 0 ? round2(deltaDom / deltaItems) : 0
  const deltaMountedRows =
    smallMountedRows !== null && largeMountedRows !== null
      ? largeMountedRows - smallMountedRows
      : null
  const rowsPerExtraItem =
    deltaMountedRows !== null && deltaItems > 0 ? round2(deltaMountedRows / deltaItems) : null
  const hazards = []

  const rowRatioUnbounded = rowsPerExtraItem !== null && rowsPerExtraItem > 0.5
  const domRatioUnbounded = rowsPerExtraItem === null && nodesPerExtraItem > 3.0

  if (deltaItems >= 20 && (rowRatioUnbounded || domRatioUnbounded || nodesPerExtraItem > 10.0)) {
    hazards.push({
      ruleId: 'runtime-unbounded-list-scaling',
      category: 'dom-complexity',
      severity: 'error',
      surface,
      smallItems,
      smallDomNodes,
      smallMountedRows,
      largeItems,
      largeDomNodes,
      largeMountedRows,
      nodesPerExtraItem,
      rowsPerExtraItem,
      reason: `Surface "${surface}" scales linearly O(N): +${deltaDom} DOM nodes (${nodesPerExtraItem} nodes/item)${deltaMountedRows !== null ? ` and +${deltaMountedRows} mounted rows (${rowsPerExtraItem} rows/item)` : ''} for +${deltaItems} extra items.`,
    })
  }

  return {
    surface,
    smallItems,
    smallDomNodes,
    smallMountedRows,
    largeItems,
    largeDomNodes,
    largeMountedRows,
    deltaItems,
    deltaDom,
    nodesPerExtraItem,
    rowsPerExtraItem,
    complexity: hazards.length > 0 ? 'O(N) unbounded' : 'O(1) bounded',
    hazards,
  }
}

function toOptionalPositiveLimit(value) {
  if (value === null || value === undefined) return null
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : null
}

export function analyzeNavigationLeak({
  cycleName,
  samples,
  budget = null,
  maxSteadyNodes = null,
  maxSteadyListeners = null,
}) {
  const hazards = []
  const resolvedMaxNodes = toOptionalPositiveLimit(maxSteadyNodes ?? budget?.maxSteadyNodes)
  const resolvedMaxListeners = toOptionalPositiveLimit(maxSteadyListeners ?? budget?.maxSteadyListeners)
  if (!Array.isArray(samples) || samples.length < 4) {
    return {
      cycleName,
      samples: samples ?? [],
      nodeDelta: 0,
      listenerDelta: 0,
      steadyNodes: 0,
      steadyListeners: 0,
      hazards,
    }
  }

  const first = samples[0]
  const last = samples[samples.length - 1]
  const nodeDelta = last.nodes - first.nodes
  const listenerDelta = last.listeners - first.listeners
  const steadyNodes = last.nodes
  const steadyListeners = last.listeners

  let nodesStrictlyIncreasing = true
  let listenersStrictlyIncreasing = true
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].nodes <= samples[i - 1].nodes) nodesStrictlyIncreasing = false
    if (samples[i].listeners <= samples[i - 1].listeners) listenersStrictlyIncreasing = false
  }

  if (nodesStrictlyIncreasing && nodeDelta >= 40) {
    hazards.push({
      ruleId: 'runtime-navigation-dom-leak',
      category: 'memory-leak',
      severity: 'error',
      cycleName,
      cycles: samples.length,
      startNodes: first.nodes,
      endNodes: last.nodes,
      nodeDelta,
      reason: `Repeated "${cycleName}" cycles (${samples.length}x) leaked DOM nodes monotonically on every cycle (${first.nodes} -> ${last.nodes}, +${nodeDelta} nodes).`,
    })
  }

  if (listenersStrictlyIncreasing && listenerDelta >= 15) {
    hazards.push({
      ruleId: 'runtime-navigation-listener-leak',
      category: 'memory-leak',
      severity: 'error',
      cycleName,
      cycles: samples.length,
      startListeners: first.listeners,
      endListeners: last.listeners,
      listenerDelta,
      reason: `Repeated "${cycleName}" cycles (${samples.length}x) leaked JS event listeners monotonically on every cycle (${first.listeners} -> ${last.listeners}, +${listenerDelta} listeners).`,
    })
  }

  if (resolvedMaxNodes !== null && steadyNodes > resolvedMaxNodes) {
    hazards.push({
      ruleId: 'runtime-navigation-dom-ceiling',
      category: 'dom-complexity',
      severity: 'error',
      cycleName,
      steadyNodes,
      maxSteadyNodes: resolvedMaxNodes,
      reason: `Steady-state "${cycleName}" DOM footprint (${steadyNodes} Blink Nodes) exceeds ceiling (budget: ≤ ${resolvedMaxNodes}).`,
    })
  }

  if (resolvedMaxListeners !== null && steadyListeners > resolvedMaxListeners) {
    hazards.push({
      ruleId: 'runtime-navigation-listener-ceiling',
      category: 'dom-complexity',
      severity: 'error',
      cycleName,
      steadyListeners,
      maxSteadyListeners: resolvedMaxListeners,
      reason: `Steady-state "${cycleName}" JS event listener footprint (${steadyListeners} listeners) exceeds ceiling (budget: ≤ ${resolvedMaxListeners}).`,
    })
  }

  const effectiveBudget =
    resolvedMaxNodes !== null || resolvedMaxListeners !== null
      ? { maxSteadyNodes: resolvedMaxNodes, maxSteadyListeners: resolvedMaxListeners }
      : null

  return {
    cycleName,
    samples,
    nodeDelta,
    listenerDelta,
    steadyNodes,
    steadyListeners,
    ...(effectiveBudget ? { budget: effectiveBudget } : {}),
    hazards,
  }
}

export function analyzeResizeGeometry({
  sidebarBounceMaxPx = 0,
  shellTopDriftPx = 0,
  userBarDesyncMaxPx = 0,
  companionLabel = 'companion panel',
}) {
  const hazards = []
  if (sidebarBounceMaxPx > 1) {
    hazards.push({
      ruleId: 'runtime-resize-sidebar-bounce',
      category: 'layout-stability',
      severity: 'error',
      sidebarBounceMaxPx: round2(sidebarBounceMaxPx),
      reason: `Window width resize caused ${round2(sidebarBounceMaxPx)}px sidebar width bounce (invariant: ≤ 1px).`,
    })
  }
  if (shellTopDriftPx > 1) {
    hazards.push({
      ruleId: 'runtime-resize-shell-drift',
      category: 'layout-stability',
      severity: 'error',
      shellTopDriftPx: round2(shellTopDriftPx),
      reason: `Window width resize caused ${round2(shellTopDriftPx)}px shell top drift (invariant: ≤ 1px).`,
    })
  }
  if (userBarDesyncMaxPx > 1) {
    hazards.push({
      ruleId: 'runtime-resize-userbar-desync',
      category: 'layout-stability',
      severity: 'error',
      userBarDesyncMaxPx: round2(userBarDesyncMaxPx),
      reason: `Window width resize caused ${round2(userBarDesyncMaxPx)}px ${companionLabel}/sidebar right-edge drift (invariant: ≤ 1px).`,
    })
  }
  return {
    sidebarBounceMaxPx: round2(sidebarBounceMaxPx),
    shellTopDriftPx: round2(shellTopDriftPx),
    userBarDesyncMaxPx: round2(userBarDesyncMaxPx),
    hazards,
  }
}

export function analyzeSidebarDragGeometry({
  edgeDragDeltaPx = 0,
  returnDragDeltaPx = 0,
  expectedMinDeltaPx = 20,
  userBarDesyncMaxPx = 0,
  postSwitchUserBarDesyncPx = 0,
  companionLabel = 'companion panel',
  postSwitchLabel = 'switch',
}) {
  const hazards = []
  const absEdge = Math.abs(edgeDragDeltaPx)
  const absReturn = Math.abs(returnDragDeltaPx)
  if (absEdge < expectedMinDeltaPx || absReturn < expectedMinDeltaPx) {
    hazards.push({
      ruleId: 'runtime-sidebar-drag-stuck',
      category: 'interaction-responsiveness',
      severity: 'error',
      edgeDragDeltaPx: round2(edgeDragDeltaPx),
      returnDragDeltaPx: round2(returnDragDeltaPx),
      expectedMinDeltaPx,
      reason: `Off-center sidebar handle drag failed to resize sidebar (forward Δ=${round2(edgeDragDeltaPx)}px, return Δ=${round2(returnDragDeltaPx)}px; expected ≥ ${expectedMinDeltaPx}px) — handle hit-zone locked.`,
    })
  }
  const worstDesync = Math.max(userBarDesyncMaxPx, postSwitchUserBarDesyncPx)
  if (worstDesync > 1) {
    hazards.push({
      ruleId: 'runtime-sidebar-drag-userbar-desync',
      category: 'layout-stability',
      severity: 'error',
      userBarDesyncMaxPx: round2(userBarDesyncMaxPx),
      postSwitchUserBarDesyncPx: round2(postSwitchUserBarDesyncPx),
      reason: `Sidebar drag / post-drag ${postSwitchLabel} caused ${round2(worstDesync)}px ${companionLabel}/sidebar right-edge drift (mid-drag=${round2(userBarDesyncMaxPx)}px, post-switch=${round2(postSwitchUserBarDesyncPx)}px; invariant: ≤ 1px).`,
    })
  }
  return {
    edgeDragDeltaPx: round2(edgeDragDeltaPx),
    returnDragDeltaPx: round2(returnDragDeltaPx),
    userBarDesyncMaxPx: round2(userBarDesyncMaxPx),
    postSwitchUserBarDesyncPx: round2(postSwitchUserBarDesyncPx),
    hazards,
  }
}

export function analyzeLiveCssom({ route = '/', rootHasRules = [], leakedContainerRules = [] }) {
  const hazards = []
  for (const selector of rootHasRules) {
    hazards.push({
      ruleId: 'runtime-cssom-root-has',
      category: 'cssom-invalidation',
      severity: 'error',
      route,
      selector,
      reason: `Live compiled CSSOM on "${route}" contains root-anchored :has() selector: ${selector}`,
    })
  }
  for (const rule of leakedContainerRules) {
    hazards.push({
      ruleId: 'runtime-cssom-leaked-container-query',
      category: 'cssom-bloat',
      severity: 'error',
      route,
      containerName: rule.name,
      condition: rule.condition,
      reason: `Live compiled CSSOM on "${route}" loads unrelated @container rule (${rule.condition}) whose container "${rule.name}" does not exist on this route.`,
    })
  }
  return { route, rootHasCount: rootHasRules.length, leakedContainerCount: leakedContainerRules.length, hazards }
}

export function analyzeBootBundle({
  route = '/',
  chunks = [],
  budget = {},
  ruleId = 'runtime-initial-js-budget',
  ruleIds = null,
}) {
  const effectiveRuleId = ruleIds?.bundleBudget ?? ruleId
  const effectiveBudget = {
    maxJsChunkCount: Number.POSITIVE_INFINITY,
    maxJsDecodedBytes: Number.POSITIVE_INFINITY,
    maxSingleJsChunkDecodedBytes: Number.POSITIVE_INFINITY,
    ...budget,
  }

  const unique = new Map()
  for (const c of chunks) {
    if (!c || !c.name) continue
    if (!unique.has(c.name)) {
      unique.set(c.name, {
        name: c.name,
        decodedBytes: Math.max(0, Number(c.decodedBytes ?? 0)),
        transferBytes: Math.max(0, Number(c.transferBytes ?? 0)),
      })
    }
  }
  const items = [...unique.values()]
  const totalDecodedBytes = items.reduce((sum, item) => sum + item.decodedBytes, 0)
  const totalTransferBytes = items.reduce((sum, item) => sum + item.transferBytes, 0)
  const topChunks = [...items].sort((a, b) => b.decodedBytes - a.decodedBytes).slice(0, 10)
  const largestChunk = topChunks[0] ?? null

  const hazards = []
  if (items.length > effectiveBudget.maxJsChunkCount) {
    hazards.push({
      ruleId: effectiveRuleId,
      category: 'bundle-budget',
      severity: 'error',
      route,
      reason: `Authenticated "${route}" boot loaded ${items.length} JS chunks (budget: ≤ ${effectiveBudget.maxJsChunkCount}).`,
    })
  }
  if (totalDecodedBytes > effectiveBudget.maxJsDecodedBytes) {
    hazards.push({
      ruleId: effectiveRuleId,
      category: 'bundle-budget',
      severity: 'error',
      route,
      reason: `Authenticated "${route}" boot decoded JS size ${(totalDecodedBytes / 1024).toFixed(1)} KiB exceeds ${(effectiveBudget.maxJsDecodedBytes / 1024).toFixed(1)} KiB budget.`,
    })
  }
  if (largestChunk && largestChunk.decodedBytes > effectiveBudget.maxSingleJsChunkDecodedBytes) {
    hazards.push({
      ruleId: effectiveRuleId,
      category: 'bundle-budget',
      severity: 'error',
      route,
      reason: `Largest authenticated "${route}" boot JS chunk "${largestChunk.name}" is ${(largestChunk.decodedBytes / 1024).toFixed(1)} KiB decoded (budget: ≤ ${(effectiveBudget.maxSingleJsChunkDecodedBytes / 1024).toFixed(1)} KiB).`,
    })
  }

  return {
    route,
    chunkCount: items.length,
    totalDecodedBytes,
    totalTransferBytes,
    largestChunk,
    topChunks,
    budget: effectiveBudget,
    hazards,
  }
}

export function analyzeBootApis({
  route = '/',
  requests = [],
  budget = {},
  apiLabel = 'API',
  ruleIds = {},
}) {
  const effectiveBudget = {
    maxApiRequests: Number.POSITIVE_INFINITY,
    maxDuplicateRequestCount: Number.POSITIVE_INFINITY,
    maxErrorStatusCount: Number.POSITIVE_INFINITY,
    forbiddenBootApiPatterns: [],
    serialWaterfallPairs: [],
    ...budget,
  }
  const effectiveRuleIds = {
    budget: ruleIds.budget ?? 'runtime-boot-api-budget',
    duplicate: ruleIds.duplicate ?? 'runtime-boot-api-duplicate',
    forbidden: ruleIds.forbidden ?? 'runtime-boot-api-forbidden',
    errorStatus: ruleIds.errorStatus ?? 'runtime-boot-api-error-status',
    serialWaterfall: ruleIds.serialWaterfall ?? 'runtime-boot-api-serial-waterfall',
  }

  const normalized = []
  const byKey = new Map()
  for (const r of requests) {
    if (!r || !r.pathname) continue
    const method = String(r.method ?? 'GET').toUpperCase()
    const pathname = String(r.pathname)
    const search = String(r.search ?? '')
    const key = `${method} ${pathname}${search}`
    const status = typeof r.status === 'number' && Number.isFinite(r.status) ? r.status : null
    const failed = Boolean(r.failed)
    const startTime = typeof r.startTime === 'number' && Number.isFinite(r.startTime) ? r.startTime : null
    const responseEnd = typeof r.responseEnd === 'number' && Number.isFinite(r.responseEnd) ? r.responseEnd : null
    normalized.push({ method, pathname, search, key, status, failed, startTime, responseEnd })
    byKey.set(key, (byKey.get(key) ?? 0) + 1)
  }

  const duplicates = [...byKey.entries()]
    .filter(([, count]) => count > effectiveBudget.maxDuplicateRequestCount)
    .map(([key, count]) => ({ key, count }))

  const forbidden = []
  const patterns = effectiveBudget.forbiddenBootApiPatterns ?? []
  for (const req of normalized) {
    for (const rule of patterns) {
      if (rule.pattern.test(req.pathname)) {
        forbidden.push({ key: req.key, label: rule.label })
      }
    }
  }

  const errorResponses = normalized
    .filter(req => req.failed || (req.status !== null && req.status >= 400))
    .map(req => ({ key: req.key, status: req.status, failed: req.failed }))

  const serialWaterfalls = []
  const waterfallPairs = effectiveBudget.serialWaterfallPairs ?? []
  for (const pair of waterfallPairs) {
    const reqMethod = pair.method ? String(pair.method).toUpperCase() : null
    const toleranceMs = typeof pair.toleranceMs === 'number' && Number.isFinite(pair.toleranceMs)
      ? pair.toleranceMs
      : 1
    const predecessor = normalized.find(
      req => (!reqMethod || req.method === reqMethod) && pair.predecessorPattern.test(req.pathname) && req.responseEnd !== null,
    )
    const successor = normalized.find(
      req => (!reqMethod || req.method === reqMethod) && pair.successorPattern.test(req.pathname) && req.startTime !== null,
    )
    if (predecessor && successor && predecessor.responseEnd <= successor.startTime + toleranceMs) {
      serialWaterfalls.push({
        label: pair.label,
        predecessor: predecessor.key,
        successor: successor.key,
        gapMs: round2(successor.startTime - predecessor.responseEnd),
      })
    }
  }

  const hazards = []
  if (normalized.length > effectiveBudget.maxApiRequests) {
    hazards.push({
      ruleId: effectiveRuleIds.budget,
      category: 'network-fanout',
      severity: 'error',
      route,
      reason: `Authenticated "${route}" cold boot fired ${normalized.length} ${apiLabel} requests (budget: ≤ ${effectiveBudget.maxApiRequests}).`,
    })
  }
  for (const dup of duplicates) {
    hazards.push({
      ruleId: effectiveRuleIds.duplicate,
      category: 'network-fanout',
      severity: 'error',
      route,
      reason: `Authenticated "${route}" cold boot fired "${dup.key}" ${dup.count} times (budget: ≤ ${effectiveBudget.maxDuplicateRequestCount}).`,
    })
  }
  for (const hit of forbidden) {
    hazards.push({
      ruleId: effectiveRuleIds.forbidden,
      category: 'network-fanout',
      severity: 'error',
      route,
      reason: `Authenticated "${route}" cold boot fired forbidden request "${hit.key}" (${hit.label}).`,
    })
  }
  if (errorResponses.length > effectiveBudget.maxErrorStatusCount) {
    const detail = errorResponses.map(e => `${e.key} (${e.failed ? 'network-error' : e.status})`).join(', ')
    hazards.push({
      ruleId: effectiveRuleIds.errorStatus,
      category: 'network-reliability',
      severity: 'error',
      route,
      errorResponses,
      reason: `Authenticated "${route}" cold boot observed ${errorResponses.length} 4xx/5xx or failed ${apiLabel} response(s) (budget: ≤ ${effectiveBudget.maxErrorStatusCount}): ${detail}.`,
    })
  }
  for (const wf of serialWaterfalls) {
    hazards.push({
      ruleId: effectiveRuleIds.serialWaterfall,
      category: 'network-waterfall',
      severity: 'error',
      route,
      ...wf,
      reason: `Authenticated "${route}" cold boot serialized "${wf.predecessor}" before "${wf.successor}" (${wf.label}; gap=${wf.gapMs}ms).`,
    })
  }

  return {
    route,
    totalRequests: normalized.length,
    uniqueRequests: byKey.size,
    requestCounts: [...byKey.entries()].map(([key, count]) => ({ key, count })),
    duplicates,
    forbidden,
    errorResponses,
    serialWaterfalls,
    budget: {
      maxApiRequests: effectiveBudget.maxApiRequests,
      maxDuplicateRequestCount: effectiveBudget.maxDuplicateRequestCount,
      maxErrorStatusCount: effectiveBudget.maxErrorStatusCount,
      forbiddenCount: patterns.length,
      serialWaterfallPairCount: waterfallPairs.length,
    },
    hazards,
  }
}
