import { distribution } from '../report.mjs'

function formatTriple(dist) {
  return [dist.p50, dist.p95, dist.p99].map(value => (Number.isFinite(value) ? value.toFixed(1) : 'n/a')).join(' / ')
}

function formatPct(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(2)}%` : 'n/a'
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
    if (message.error) {
      errorCounts[message.error] = (errorCounts[message.error] ?? 0) + 1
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
    },
  }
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
