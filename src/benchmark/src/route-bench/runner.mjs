import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { prepareRunDirectory } from '../run-directory.mjs'
import { DEFAULT_LOADTEST_BASE_URL, assertAllowedLoadtestTarget } from '../loadtest/auth.mjs'
import {
  buildRouteBenchAccounts,
  collectSecretRedactionValues,
  resolveRouteBenchAuthConfig,
  verifyRouteBenchSession,
  writeRedactedArtifacts,
} from './auth.mjs'
import { validateRouteBenchRunOptions } from './cli-args.mjs'
import { buildScaleTopology } from './topology.mjs'
import { runRouteBenchBrowser, verifyFixturePresent } from './browser-probe.mjs'
import { routeBenchMarkdown, summarizeRouteBench } from './report.mjs'

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')

function sanitizeFailureMessage(error) {
  const raw = error instanceof Error ? error.message : String(error ?? 'Unknown route-bench error')
  const cleaned = raw
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!cleaned) return 'Unknown route-bench error'
  return cleaned.length > 1200 ? `${cleaned.slice(0, 1197)}...` : cleaned
}

export async function runRouteBench(rawOptions = {}, { executeBrowserProbe, verifySession, verifyFixture } = {}) {
  const options = validateRouteBenchRunOptions(rawOptions)
  const baseUrlInput = options.baseUrl ?? process.env.LOADTEST_BASE_URL ?? DEFAULT_LOADTEST_BASE_URL
  const { baseUrl } = assertAllowedLoadtestTarget(baseUrlInput)
  const authCfg = resolveRouteBenchAuthConfig(options, process.env, { baseUrl })
  const topology = buildScaleTopology(options.scale)
  const accounts = buildRouteBenchAccounts({
    baseUrl,
    count: topology.users.length,
    sessionSeed: authCfg.sessionSeed,
    betterAuthSecret: authCfg.betterAuthSecret,
  })
  const viewerAccount = accounts[0]
  const secretValues = collectSecretRedactionValues({
    sessionSeed: authCfg.sessionSeed,
    betterAuthSecret: authCfg.betterAuthSecret,
    accounts,
  })

  const runId = randomUUID()
  const outDir = resolve(options.outDir ?? `artifacts/route-bench-${options.scale}-${runId.slice(0, 8)}`)
  await prepareRunDirectory(outDir)

  const expectedSamples = options.routes.length * (options.coldSamples + options.warmSamples + (options.warmReloadSamples ?? 0))
  const startedMs = performance.now()
  const startedAt = new Date().toISOString()

  const collectedSamples = []
  const liveState = {
    browserVersion: null,
    pageErrors: 0,
    peaks: null,
    cpuProfiles: {},
    phase: 'verify-session',
    routeType: null,
    mode: null,
    sampleIndex: null,
    targetId: null,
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
    preflight = await (verifyFixture ?? verifyFixturePresent)({
      baseUrl,
      viewerAccount,
      topology,
      timeoutMs: options.timeoutMs,
    })

    liveState.phase = 'browser-probe'
    outcome = await (executeBrowserProbe ?? runRouteBenchBrowser)({
      baseUrl,
      viewerAccount,
      topology,
      routes: options.routes,
      coldSamples: options.coldSamples,
      warmSamples: options.warmSamples,
      warmReloadSamples: options.warmReloadSamples,
      timeoutMs: options.timeoutMs,
      headless: options.headless,
      mobile: options.mobile,
      networkProfile: options.networkProfile,
      cpuProfile: options.cpuProfile,
      executablePath: options.executablePath ?? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      onSample: (sample) => {
        if (sample) collectedSamples.push(sample)
      },
      onState: (patch) => {
        if (patch && typeof patch === 'object') {
          Object.assign(liveState, patch)
        }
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
        : Array.isArray(runError?.partialSamples)
          ? runError.partialSamples
          : []

    const peaks = outcome?.peaks ?? liveState.peaks ?? null
    const cpuProfiles = outcome?.cpuProfiles ?? liveState.cpuProfiles ?? {}
    const pageErrors = outcome?.pageErrors ?? liveState.pageErrors ?? 0
    const browserVersion = outcome?.browserVersion ?? liveState.browserVersion ?? null
    const sanitizedError = runError ? sanitizeFailureMessage(runError) : null
    const failedAt = runError
      ? {
          phase: liveState.phase,
          routeType: liveState.routeType,
          mode: liveState.mode,
          sampleIndex: liveState.sampleIndex,
          targetId: liveState.targetId,
        }
      : null

    const metadata = {
      schemaVersion: 1,
      kind: 'high-cardinality-route-bench',
      status: runError || pageErrors > 0 || samples.some(item => !item.ok) ? 'failed' : 'passed',
      error: sanitizedError,
      failedAt,
      completedSamples: samples.length,
      expectedSamples,
      runId,
      startedAt,
      finishedAt,
      elapsedMs,
      pageErrors,
      config: {
        baseUrl,
        scale: options.scale,
        routes: options.routes,
        coldSamples: options.coldSamples,
        warmSamples: options.warmSamples,
        warmReloadSamples: options.warmReloadSamples,
        expectedSamples,
        timeoutMs: options.timeoutMs,
        mobile: options.mobile,
        networkProfile: options.networkProfile,
        enforceBudget: options.enforceBudget,
        budgetOverrides: options.budgetOverrides,
        cpuProfile: options.cpuProfile,
        viewerUserId: viewerAccount.userId,
      },
      dataset: {
        ...topology.summaryCounts,
        hotMessagesPerTarget: topology.preset.hotMessagesPerTarget,
        observedServerCount: preflight?.serverCount ?? topology.summaryCounts.servers,
      },
      runner: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        browser: browserVersion,
      },
    }

    report = summarizeRouteBench({
      metadata,
      samples,
      peaks,
      cpuProfiles,
      cpuProfileEnabled: options.cpuProfile,
      status: runError ? 'failed' : undefined,
      error: sanitizedError,
      failedAt,
      completedSamples: samples.length,
      expectedSamples,
    })

    summaryMd = routeBenchMarkdown(report)
    await writeRedactedArtifacts(
      outDir,
      secretValues,
      [
        ['metadata.json', `${JSON.stringify(metadata, null, 2)}\n`],
        ['samples.jsonl', samples.map(item => JSON.stringify(item)).join('\n') + (samples.length ? '\n' : '')],
        ['report.json', `${JSON.stringify(report, null, 2)}\n`],
        ['summary.md', summaryMd],
      ],
      writeFile,
    )
  }

  if (runError) {
    throw runError
  }

  return { report, summaryMd, outDir }
}
