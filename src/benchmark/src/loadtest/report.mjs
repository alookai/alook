import { distribution } from '../telemetry/stats.mjs'
import {
  DEFAULT_BUCKET_SEC,
  DOM_REGION_NAMES,
  computeAttribution,
  sanitizeError,
  summarizeBrowserAttribution,
} from './attribution.mjs'

function formatNum(value, decimals = 1) {
  return Number.isFinite(value) ? value.toFixed(decimals) : 'n/a'
}

function formatSignedDelta(value, decimals = 1) {
  if (!Number.isFinite(value)) return 'n/a'
  const sign = value > 0 ? '+' : ''
  return `${sign}${value.toFixed(decimals)}`
}

function formatTriple(dist) {
  if (!dist) return 'n/a / n/a / n/a'
  return [dist.p50, dist.p95, dist.p99].map(value => formatNum(value)).join(' / ')
}

function formatMinMax(dist) {
  if (!dist) return 'n/a / n/a'
  return `${formatNum(dist.min)} / ${formatNum(dist.max)}`
}

function formatPct(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(2)}%` : 'n/a'
}

function formatPair(a, b) {
  return `${formatNum(a)} / ${formatNum(b)}`
}

function formatOutlierServerTiming(st) {
  if (!st) return 'n/a'
  const parts = []
  if (Number.isFinite(st.authMs)) parts.push(`auth=${formatNum(st.authMs)}`)
  if (Number.isFinite(st.d1Ms)) {
    const q = Number.isInteger(st.d1Queries) ? `(${st.d1Queries}q)` : ''
    parts.push(`d1=${formatNum(st.d1Ms)}${q}`)
  }
  if (Number.isFinite(st.d1MaxMs)) {
    const op = st.d1MaxDesc ? `(${st.d1MaxDesc})` : ''
    parts.push(`d1_max=${formatNum(st.d1MaxMs)}${op}`)
  }
  if (Number.isFinite(st.wsDoMs)) parts.push(`ws_do=${formatNum(st.wsDoMs)}`)
  if (Number.isFinite(st.totalMs)) parts.push(`tot=${formatNum(st.totalMs)}`)
  return parts.length > 0 ? parts.join(', ') : 'n/a'
}

function escapeMdCell(value) {
  if (value === null || value === undefined) return 'n/a'
  return String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export function summarizeLoadtest({ metadata, messages, wsSummary, browserSummary }) {
  const succeeded = messages.filter(m => m.ok && m.messageId)
  const failed = messages.filter(m => !m.ok || !m.messageId)

  const statusCounts = {}
  const errorCounts = {}
  for (const message of messages) {
    if (message.status !== null && message.status !== undefined) {
      const key = String(message.status)
      statusCounts[key] = (statusCounts[key] ?? 0) + 1
    }
    const safeError = sanitizeError(message.error)
    if (safeError) {
      errorCounts[safeError] = (errorCounts[safeError] ?? 0) + 1
    }
  }

  const wsReceiveValues = []
  let wsDelivered = 0
  let wsDropped = 0
  let wsDuplicates = 0
  let wsLate = 0
  const perMessageWsP95 = []
  const perMessageWsP99 = []

  for (const message of succeeded) {
    wsDelivered += message.ws.delivered
    wsDropped += message.ws.dropped
    wsDuplicates += message.ws.duplicates
    wsLate += message.ws.late
    for (const latency of message.ws.latenciesMs) wsReceiveValues.push(latency)
    if (Number.isFinite(message.ws.receiveMs.p95)) perMessageWsP95.push(message.ws.receiveMs.p95)
    if (Number.isFinite(message.ws.receiveMs.p99)) perMessageWsP99.push(message.ws.receiveMs.p99)
  }

  const wsExpectedDeliveries = succeeded.length * wsSummary.connectedSubscribers
  const browserVisibleValues = []
  const browserNextFrameValues = []
  const browserWsReceiveValues = []
  let browserDelivered = 0
  let browserDropped = 0

  for (const message of succeeded) {
    browserDelivered += message.browser.delivered
    browserDropped += message.browser.dropped
    for (const value of message.browser.visibleLatenciesMs) browserVisibleValues.push(value)
    for (const value of message.browser.nextFrameLatenciesMs) browserNextFrameValues.push(value)
    for (const value of message.browser.wsLatenciesMs) browserWsReceiveValues.push(value)
  }

  const browserExpectedDeliveries = succeeded.length * browserSummary.connectedProbes
  const elapsedSec = metadata.elapsedMs > 0 ? metadata.elapsedMs / 1000 : null
  const bucketSec = metadata.config?.bucketSec ?? DEFAULT_BUCKET_SEC
  const ratePerSec = metadata.config?.ratePerSec ?? 1

  const attribution = computeAttribution({
    messages,
    bucketSec,
    ratePerSec,
  })
  const browserAttribution = browserSummary.attribution ?? summarizeBrowserAttribution([])

  return {
    ...metadata,
    http: {
      attempted: messages.length,
      succeeded: succeeded.length,
      failed: failed.length,
      errorRate: messages.length > 0 ? failed.length / messages.length : null,
      achievedRatePerSec: elapsedSec ? Number((messages.length / elapsedSec).toFixed(2)) : null,
      statusCounts,
      errorCounts,
      ackMs: distribution(succeeded.map(m => m.ackMs)),
      failedAckMs: distribution(failed.map(m => m.ackMs)),
    },
    ws: {
      targetSubscribers: wsSummary.targetSubscribers,
      connectedSubscribers: wsSummary.connectedSubscribers,
      connectFailed: wsSummary.connectFailed,
      unexpectedDrops: wsSummary.unexpectedDrops,
      protocolErrors: wsSummary.protocolErrors,
      expectedDeliveries: wsExpectedDeliveries,
      delivered: wsDelivered,
      dropped: wsDropped,
      deliveryRate: wsExpectedDeliveries > 0 ? wsDelivered / wsExpectedDeliveries : null,
      duplicates: wsDuplicates,
      late: wsLate,
      receiveMs: distribution(wsReceiveValues),
      perMessageP95Ms: distribution(perMessageWsP95),
      perMessageP99Ms: distribution(perMessageWsP99),
    },
    browser: {
      targetProbes: browserSummary.targetProbes,
      connectedProbes: browserSummary.connectedProbes,
      connectFailed: browserSummary.connectFailed,
      wsDrops: browserSummary.wsDrops,
      pageErrors: browserSummary.pageErrors,
      consoleErrors: browserSummary.consoleErrors,
      expectedDeliveries: browserExpectedDeliveries,
      delivered: browserDelivered,
      dropped: browserDropped,
      deliveryRate: browserExpectedDeliveries > 0 ? browserDelivered / browserExpectedDeliveries : null,
      visibleMs: distribution(browserVisibleValues),
      nextFrameMs: distribution(browserNextFrameValues),
      wsReceiveMs: distribution(browserWsReceiveValues),
      clocks: browserSummary.clocks,
      attribution: browserAttribution,
    },
    attribution,
  }
}

function renderStageWaterfallSection(report) {
  const stages = report.attribution?.stages
  if (!stages) return []

  const st = stages.serverTiming
  const stCoverageNote = st.presentCount > 0
    ? `Server-Timing present on ${st.presentCount}/${report.http.succeeded} succeeded sends (${formatPct(st.coverage)}).`
    : `Server-Timing absent (0/${report.http.succeeded} succeeded sends); server stage rows report n/a.`

  const rows = [
    `| HTTP Send ACK | ${stages.httpAckMs.n} | ${formatTriple(stages.httpAckMs)} | ${formatMinMax(stages.httpAckMs)} |`,
    `| Server-Timing: auth | ${st.authMs.n} | ${formatTriple(st.authMs)} | ${formatMinMax(st.authMs)} |`,
    `| Server-Timing: d1 | ${st.d1Ms.n} | ${formatTriple(st.d1Ms)} | ${formatMinMax(st.d1Ms)} |`,
    `| Server-Timing: d1 queries (count) | ${st.d1Queries.n} | ${formatTriple(st.d1Queries)} | ${formatMinMax(st.d1Queries)} |`,
    `| Server-Timing: d1_max | ${st.d1MaxMs.n} | ${formatTriple(st.d1MaxMs)} | ${formatMinMax(st.d1MaxMs)} |`,
    `| Server-Timing: ws_do | ${st.wsDoMs.n} | ${formatTriple(st.wsDoMs)} | ${formatMinMax(st.wsDoMs)} |`,
    `| Server-Timing: total | ${st.totalMs.n} | ${formatTriple(st.totalMs)} | ${formatMinMax(st.totalMs)} |`,
    `| Network Overhead (max(0, ack - serverTotal)) | ${st.networkOverheadMs.n} | ${formatTriple(st.networkOverheadMs)} | ${formatMinMax(st.networkOverheadMs)} |`,
    `| Send -> First WS (wsMinMs) | ${stages.sendToFirstWsMs.n} | ${formatTriple(stages.sendToFirstWsMs)} | ${formatMinMax(stages.sendToFirstWsMs)} |`,
    `| ACK -> First WS (signed: wsMinMs - ackMs) | ${stages.ackToFirstWsMs.n} | ${formatTriple(stages.ackToFirstWsMs)} | ${formatMinMax(stages.ackToFirstWsMs)} |`,
    `| WS Fan-Out Spread P50 (wsP50 - wsMin) | ${stages.wsSpreadP50Ms.n} | ${formatTriple(stages.wsSpreadP50Ms)} | ${formatMinMax(stages.wsSpreadP50Ms)} |`,
    `| WS Fan-Out Spread P95 (wsP95 - wsMin) | ${stages.wsSpreadP95Ms.n} | ${formatTriple(stages.wsSpreadP95Ms)} | ${formatMinMax(stages.wsSpreadP95Ms)} |`,
    `| WS Fan-Out Spread Max (wsMax - wsMin) | ${stages.wsSpreadMaxMs.n} | ${formatTriple(stages.wsSpreadMaxMs)} | ${formatMinMax(stages.wsSpreadMaxMs)} |`,
    `| Browser WS -> DOM Commit | ${stages.browserWsToDomMs.n} | ${formatTriple(stages.browserWsToDomMs)} | ${formatMinMax(stages.browserWsToDomMs)} |`,
    `| Browser DOM -> Next Frame | ${stages.browserDomToNextFrameMs.n} | ${formatTriple(stages.browserDomToNextFrameMs)} | ${formatMinMax(stages.browserDomToNextFrameMs)} |`,
  ]

  return [
    '## Stage Waterfall Attribution (ms)',
    '',
    '| Stage | Samples | P50 / P95 / P99 (ms) | Min / Max (ms) |',
    '|---|---:|---|---|',
    ...rows,
    '',
    `- ${stCoverageNote}`,
    ...(st.d1MaxWorstDesc
      ? [`- Slowest D1 operation (\`d1_max\`): \`${escapeMdCell(st.d1MaxWorstDesc)}\` (max ${formatNum(st.d1MaxMs.max)} ms).`]
      : []),
    `- Signed \`ackToFirstWsMs\` negative count: ${stages.ackToFirstWsNegativeCount}/${stages.ackToFirstWsMs.n} (negative values mean WS fan-out arrived before HTTP ACK returned).`,
    '',
  ]
}

function renderTimeBucketsSection(report) {
  const buckets = report.attribution?.timeBuckets
  if (!Array.isArray(buckets) || buckets.length === 0) return []

  const rows = buckets.map(bucket =>
    `| ${bucket.label} | ${bucket.attempted} (${bucket.succeeded}/${bucket.failed}) | ${formatPair(bucket.httpAckP50Ms, bucket.httpAckP95Ms)} | ${formatPair(bucket.wsReceiveP50Ms, bucket.wsReceiveP95Ms)} | ${formatNum(bucket.wsSpreadP95Ms)} | ${formatNum(bucket.browserVisibleP95Ms)} | ${formatNum(bucket.serverTimingD1P95Ms)} | ${formatNum(bucket.serverTimingWsDoP95Ms)} |`,
  )

  return [
    `## Time-Bucketed Trend (${report.attribution.bucketSec}s buckets)`,
    '',
    '| Window | Attempted (OK/Fail) | HTTP ACK P50/P95 (ms) | WS Recv P50/P95 (ms) | WS Spread P95 (ms) | Browser Vis P95 (ms) | D1 P95 (ms) | WS DO P95 (ms) |',
    '|---|---:|---|---|---|---|---|---|',
    ...rows,
    '',
  ]
}

function renderOutliersSection(report) {
  const outliers = report.attribution?.outliers
  if (!Array.isArray(outliers) || outliers.length === 0) return []

  const rows = outliers.map(item => {
    const statusCell = item.error
      ? `${item.status ?? 'err'} (${escapeMdCell(item.error)})`
      : String(item.status ?? 'n/a')
    const reasonsCell = item.reasons?.length ? item.reasons.join(', ') : 'n/a'
    const wsSummary = [item.wsMinMs, item.wsP50Ms, item.wsP95Ms, item.wsMaxMs].map(v => formatNum(v)).join(' / ')
    const browserCell = formatPair(item.browserWsToDomMs, item.browserDomToNextFrameMs)
    const stCell = formatOutlierServerTiming(item.serverTiming)
    return `| #${item.seq} | ${formatNum(item.elapsedSec, 1)}s | ${statusCell} | ${reasonsCell} | ${formatNum(item.ackMs)} | ${wsSummary} | ${formatNum(item.wsSpreadP95Ms)} | ${browserCell} | ${escapeMdCell(stCell)} |`
  })

  return [
    '## Top-10 Outlier / Spike Messages',
    '',
    '| Seq | Elapsed | Status / Error | Signals | ACK (ms) | WS Min/P50/P95/Max (ms) | WS Spread P95 (ms) | Browser WS->DOM / DOM->Frame (ms) | Server-Timing (ms) |',
    '|---|---:|---|---|---:|---|---:|---|---|',
    ...rows,
    '',
  ]
}

function renderBrowserAttributionSection(report) {
  const attr = report.browser?.attribution
  if (!attr) return []

  const lines = ['## Browser LoAF & Resource Attribution', '']

  if (report.browser.connectedProbes === 0) {
    lines.push('- No browser probes connected; LoAF and DOM/CDP resource attribution not collected.', '')
    return lines
  }

  const loaf = attr.loaf
  if (loaf.supportedProbes === 0) {
    lines.push('- **LoAF**: observer unavailable on connected probes (0 supported probes).')
  } else {
    const split = loaf.phaseSplitMs
    lines.push(
      `- **LoAF** (${loaf.supportedProbes}/${report.browser.connectedProbes} probes): count=${loaf.count}, max=${formatNum(loaf.maxDurationMs)} ms, totalBlocking=${formatNum(loaf.totalBlockingDurationMs)} ms`,
    )
    lines.push(
      `- **LoAF Phase Split**: workBeforeRender=${formatNum(split.workBeforeRenderMs)} ms, preLayoutRender=${formatNum(split.preLayoutRenderMs)} ms, styleAndLayout=${formatNum(split.styleAndLayoutMs)} ms (renderFrames=${split.renderPhaseCount}, nonRenderFrames=${split.noRenderPhaseCount})`,
    )
  }

  if (Array.isArray(loaf.topScripts) && loaf.topScripts.length > 0) {
    lines.push(
      '',
      '| Probe | Invoker | Function | Source URL | Duration (ms) | Forced Style/Layout (ms) |',
      '|---:|---|---|---|---:|---:|',
      ...loaf.topScripts.map(script =>
        `| ${script.probe ?? 'n/a'} | ${escapeMdCell(script.invoker)} | ${escapeMdCell(script.sourceFunctionName)} | ${escapeMdCell(script.sourceURL)} | ${formatNum(script.duration, 2)} | ${formatNum(script.forcedStyleAndLayoutDuration, 2)} |`,
      ),
    )
  }

  const res = attr.resources
  lines.push(
    '',
    `- **Resource Snapshots**: ${res.snapshotCount} sample(s) per probe (CDP available on ${res.cdpAvailableProbes}/${report.browser.connectedProbes} probes; multi-probe aggregates report max across probes).`,
    '',
    '| Metric / DOM Region | Initial | Peak | Final | Delta |',
    '|---|---:|---:|---:|---:|',
    `| JS Heap Used (MB) | ${formatNum(res.jsHeapUsedMb.initial, 2)} | ${formatNum(res.jsHeapUsedMb.peak, 2)} | ${formatNum(res.jsHeapUsedMb.final, 2)} | ${formatSignedDelta(res.jsHeapUsedMb.delta, 2)} |`,
    `| DOM Nodes | ${formatNum(res.domNodes.initial, 0)} | ${formatNum(res.domNodes.peak, 0)} | ${formatNum(res.domNodes.final, 0)} | ${formatSignedDelta(res.domNodes.delta, 0)} |`,
    `| CDP Nodes | ${formatNum(res.cdpNodes.initial, 0)} | ${formatNum(res.cdpNodes.peak, 0)} | ${formatNum(res.cdpNodes.final, 0)} | ${formatSignedDelta(res.cdpNodes.delta, 0)} |`,
    `| JS Event Listeners | ${formatNum(res.jsEventListeners.initial, 0)} | ${formatNum(res.jsEventListeners.peak, 0)} | ${formatNum(res.jsEventListeners.final, 0)} | ${formatSignedDelta(res.jsEventListeners.delta, 0)} |`,
    ...DOM_REGION_NAMES.map(name => {
      const m = res.regions[name]
      return `| Region: ${name} | ${formatNum(m?.initial, 0)} | ${formatNum(m?.peak, 0)} | ${formatNum(m?.final, 0)} | ${formatSignedDelta(m?.delta, 0)} |`
    }),
    '',
  )

  return lines
}

export function loadtestMarkdown(report) {
  const statusBreakdown = Object.entries(report.http.statusCounts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, count]) => `${code}: ${count}`)
    .join(', ') || 'none'
  const errorBreakdown = Object.entries(report.http.errorCounts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, count]) => `${kind}: ${count}`)
    .join(', ') || 'none'

  return [
    `# Staging Load Test: \`${report.scenario.id}\``,
    '',
    `- **Target**: \`${report.config.baseUrl}\` (server \`${report.config.serverName}\`, channel \`${report.config.channelName}\`, auth \`${report.config.authMode ?? 'email-password'}\`)`,
    `- **Run ID**: \`${report.runId}\` | **Duration**: ${report.config.durationSec}s @ ${report.config.ratePerSec} msg/s (achieved ${report.http.achievedRatePerSec ?? 'n/a'} msg/s)`,
    `- **Scale**: ${report.config.users} users (${report.ws.connectedSubscribers}/${report.ws.targetSubscribers} WS subscribers + ${report.browser.connectedProbes}/${report.browser.targetProbes} browser probes)`,
    '',
    '## Latency Summary (ms)',
    '',
    '| Metric | Samples | P50 / P95 / P99 (ms) | Min / Max (ms) |',
    '|---|---:|---|---|',
    `| HTTP Send ACK (success) | ${report.http.ackMs.n} | ${formatTriple(report.http.ackMs)} | ${report.http.ackMs.min?.toFixed(1) ?? 'n/a'} / ${report.http.ackMs.max?.toFixed(1) ?? 'n/a'} |`,
    `| WS Fan-Out Delivery (${report.ws.connectedSubscribers} subs) | ${report.ws.receiveMs.n} | ${formatTriple(report.ws.receiveMs)} | ${report.ws.receiveMs.min?.toFixed(1) ?? 'n/a'} / ${report.ws.receiveMs.max?.toFixed(1) ?? 'n/a'} |`,
    `| Browser DOM Visible (${report.browser.connectedProbes} probes) | ${report.browser.visibleMs.n} | ${formatTriple(report.browser.visibleMs)} | ${report.browser.visibleMs.min?.toFixed(1) ?? 'n/a'} / ${report.browser.visibleMs.max?.toFixed(1) ?? 'n/a'} |`,
    `| Browser Next Frame (${report.browser.connectedProbes} probes) | ${report.browser.nextFrameMs.n} | ${formatTriple(report.browser.nextFrameMs)} | ${report.browser.nextFrameMs.min?.toFixed(1) ?? 'n/a'} / ${report.browser.nextFrameMs.max?.toFixed(1) ?? 'n/a'} |`,
    `| Browser WS Receive (${report.browser.connectedProbes} probes) | ${report.browser.wsReceiveMs.n} | ${formatTriple(report.browser.wsReceiveMs)} | ${report.browser.wsReceiveMs.min?.toFixed(1) ?? 'n/a'} / ${report.browser.wsReceiveMs.max?.toFixed(1) ?? 'n/a'} |`,
    '',
    ...renderStageWaterfallSection(report),
    ...renderTimeBucketsSection(report),
    ...renderOutliersSection(report),
    ...renderBrowserAttributionSection(report),
    '## Reliability, Drops & Errors',
    '',
    '| Surface | Expected / Attempted | Delivered / Succeeded | Dropped / Failed | Delivery / Error Rate | Extra Signals |',
    '|---|---:|---:|---:|---:|---|',
    `| HTTP Send | ${report.http.attempted} | ${report.http.succeeded} | ${report.http.failed} | ${formatPct(report.http.errorRate)} err | statuses: ${statusBreakdown}; errors: ${errorBreakdown} |`,
    `| WS Subscribers | ${report.ws.expectedDeliveries} | ${report.ws.delivered} | ${report.ws.dropped} | ${formatPct(report.ws.deliveryRate)} | connectFail=${report.ws.connectFailed}, drops=${report.ws.unexpectedDrops}, dups=${report.ws.duplicates}, protoErr=${report.ws.protocolErrors} |`,
    `| Browser Probes | ${report.browser.expectedDeliveries} | ${report.browser.delivered} | ${report.browser.dropped} | ${formatPct(report.browser.deliveryRate)} | connectFail=${report.browser.connectFailed}, wsDrops=${report.browser.wsDrops}, pageErr=${report.browser.pageErrors}, consoleErr=${report.browser.consoleErrors} |`,
    '',
    '## Setup Timings',
    '',
    `- Fresh logins: ${report.setup.loginSucceeded}/${report.config.users} (${report.setup.loginFailed} failed) in ${report.setup.loginMs.toFixed(0)} ms`,
    `- WS connects: ${report.setup.wsConnected}/${report.ws.targetSubscribers} (${report.setup.wsFailed} failed) in ${report.setup.wsConnectMs.toFixed(0)} ms`,
    `- Browser probes: ${report.setup.browserConnected}/${report.browser.targetProbes} (${report.setup.browserFailed} failed) in ${report.setup.browserConnectMs.toFixed(0)} ms`,
    '',
    'Percentiles use nearest-rank over observed samples; failed HTTP sends are excluded from success ACK percentiles and recorded separately in `summary.json`.',
    '',
  ].join('\n')
}
