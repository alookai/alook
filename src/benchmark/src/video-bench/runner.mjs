import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from '../community-contract.mjs'
import { api } from '../client.mjs'
import { assertAllowedLoadtestTarget, extractAuthCookie } from '../loadtest/auth.mjs'
import { collectSecretRedactionValues, writeRedactedArtifacts } from '../route-bench/auth.mjs'
import { prepareRunDirectory } from '../run-directory.mjs'
import { fmtNum, round2, summarizeMetric } from '../telemetry/stats.mjs'
import { generateVideoFixtures, prepareModernUploadPayload } from './fixtures.mjs'
import { startLocalVideoBenchStack } from './local-stack.mjs'
import { runFeed5Trial, runSingleVideoTrial, VIDEO_NETWORK_PROFILES } from './probe.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

function nextFlagValue(argv, idx, flag) {
  const value = argv[idx]
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`)
  }
  return value
}

export function parseVideoBenchArgs(argv) {
  const opts = {
    trials: 3, profiles: ['asia-wifi', 'mobile-4g'], outDir: null, baseUrl: null,
    keepTemp: false, timeoutMs: 90_000, browserChannel: 'chrome', uploadMode: 'legacy',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--trials') opts.trials = Number(nextFlagValue(argv, ++i, arg))
    else if (arg === '--profiles') opts.profiles = nextFlagValue(argv, ++i, arg).split(',').map(s => s.trim()).filter(Boolean)
    else if (arg === '--out-dir') opts.outDir = nextFlagValue(argv, ++i, arg)
    else if (arg === '--base-url') opts.baseUrl = nextFlagValue(argv, ++i, arg)
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(nextFlagValue(argv, ++i, arg))
    else if (arg === '--browser-channel') opts.browserChannel = nextFlagValue(argv, ++i, arg)
    else if (arg === '--upload-mode') opts.uploadMode = nextFlagValue(argv, ++i, arg)
    else if (arg === '--keep-temp') opts.keepTemp = true
    else throw new Error(`Unknown video-bench flag: ${arg}`)
  }
  if (!Number.isInteger(opts.trials) || opts.trials < 1 || opts.trials > 20) {
    throw new Error('--trials must be an integer between 1 and 20')
  }
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1_000 || opts.timeoutMs > 600_000) {
    throw new Error('--timeout-ms must be an integer between 1000 and 600000')
  }
  if (opts.uploadMode !== 'legacy' && opts.uploadMode !== 'modern') throw new Error('--upload-mode must be "legacy" or "modern"')
  if (opts.profiles.length === 0) throw new Error('--profiles must include at least one profile')
  for (const p of opts.profiles) {
    if (!Object.hasOwn(VIDEO_NETWORK_PROFILES, p)) {
      throw new Error(`Unknown profile "${p}". Valid: ${Object.keys(VIDEO_NETWORK_PROFILES).join(', ')}`)
    }
  }
  if (opts.baseUrl !== null) opts.baseUrl = assertAllowedLoadtestTarget(opts.baseUrl).baseUrl
  return opts
}

export const computeWarmCachePct = warmNet => (
  warmNet.requestCount === 0 && warmNet.transferBytes === 0 ? 100 : warmNet.diskCacheHitPct
)

async function signUpBenchUser(baseUrl) {
  const email = `videobench-${Date.now()}-${randomBytes(4).toString('hex')}@alook.local`
  const password = `Vb!${randomBytes(18).toString('base64url')}`
  const res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: new URL(baseUrl).origin },
    body: JSON.stringify({ name: 'VideoBench', email, password }),
  })
  if (!res.ok) throw new Error(`Bench sign-up failed (${res.status}): ${await res.text()}`)
  const cookie = extractAuthCookie(res)
  if (!cookie.includes('better-auth')) throw new Error('Sign-up did not return better-auth session cookie')
  const tokenRes = await api(baseUrl, { cookie }, '/api/ws/token')
  if (!tokenRes.ok || !tokenRes.data?.userId) throw new Error(`ws/token failed (${tokenRes.status})`)
  return { email, password, userId: tokenRes.data.userId, cookie }
}

async function checkedApi(baseUrl, account, path, opts = {}) {
  const res = await api(baseUrl, account, path, {
    ...opts, communityContractVersion: COMMUNITY_CONTRACT_VERSION, timeoutMs: 30_000,
  })
  if (!res.ok || res.parseError) {
    throw new Error(`API ${opts.method ?? 'GET'} ${path} failed (${res.status}): ${JSON.stringify(res.data)}`)
  }
  return res.data
}

async function uploadFixtureAttachment(baseUrl, account, channelId, fixture, uploadMode, fixtureDir) {
  const form = new FormData()
  let uploadMeta = { relocated: false, hasThumbnail: false, posterBytes: 0 }
  if (uploadMode === 'modern') {
    const modern = prepareModernUploadPayload(fixture, fixtureDir)
    form.append('file', new Blob([modern.bytes], { type: modern.contentType }), fixture.filename)
    form.append('thumbnail', new Blob([modern.posterBytes], { type: modern.posterContentType }), 'thumbnail.jpg')
    form.append('width', String(modern.width))
    form.append('height', String(modern.height))
    uploadMeta = {
      relocated: modern.relocated, hasThumbnail: true,
      posterBytes: modern.posterBytes.byteLength, preparedFaststart: modern.preparedLayout.faststart,
    }
  } else {
    form.append('file', new Blob([readFileSync(fixture.filePath)], { type: fixture.contentType }), fixture.filename)
  }
  const res = await fetch(`${baseUrl}/api/community/channels/${channelId}/attachments`, {
    method: 'POST',
    headers: {
      Cookie: account.cookie, Origin: new URL(baseUrl).origin,
      [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
    },
    body: form, signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) throw new Error(`Upload ${fixture.filename} failed (${res.status}): ${await res.text()}`)
  return { ...(await res.json()), uploadMeta }
}

async function seedVideoBenchData(baseUrl, account, fixtures, uploadMode, fixtureDir) {
  const { server } = await checkedApi(baseUrl, account, '/api/community/servers', {
    method: 'POST', body: { name: 'video-bench' },
  })
  const makeChannel = async name => (
    await checkedApi(baseUrl, account, '/api/community/channels', {
      method: 'POST', body: { serverId: server.id, name, type: 'text' },
    })
  ).channel.id
  const postFixture = async (channelId, fx, prefix) => {
    const uploaded = await uploadFixtureAttachment(baseUrl, account, channelId, fx, uploadMode, fixtureDir)
    await checkedApi(baseUrl, account, `/api/community/channels/${channelId}/messages`, {
      method: 'POST', body: { content: `${prefix}: ${fx.filename}`, attachments: [uploaded.id] },
    })
    return { fixture: fx, channelId, attachmentId: uploaded.id, uploadMeta: uploaded.uploadMeta }
  }

  const otherChannelId = await makeChannel('other-channel')
  await checkedApi(baseUrl, account, `/api/community/channels/${otherChannelId}/messages`, {
    method: 'POST', body: { content: 'Plain text control channel for warm channel-switch unmount test.' },
  })
  const singleChannels = []
  for (const fx of fixtures.single) singleChannels.push(await postFixture(await makeChannel(`vb-${fx.id}`), fx, 'Video fixture'))
  const feedChannelId = await makeChannel('vb-feed-5')
  const feedUploads = []
  for (const fx of fixtures.feed5) feedUploads.push(await postFixture(feedChannelId, fx, 'Feed video'))
  return { serverId: server.id, otherChannelId, singleChannels, feedChannelId, feedUploads }
}

export function summarizeSingleTrials(trials) {
  const s = fn => summarizeMetric(trials.map(fn))
  const etagRatio = fn => `${trials.filter(t => fn(t).has206Etag === true).length}/${trials.length}`
  const warmVideoPct = t => (
    t.warmNet.videoRequestCount === 0 && t.warmNet.videoTransferMb === 0 ? 100 : t.warmNet.videoDiskCacheHitPct
  )
  return {
    n: trials.length,
    coldCoverPaintMs: s(t => t.coldCoverPaintMs), coldPlayTtffMs: s(t => t.coldPlayTtffMs),
    seek50Ms: s(t => t.seek50Ms), warmCoverPaintMs: s(t => t.warmCoverPaintMs), warmPlayTtffMs: s(t => t.warmPlayTtffMs),
    warmDiskCacheHitPct: s(t => computeWarmCachePct(t.warmNet)), warmVideoDiskCacheHitPct: s(warmVideoPct),
    coldPlay206Count: s(t => t.coldPlayNet.range206Count), coldPlayD1Queries: s(t => t.coldPlayNet.d1Queries),
    coldPlayTransferMb: s(t => t.coldPlayNet.transferMb), warmPlayD1Queries: s(t => t.warmNet.d1Queries),
    warmPlayTransferMb: s(t => t.warmNet.transferMb),
    cold206HasEtagRatio: etagRatio(t => t.coldPlayNet), warm206HasEtagRatio: etagRatio(t => t.warmNet),
    coldCoverModes: [...new Set(trials.map(t => t.coldCoverMode))],
    warmCoverModes: [...new Set(trials.map(t => t.warmCoverMode))],
  }
}

export function summarizeFeedTrials(trials) {
  const s = fn => summarizeMetric(trials.map(fn))
  return {
    n: trials.length,
    coverP50Ms: s(t => t.coverP50Ms), coverMaxMs: s(t => t.coverMaxMs),
    wastedTransferMb: s(t => t.prePlayNet.transferMb), videoTransferMb: s(t => t.prePlayNet.videoTransferMb),
    thumbTransferKb: s(t => t.prePlayNet.thumbTransferKb), range206Count: s(t => t.prePlayNet.range206Count),
    d1Queries: s(t => t.prePlayNet.d1Queries), d1Ms: s(t => t.prePlayNet.d1Ms),
    has206EtagRatio: `${trials.filter(t => t.prePlayNet.has206Etag === true).length}/${trials.length}`,
  }
}

export function formatVideoBenchMarkdown(report) {
  const pair = (m, d = 0) => (m && m.n > 0 ? `${fmtNum(m.p50, d)} / ${fmtNum(m.max, d)}` : 'n/a')
  const pageErrorCount = report.totals?.pageErrors ?? report.pageErrors?.length ?? 0
  const lines = [
    `# Video UX Benchmark Report (${report.runId})`, '',
    `- **Base URL**: ${report.baseUrl}`,
    `- **Upload Mode**: ${report.uploadMode}`,
    `- **Cache Context**: ${report.methodology?.cacheContext ?? 'ephemeral-browser-context (in-memory HTTP cache)'}`,
    `- **Trials**: N=${report.trials} cold + warm channel-switch per fixture & profile`,
    `- **Page Errors**: ${pageErrorCount}`,
    '- **Fixtures**:',
    ...report.fixtures.single.map(f => `  - \`${f.filename}\`: ${round2(f.sizeBytes / (1024 * 1024))} MiB, faststart=${f.faststart}`),
    `  - \`feed-5-videos\`: 5x ~${round2(report.fixtures.feed5[0].sizeBytes / (1024 * 1024))} MiB non-faststart MP4`,
    '', '## Single-Video Oracles (P50 / Max)', '',
    '| Profile | Fixture | Cover Paint (ms) | Cold Play TTFF (ms) | 50% Seek (ms) | Warm Cover (ms) '
      + '| Warm Play TTFF (ms) | Warm Cache % | Warm Net (MiB / D1) | 206 ETag | Cold 206 Reqs / D1 Qs |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const [profile, res] of Object.entries(report.results)) {
    for (const [fixtureId, sum] of Object.entries(res.single)) {
      lines.push(
        `| ${profile} | ${fixtureId} | ${pair(sum.coldCoverPaintMs)} | ${pair(sum.coldPlayTtffMs)} `
        + `| ${pair(sum.seek50Ms)} | ${pair(sum.warmCoverPaintMs)} | ${pair(sum.warmPlayTtffMs)} `
        + `| ${fmtNum(sum.warmDiskCacheHitPct.p50, 1)}% `
        + `| ${fmtNum(sum.warmPlayTransferMb.p50, 2)} / ${fmtNum(sum.warmPlayD1Queries.p50, 0)} `
        + `| ${sum.cold206HasEtagRatio} `
        + `| ${fmtNum(sum.coldPlay206Count.p50, 0)} / ${fmtNum(sum.coldPlayD1Queries.p50, 0)} |`,
      )
    }
  }
  lines.push(
    '', '## Feed 5-Videos Pre-Play Stampede (P50 / Max)', '',
    '| Profile | Cover P50 (ms) | Cover Max (ms) | Pre-Play Total (MiB) | Video Bytes (MiB) | Thumb (KiB) '
      + '| 206 Range Reqs | D1 Queries | 206 ETag |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  )
  for (const [profile, res] of Object.entries(report.results)) {
    const f = res.feed5
    lines.push(
      `| ${profile} | ${pair(f.coverP50Ms)} | ${pair(f.coverMaxMs)} `
      + `| ${pair(f.wastedTransferMb, 2)} | ${pair(f.videoTransferMb, 2)} | ${pair(f.thumbTransferKb, 1)} `
      + `| ${pair(f.range206Count)} | ${pair(f.d1Queries)} | ${f.has206EtagRatio} |`,
    )
  }
  return `${lines.join('\n')}\n`
}

export async function runVideoBench(options) {
  if (options.baseUrl) assertAllowedLoadtestTarget(options.baseUrl)
  const runId = `video-bench-${new Date().toISOString().replaceAll(/[:.]/g, '-')}`
  const fixtureDir = mkdtempSync(resolve(tmpdir(), 'alook-video-bench-fixtures-'))
  let stack = null
  let stopStack = null
  let browser = null
  let cleaningUp = false

  const teardown = async () => {
    await browser?.close().catch(() => {})
    await (stack?.stop ?? stopStack)?.().catch(() => {})
    if (!options.keepTemp) rmSync(fixtureDir, { recursive: true, force: true })
  }
  const handleSignal = signal => {
    if (cleaningUp) return
    cleaningUp = true
    teardown().finally(() => process.exit(signal === 'SIGTERM' ? 143 : 130))
  }
  const onSigInt = () => handleSignal('SIGINT')
  const onSigTerm = () => handleSignal('SIGTERM')
  process.once('SIGINT', onSigInt)
  process.once('SIGTERM', onSigTerm)

  try {
    const fixtures = generateVideoFixtures(fixtureDir)
    const targetBaseUrl = options.baseUrl ?? (
      stack = await startLocalVideoBenchStack(REPO_ROOT, {
        keepTemp: options.keepTemp, onCleanupHandle: fn => { stopStack = fn },
      }),
      stack.baseUrl
    )
    const account = await signUpBenchUser(targetBaseUrl)
    const seeded = await seedVideoBenchData(targetBaseUrl, account, fixtures, options.uploadMode, fixtureDir)
    browser = await chromium.launch({
      headless: true,
      ...(options.browserChannel && options.browserChannel !== 'chromium' ? { channel: options.browserChannel } : {}),
    })

    const results = {}
    const rawTrials = {}
    const pageErrors = []
    const recordErrors = (profile, target, trial, errs) => {
      for (const message of errs) pageErrors.push({ profile, target, trial, message })
    }
    const commonTrialOpts = {
      baseUrl: targetBaseUrl, cookie: account.cookie, serverId: seeded.serverId,
      otherChannelId: seeded.otherChannelId, timeoutMs: options.timeoutMs,
    }

    for (const profileName of options.profiles) {
      results[profileName] = { single: {}, feed5: null }
      rawTrials[profileName] = { single: {}, feed5: [] }
      for (const entry of seeded.singleChannels) {
        const trials = []
        for (let i = 0; i < options.trials; i += 1) {
          const trial = await runSingleVideoTrial(browser, {
            ...commonTrialOpts, channelId: entry.channelId, filename: entry.fixture.filename, profileName,
          })
          trials.push(trial)
          recordErrors(profileName, entry.fixture.id, i + 1, trial.pageErrors)
          console.error(
            `[video-bench] [${profileName}] ${entry.fixture.id} #${i + 1}: `
            + `cover=${trial.coldCoverPaintMs}ms play=${trial.coldPlayTtffMs}ms seek50=${trial.seek50Ms}ms `
            + `warmCover=${trial.warmCoverPaintMs}ms warmPlay=${trial.warmPlayTtffMs}ms `
            + `warmCache=${computeWarmCachePct(trial.warmNet)}% etag206=${trial.coldPlayNet.has206Etag}`,
          )
        }
        rawTrials[profileName].single[entry.fixture.id] = trials
        results[profileName].single[entry.fixture.id] = summarizeSingleTrials(trials)
      }

      const feedTrials = []
      const feedNames = seeded.feedUploads.map(u => u.fixture.filename)
      for (let i = 0; i < options.trials; i += 1) {
        const trial = await runFeed5Trial(browser, {
          ...commonTrialOpts, channelId: seeded.feedChannelId, filenames: feedNames, profileName,
        })
        feedTrials.push(trial)
        recordErrors(profileName, 'feed-5-videos', i + 1, trial.pageErrors)
        console.error(
          `[video-bench] [${profileName}] feed-5 #${i + 1}: coverP50=${trial.coverP50Ms}ms `
          + `coverMax=${trial.coverMaxMs}ms wasted=${trial.prePlayNet.transferMb}MiB d1=${trial.prePlayNet.d1Queries}`,
        )
      }
      rawTrials[profileName].feed5 = feedTrials
      results[profileName].feed5 = summarizeFeedTrials(feedTrials)
    }

    const report = {
      runId, createdAt: new Date().toISOString(), baseUrl: targetBaseUrl,
      uploadMode: options.uploadMode, trials: options.trials, profiles: options.profiles,
      methodology: {
        cacheContext: 'ephemeral-browser-context (in-memory HTTP cache isolated per pass)',
        passBNote: 'Clicks play immediately on channel mount without waitCoverPainted; legacy preload="metadata" may probe on mount.',
      },
      totals: { pageErrors: pageErrors.length },
      pageErrors,
      fixtures: {
        single: fixtures.single.map(f => ({ id: f.id, filename: f.filename, contentType: f.contentType, ...f.layout })),
        feed5: fixtures.feed5.map(f => ({ id: f.id, filename: f.filename, contentType: f.contentType, ...f.layout })),
      },
      results, rawTrials,
    }
    const markdown = formatVideoBenchMarkdown(report)
    const outDir = options.outDir ? resolve(options.outDir) : resolve(tmpdir(), runId)
    await prepareRunDirectory(outDir)
    const secretValues = [
      ...collectSecretRedactionValues({ betterAuthSecret: stack?.authSecret, accounts: [{ cookie: account.cookie }] }),
      account.password,
    ]
    await writeRedactedArtifacts(
      outDir, secretValues,
      [['report.json', `${JSON.stringify(report, null, 2)}\n`], ['summary.md', markdown]],
      (filePath, content) => writeFile(filePath, content, 'utf8'),
    )
    return { report, markdown, outDir }
  } finally {
    process.removeListener('SIGINT', onSigInt)
    process.removeListener('SIGTERM', onSigTerm)
    if (!cleaningUp) await teardown()
  }
}
