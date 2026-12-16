import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { prepareRunDirectory } from '../run-directory.mjs'
import {
  DEFAULT_LOADTEST_BASE_URL,
  DEFAULT_LOADTEST_CHANNEL_NAME,
  DEFAULT_LOADTEST_EMAIL_DOMAIN,
  DEFAULT_LOADTEST_EMAIL_PREFIX,
  DEFAULT_LOADTEST_SERVER_NAME,
  assertAllowedLoadtestTarget,
  assertLoadtestPassword,
} from './auth.mjs'
import { resolveAuthMode, resolveStaticSessionConfig } from './static-session.mjs'
import { resolveLoadScenario } from './scenarios/index.mjs'
import { summarizeLoadtest, loadtestMarkdown } from './report.mjs'
import { compactServerTimingSummary } from './attribution.mjs'

export async function runLoadtest(rawOptions = {}, suppliedScenario) {
  const scenario = suppliedScenario ?? resolveLoadScenario(rawOptions.scenario ?? 'channel-broadcast-300')
  const baseUrlInput = rawOptions.baseUrl ?? process.env.LOADTEST_BASE_URL ?? DEFAULT_LOADTEST_BASE_URL
  const { baseUrl, wsUrl } = assertAllowedLoadtestTarget(baseUrlInput, rawOptions.wsUrl)
  const authMode = resolveAuthMode(rawOptions)
  const password = authMode === 'email-password'
    ? assertLoadtestPassword(rawOptions.password ?? process.env.LOADTEST_PASSWORD)
    : undefined
  const staticConfig = authMode === 'static-session' ? resolveStaticSessionConfig(rawOptions) : undefined

  const config = {
    ...scenario.defaults,
    ...Object.fromEntries(Object.entries(rawOptions).filter(([, value]) => value !== undefined)),
    scenario: scenario.id,
    authMode,
    baseUrl,
    wsUrl,
    serverName: rawOptions.serverName ?? process.env.LOADTEST_SERVER_NAME ?? DEFAULT_LOADTEST_SERVER_NAME,
    channelName: rawOptions.channelName ?? process.env.LOADTEST_CHANNEL_NAME ?? DEFAULT_LOADTEST_CHANNEL_NAME,
    emailPrefix: rawOptions.emailPrefix ?? process.env.LOADTEST_EMAIL_PREFIX ?? DEFAULT_LOADTEST_EMAIL_PREFIX,
    emailDomain: rawOptions.emailDomain ?? process.env.LOADTEST_EMAIL_DOMAIN ?? DEFAULT_LOADTEST_EMAIL_DOMAIN,
    seedIfMissing: Boolean(rawOptions.seedIfMissing),
  }
  delete config.password
  delete config.sessionSeed
  delete config.stagingBetterAuthSecret

  scenario.validate(config)

  const runId = randomUUID()
  const outDir = resolve(rawOptions.outDir ?? `artifacts/loadtest-${scenario.id}-${runId.slice(0, 8)}`)
  await prepareRunDirectory(outDir)

  const startedAt = new Date().toISOString()
  const outcome = await scenario.run({ config, password, staticConfig, runId, outDir })
  const finishedAt = new Date().toISOString()

  const metadata = {
    kind: 'staging-loadtest',
    schemaVersion: 1,
    runId,
    startedAt,
    finishedAt,
    elapsedMs: outcome.elapsedMs,
    scenario: {
      id: scenario.id,
      version: scenario.version,
      description: scenario.description,
    },
    config: {
      authMode: config.authMode,
      baseUrl: config.baseUrl,
      wsUrl: config.wsUrl,
      serverId: outcome.serverId,
      serverName: config.serverName,
      channelId: outcome.channelId,
      channelName: config.channelName,
      users: config.users,
      durationSec: config.durationSec,
      ratePerSec: config.ratePerSec,
      browserProbes: config.browserProbes,
      payloadBytes: config.payloadBytes,
      drainMs: config.drainMs,
      timeoutMs: config.timeoutMs,
      seedIfMissing: config.seedIfMissing,
      bucketSec: config.bucketSec,
      snapshotIntervalSec: config.snapshotIntervalSec,
    },
    runner: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      browser: outcome.browserVersion,
    },
    setup: outcome.setup,
  }

  const report = summarizeLoadtest({
    metadata,
    messages: outcome.messages,
    wsSummary: outcome.wsSummary,
    browserSummary: outcome.browserSummary,
  })

  const messageLines = outcome.messages.map(({ ws, browser, serverTiming, ...rest }) => JSON.stringify({
    ...rest,
    serverTiming: compactServerTimingSummary(serverTiming),
    ws: { delivered: ws.delivered, dropped: ws.dropped, duplicates: ws.duplicates, late: ws.late, receiveMs: ws.receiveMs },
    browser: {
      delivered: browser.delivered,
      dropped: browser.dropped,
      visibleMs: browser.visibleMs,
      nextFrameMs: browser.nextFrameMs,
      wsReceiveMs: browser.wsReceiveMs,
      wsToDomMs: browser.wsToDomMs,
      domToNextFrameMs: browser.domToNextFrameMs,
    },
  })).join('\n')

  await writeFile(`${outDir}/metadata.json`, JSON.stringify(metadata, null, 2) + '\n')
  await writeFile(`${outDir}/messages.jsonl`, messageLines ? `${messageLines}\n` : '')
  await writeFile(`${outDir}/summary.json`, JSON.stringify(report, null, 2) + '\n')
  await writeFile(`${outDir}/summary.md`, loadtestMarkdown(report))

  return { report, outDir }
}
