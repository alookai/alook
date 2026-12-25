import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from '../community-contract.mjs'
import { api } from '../client.mjs'
import { fmtNum, round2, summarizeMetric } from '../telemetry/stats.mjs'
import { generateVideoFixtures, prepareModernUploadPayload } from './fixtures.mjs'
import { startLocalVideoBenchStack } from './local-stack.mjs'
import { runFeed5Trial, runSingleVideoTrial, VIDEO_NETWORK_PROFILES } from './probe.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')

export function parseVideoBenchArgs(argv) {
  let trials = 3
  let profiles = ['asia-wifi', 'mobile-4g']
  let outDir = null
  let baseUrl = null
  let keepTemp = false
  let timeoutMs = 90_000
  let browserChannel = 'chrome'
  let uploadMode = 'legacy'
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--trials') trials = Number(argv[++i])
    else if (arg === '--profiles') profiles = argv[++i].split(',').map(s => s.trim()).filter(Boolean)
    else if (arg === '--out-dir') outDir = argv[++i]
    else if (arg === '--base-url') baseUrl = argv[++i]
    else if (arg === '--timeout-ms') timeoutMs = Number(argv[++i])
    else if (arg === '--browser-channel') browserChannel = argv[++i]
    else if (arg === '--upload-mode') uploadMode = argv[++i]
    else if (arg === '--keep-temp') keepTemp = true
    else throw new Error(`Unknown video-bench flag: ${arg}`)
  }
  if (!Number.isInteger(trials) || trials < 1 || trials > 20) {
    throw new Error('--trials must be an integer between 1 and 20')
  }
  if (uploadMode !== 'legacy' && uploadMode !== 'modern') {
    throw new Error('--upload-mode must be "legacy" or "modern"')
  }
  for (const p of profiles) {
    if (!Object.hasOwn(VIDEO_NETWORK_PROFILES, p)) {
      throw new Error(`Unknown profile "${p}". Valid: ${Object.keys(VIDEO_NETWORK_PROFILES).join(', ')}`)
    }
  }
  return { trials, profiles, outDir, baseUrl, keepTemp, timeoutMs, browserChannel, uploadMode }
}

async function signUpBenchUser(baseUrl) {
  const email = `videobench-${Date.now()}@alook.local`
  const password = 'VideoBenchPassword!123'
  const res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: new URL(baseUrl).origin },
    body: JSON.stringify({ name: 'VideoBench', email, password }),
  })
  if (!res.ok) throw new Error(`Bench sign-up failed (${res.status}): ${await res.text()}`)
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean)
  const cookie = setCookies.map(raw => raw.split(';', 1)[0]).filter(Boolean).join('; ')
  if (!cookie.includes('better-auth')) throw new Error('Sign-up did not return better-auth session cookie')
  const tokenRes = await api(baseUrl, { cookie }, '/api/ws/token')
  if (!tokenRes.ok || !tokenRes.data?.userId) throw new Error(`ws/token failed (${tokenRes.status})`)
  return { email, userId: tokenRes.data.userId, cookie }
}

async function checkedApi(baseUrl, account, path, opts = {}) {
  const res = await api(baseUrl, account, path, {
    ...opts,
    communityContractVersion: COMMUNITY_CONTRACT_VERSION,
    timeoutMs: 30_000,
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
      relocated: modern.relocated,
      hasThumbnail: true,
      posterBytes: modern.posterBytes.byteLength,
      preparedFaststart: modern.preparedLayout.faststart,
    }
  } else {
    const bytes = readFileSync(fixture.filePath)
    form.append('file', new Blob([bytes], { type: fixture.contentType }), fixture.filename)
  }
  const res = await fetch(`${baseUrl}/api/community/channels/${channelId}/attachments`, {
    method: 'POST',
    headers: {
      Cookie: account.cookie,
      Origin: new URL(baseUrl).origin,
      [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
    },
    body: form,
    signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) {
    throw new Error(`Upload ${fixture.filename} failed (${res.status}): ${await res.text()}`)
  }
  return { ...(await res.json()), uploadMeta }
}

async function seedVideoBenchData(baseUrl, account, fixtures, uploadMode, fixtureDir) {
  const srv = await checkedApi(baseUrl, account, '/api/community/servers', {
    method: 'POST',
    body: { name: 'video-bench' },
  })
  const serverId = srv.server.id

  const makeChannel = async name => {
    const res = await checkedApi(baseUrl, account, '/api/community/channels', {
      method: 'POST',
      body: { serverId, name, type: 'text' },
    })
    return res.channel.id
  }

  const otherChannelId = await makeChannel('other-channel')
  await checkedApi(baseUrl, account, `/api/community/channels/${otherChannelId}/messages`, {
    method: 'POST',
    body: { content: 'Plain text control channel for warm channel-switch unmount test.' },
  })

  const singleChannels = []
  for (const fx of fixtures.single) {
    const channelId = await makeChannel(`vb-${fx.id}`)
    const uploaded = await uploadFixtureAttachment(baseUrl, account, channelId, fx, uploadMode, fixtureDir)
    await checkedApi(baseUrl, account, `/api/community/channels/${channelId}/messages`, {
      method: 'POST',
      body: { content: `Video fixture: ${fx.filename}`, attachments: [uploaded.id] },
    })
    singleChannels.push({ fixture: fx, channelId, attachmentId: uploaded.id, uploadMeta: uploaded.uploadMeta })
  }

  const feedChannelId = await makeChannel('vb-feed-5')
  const feedUploads = []
  for (const fx of fixtures.feed5) {
    const uploaded = await uploadFixtureAttachment(baseUrl, account, feedChannelId, fx, uploadMode, fixtureDir)
    await checkedApi(baseUrl, account, `/api/community/channels/${feedChannelId}/messages`, {
      method: 'POST',
      body: { content: `Feed video: ${fx.filename}`, attachments: [uploaded.id] },
    })
    feedUploads.push({ fixture: fx, attachmentId: uploaded.id, uploadMeta: uploaded.uploadMeta })
  }

  return { serverId, otherChannelId, singleChannels, feedChannelId, feedUploads }
}

function summarizeSingleTrials(trials) {
  const s = fn => summarizeMetric(trials.map(fn))
  const warm206EtagCount = trials.filter(t => t.warmNet.has206Etag === true).length
  const cold206EtagCount = trials.filter(t => t.coldPlayNet.has206Etag === true).length
  const warmCachePct = t => (
    t.warmNet.requestCount === 0 && t.warmNet.transferBytes === 0
      ? 100
      : t.warmNet.diskCacheHitPct
  )
  const warmVideoCachePct = t => (
    t.warmNet.videoRequestCount === 0 && t.warmNet.videoTransferMb === 0
      ? 100
      : t.warmNet.videoDiskCacheHitPct
  )
  return {
    n: trials.length,
    coldCoverPaintMs: s(t => t.coldCoverPaintMs),
    coldPlayTtffMs: s(t => t.coldPlayTtffMs),
    seek50Ms: s(t => t.seek50Ms),
    warmCoverPaintMs: s(t => t.warmCoverPaintMs),
    warmPlayTtffMs: s(t => t.warmPlayTtffMs),
    warmDiskCacheHitPct: s(warmCachePct),
    warmVideoDiskCacheHitPct: s(warmVideoCachePct),
    coldPlay206Count: s(t => t.coldPlayNet.range206Count),
    coldPlayD1Queries: s(t => t.coldPlayNet.d1Queries),
    coldPlayTransferMb: s(t => t.coldPlayNet.transferMb),
    warmPlayD1Queries: s(t => t.warmNet.d1Queries),
    warmPlayTransferMb: s(t => t.warmNet.transferMb),
    cold206HasEtagRatio: `${cold206EtagCount}/${trials.length}`,
    warm206HasEtagRatio: `${warm206EtagCount}/${trials.length}`,
    coldCoverModes: [...new Set(trials.map(t => t.coldCoverMode))],
    warmCoverModes: [...new Set(trials.map(t => t.warmCoverMode))],
  }
}

function summarizeFeedTrials(trials) {
  const s = fn => summarizeMetric(trials.map(fn))
  const etagCount = trials.filter(t => t.prePlayNet.has206Etag === true).length
  return {
    n: trials.length,
    coverP50Ms: s(t => t.coverP50Ms),
    coverMaxMs: s(t => t.coverMaxMs),
    wastedTransferMb: s(t => t.prePlayNet.transferMb),
    videoTransferMb: s(t => t.prePlayNet.videoTransferMb),
    thumbTransferKb: s(t => t.prePlayNet.thumbTransferKb),
    range206Count: s(t => t.prePlayNet.range206Count),
    d1Queries: s(t => t.prePlayNet.d1Queries),
    d1Ms: s(t => t.prePlayNet.d1Ms),
    has206EtagRatio: `${etagCount}/${trials.length}`,
  }
}

export function formatVideoBenchMarkdown(report) {
  const pair = (m, decimals = 0) => (
    m && m.n > 0 ? `${fmtNum(m.p50, decimals)} / ${fmtNum(m.max, decimals)}` : 'n/a'
  )
  const lines = [
    `# Video UX Benchmark Report (${report.runId})`,
    '',
    `- **Base URL**: ${report.baseUrl}`,
    `- **Upload Mode**: ${report.uploadMode}`,
    `- **Trials**: N=${report.trials} cold + warm channel-switch per fixture & profile`,
    `- **Fixtures**:`,
    ...report.fixtures.single.map(f => (
      `  - \`${f.filename}\`: ${round2(f.sizeBytes / (1024 * 1024))} MiB, faststart=${f.faststart}`
    )),
    `  - \`feed-5-videos\`: 5x ~${round2(report.fixtures.feed5[0].sizeBytes / (1024 * 1024))} MiB non-faststart MP4`,
    '',
    '## Single-Video Oracles (P50 / Max)',
    '',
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
    '',
    '## Feed 5-Videos Pre-Play Stampede (P50 / Max)',
    '',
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
  const runId = `video-bench-${new Date().toISOString().replaceAll(/[:.]/g, '-')}`
  const fixtureDir = mkdtempSync(resolve(tmpdir(), 'alook-video-bench-fixtures-'))
  let stack = null
  let browser = null

  const onSignal = async () => {
    await browser?.close().catch(() => {})
    await stack?.stop().catch(() => {})
    rmSync(fixtureDir, { recursive: true, force: true })
    process.exit(130)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    console.error(`[video-bench] Generating deterministic MP4 fixtures via ffmpeg in ${fixtureDir}...`)
    const fixtures = generateVideoFixtures(fixtureDir)
    for (const f of [...fixtures.single, fixtures.feed5[0]]) {
      const mb = round2(f.layout.sizeBytes / (1024 * 1024))
      console.error(`[video-bench]   ${f.filename}: ${mb} MiB, faststart=${f.layout.faststart}`)
    }

    const targetBaseUrl = options.baseUrl ?? (
      stack = await startLocalVideoBenchStack(REPO_ROOT, { keepTemp: options.keepTemp }),
      stack.baseUrl
    )
    console.error(`[video-bench] Stack ready at ${targetBaseUrl}. Seeding user, channels, and attachments...`)

    const account = await signUpBenchUser(targetBaseUrl)
    const seeded = await seedVideoBenchData(targetBaseUrl, account, fixtures, options.uploadMode, fixtureDir)

    browser = await chromium.launch({
      headless: true,
      ...(options.browserChannel && options.browserChannel !== 'chromium'
        ? { channel: options.browserChannel }
        : {}),
    })
    const results = {}
    const rawTrials = {}

    for (const profileName of options.profiles) {
      results[profileName] = { single: {}, feed5: null }
      rawTrials[profileName] = { single: {}, feed5: [] }

      for (const entry of seeded.singleChannels) {
        const trials = []
        for (let i = 0; i < options.trials; i += 1) {
          console.error(`[video-bench] [${profileName}] ${entry.fixture.id} trial ${i + 1}/${options.trials}...`)
          const trial = await runSingleVideoTrial(browser, {
            baseUrl: targetBaseUrl,
            cookie: account.cookie,
            serverId: seeded.serverId,
            otherChannelId: seeded.otherChannelId,
            channelId: entry.channelId,
            filename: entry.fixture.filename,
            profileName,
            timeoutMs: options.timeoutMs,
          })
          trials.push(trial)
          const warmCachePct = trial.warmNet.requestCount === 0 && trial.warmNet.transferBytes === 0
            ? 100
            : trial.warmNet.diskCacheHitPct
          console.error(
            `[video-bench]   cover=${trial.coldCoverPaintMs}ms play=${trial.coldPlayTtffMs}ms `
            + `seek50=${trial.seek50Ms}ms warmCover=${trial.warmCoverPaintMs}ms warmPlay=${trial.warmPlayTtffMs}ms `
            + `warmCache=${warmCachePct}% etag206=${trial.coldPlayNet.has206Etag}`,
          )
        }
        rawTrials[profileName].single[entry.fixture.id] = trials
        results[profileName].single[entry.fixture.id] = summarizeSingleTrials(trials)
      }

      const feedTrials = []
      const feedNames = seeded.feedUploads.map(u => u.fixture.filename)
      for (let i = 0; i < options.trials; i += 1) {
        console.error(`[video-bench] [${profileName}] feed-5-videos trial ${i + 1}/${options.trials}...`)
        const trial = await runFeed5Trial(browser, {
          baseUrl: targetBaseUrl,
          cookie: account.cookie,
          serverId: seeded.serverId,
          otherChannelId: seeded.otherChannelId,
          channelId: seeded.feedChannelId,
          filenames: feedNames,
          profileName,
          timeoutMs: options.timeoutMs,
        })
        feedTrials.push(trial)
        console.error(
          `[video-bench]   feed5 coverP50=${trial.coverP50Ms}ms coverMax=${trial.coverMaxMs}ms `
          + `wasted=${trial.prePlayNet.transferMb}MiB range206=${trial.prePlayNet.range206Count} d1=${trial.prePlayNet.d1Queries}`,
        )
      }
      rawTrials[profileName].feed5 = feedTrials
      results[profileName].feed5 = summarizeFeedTrials(feedTrials)
    }

    const report = {
      runId,
      createdAt: new Date().toISOString(),
      baseUrl: targetBaseUrl,
      uploadMode: options.uploadMode,
      trials: options.trials,
      profiles: options.profiles,
      fixtures: {
        single: fixtures.single.map(f => ({
          id: f.id,
          filename: f.filename,
          contentType: f.contentType,
          ...f.layout,
        })),
        feed5: fixtures.feed5.map(f => ({
          id: f.id,
          filename: f.filename,
          contentType: f.contentType,
          ...f.layout,
        })),
      },
      results,
      rawTrials,
    }

    const markdown = formatVideoBenchMarkdown(report)
    const outDir = options.outDir ? resolve(options.outDir) : resolve(tmpdir(), runId)
    mkdirSync(outDir, { recursive: true })
    writeFileSync(resolve(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    writeFileSync(resolve(outDir, 'summary.md'), markdown, 'utf8')
    return { report, markdown, outDir }
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    await browser?.close().catch(() => {})
    await stack?.stop().catch(() => {})
    if (!options.keepTemp) {
      rmSync(fixtureDir, { recursive: true, force: true })
    }
  }
}
