import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { prepareRunDirectory } from '../run-directory.mjs'
import { DEFAULT_LOADTEST_BASE_URL, assertAllowedLoadtestTarget } from '../loadtest/auth.mjs'
import {
  assertNoSecretLeak,
  collectSecretRedactionValues,
  resolveRouteBenchAuthConfig,
  verifyRouteBenchSession,
} from '../route-bench/auth.mjs'
import { sanitizeAttributionText } from '../route-bench/attribution-sanitize.mjs'
import { validateScrollBenchRunOptions } from './cli-args.mjs'
import {
  SCROLL_BENCH_ACCOUNT_COUNT,
  SCROLL_BENCH_CHANNEL_ID,
  SCROLL_BENCH_SERVER_ID,
  buildScrollBenchAccounts,
} from './constants.mjs'
import { runScrollBenchBrowser, verifyScrollBenchFixture } from './browser-probe.mjs'
import { scrollBenchMarkdown, summarizeScrollBench } from './report.mjs'

export async function runScrollBench(
  rawOptions = {},
  { executeBrowserProbe, verifySession, verifyFixture } = {},
) {
  const options = validateScrollBenchRunOptions(rawOptions)
  const baseUrlInput = options.baseUrl ?? process.env.LOADTEST_BASE_URL ?? DEFAULT_LOADTEST_BASE_URL
  const { baseUrl } = assertAllowedLoadtestTarget(baseUrlInput)
  const authCfg = resolveRouteBenchAuthConfig(options, process.env, { baseUrl })
  const accounts = buildScrollBenchAccounts({
    baseUrl,
    count: SCROLL_BENCH_ACCOUNT_COUNT,
    sessionSeed: authCfg.sessionSeed,
    betterAuthSecret: authCfg.betterAuthSecret,
  })
  const viewerAccount = accounts[0]
  const peerAccounts = accounts.slice(1)
  const secretValues = collectSecretRedactionValues({
    sessionSeed: authCfg.sessionSeed,
    betterAuthSecret: authCfg.betterAuthSecret,
    accounts,
  })

  const runId = randomUUID()
  const outDir = resolve(options.outDir ?? `artifacts/scroll-bench-${runId.slice(0, 8)}`)
  await prepareRunDirectory(outDir)

  const startedMs = performance.now()
  const startedAt = new Date().toISOString()

  const collectedSamples = []
  const liveState = {
    browserVersion: null,
    pageErrors: 0,
    phase: 'verify-session',
  }

  let preflight = null
  let outcome = null
  let runError = null
  let report = null
  let summaryMd = ''

  try {
    liveState.phase = 'verify-session'
    await (verifySession ?? verifyRouteBenchSession)(baseUrl, viewerAccount, options.timeoutMs)

    liveState.phase = 'verify-fixture'
    preflight = await (verifyFixture ?? verifyScrollBenchFixture)({
      baseUrl,
      viewerAccount,
      serverId: SCROLL_BENCH_SERVER_ID,
      channelId: SCROLL_BENCH_CHANNEL_ID,
      timeoutMs: options.timeoutMs,
    })

    liveState.phase = 'browser-probe'
    outcome = await (executeBrowserProbe ?? runScrollBenchBrowser)({
      baseUrl,
      viewerAccount,
      peerAccounts,
      serverId: SCROLL_BENCH_SERVER_ID,
      channelId: SCROLL_BENCH_CHANNEL_ID,
      runId,
      pairs: options.pairs,
      wheelSteps: options.wheelSteps,
      arrivalIntervalMs: options.arrivalIntervalMs,
      timeoutMs: options.timeoutMs,
      headless: options.headless,
      profile: options.profile,
      saveRawTrace: options.saveRawTrace,
      executablePath: options.executablePath ?? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      onSample: (sample) => {
        if (sample) collectedSamples.push(sample)
      },
      onState: (patch) => {
        if (patch && typeof patch === 'object') Object.assign(liveState, patch)
      },
    })
    liveState.phase = 'completed'
  } catch (error) {
    runError = error
  } finally {
    const finishedAt = new Date().toISOString()
    const elapsedMs = Math.max(1, Math.round(performance.now() - startedMs))

    const samples = Array.isArray(outcome?.samples)
      ? outcome.samples
      : collectedSamples.length > 0
        ? collectedSamples
        : []
    const pageErrors = outcome?.pageErrors ?? liveState.pageErrors ?? 0
    const browserVersion = outcome?.browserVersion ?? liveState.browserVersion ?? null
    const sanitizedError = runError
      ? sanitizeAttributionText(runError instanceof Error ? runError.message : String(runError), { maxLength: 1200 })
      : null

    const metadata = {
      schemaVersion: 1,
      kind: 'staging-scroll-benchmark',
      status: runError || pageErrors > 0 || samples.some(s => !s.ok) ? 'failed' : 'passed',
      error: sanitizedError,
      failedPhase: runError ? liveState.phase : null,
      runId,
      startedAt,
      finishedAt,
      elapsedMs,
      pageErrors,
      wsDrops: outcome?.wsDrops ?? 0,
      config: {
        baseUrl,
        serverId: SCROLL_BENCH_SERVER_ID,
        channelId: SCROLL_BENCH_CHANNEL_ID,
        pairs: options.pairs,
        wheelSteps: options.wheelSteps,
        arrivalIntervalMs: options.arrivalIntervalMs,
        timeoutMs: options.timeoutMs,
        profile: options.profile,
        saveRawTrace: options.saveRawTrace,
        viewerUserId: viewerAccount.userId,
        peerUserIds: peerAccounts.map(a => a.userId),
      },
      fixture: preflight ?? null,
      environment: {
        frameCalibration: outcome?.frameCalibration ?? null,
        wheelPoint: outcome?.wheelPoint ?? null,
        anchorGeometry: outcome?.anchorGeometry ?? null,
        effectiveWheelSteps: outcome?.effectiveWheelSteps ?? null,
        initialDomBreakdown: outcome?.initialDomBreakdown ?? null,
        finalDomBreakdown: outcome?.finalDomBreakdown ?? null,
      },
      runner: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        browser: browserVersion,
      },
    }

    report = summarizeScrollBench({
      metadata,
      samples,
      profiles: outcome?.profiles ?? { enabled: options.profile },
      status: runError ? 'failed' : undefined,
      error: sanitizedError,
    })

    const profileSummary = {
      schemaVersion: 1,
      runId,
      enabled: options.profile,
      saveRawTrace: options.saveRawTrace,
      tracing: report.profiling.tracing,
      cpu: report.profiling.cpu,
    }

    const metadataJson = `${JSON.stringify(metadata, null, 2)}\n`
    const samplesJsonl = samples.map(item => JSON.stringify(item)).join('\n') + (samples.length ? '\n' : '')
    const reportJson = `${JSON.stringify(report, null, 2)}\n`
    const profileSummaryJson = `${JSON.stringify(profileSummary, null, 2)}\n`
    summaryMd = scrollBenchMarkdown(report)

    assertNoSecretLeak(metadataJson, secretValues, 'metadata.json')
    assertNoSecretLeak(samplesJsonl, secretValues, 'samples.jsonl')
    assertNoSecretLeak(reportJson, secretValues, 'report.json')
    assertNoSecretLeak(profileSummaryJson, secretValues, 'profile-summary.json')
    assertNoSecretLeak(summaryMd, secretValues, 'summary.md')

    await writeFile(`${outDir}/metadata.json`, metadataJson)
    await writeFile(`${outDir}/samples.jsonl`, samplesJsonl)
    await writeFile(`${outDir}/report.json`, reportJson)
    await writeFile(`${outDir}/profile-summary.json`, profileSummaryJson)
    await writeFile(`${outDir}/summary.md`, summaryMd)

    if (options.saveRawTrace && outcome?.profiles?.rawTraces) {
      for (const cond of ['control', 'arrivals']) {
        const events = outcome.profiles.rawTraces[cond]
        if (!Array.isArray(events) || events.length === 0) continue
        const rawJson = JSON.stringify({ traceEvents: events })
        // Scan serialized raw trace JSON strictly BEFORE gzipping.
        assertNoSecretLeak(rawJson, secretValues, `raw-trace-${cond}.json`)
        await writeFile(`${outDir}/raw-trace-${cond}.json.gz`, gzipSync(Buffer.from(rawJson, 'utf8')))
      }
    }
  }

  if (runError) throw runError
  return { report, summaryMd, outDir }
}
