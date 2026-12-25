import { parseServerTimingEntries } from '../telemetry/server-timing.mjs'
import { round2, summarizeMetric } from '../telemetry/stats.mjs'
import { parseCookiesForContext } from '../route-bench/auth.mjs'
import { waitConversationInteractive } from '../route-bench/route-targets.mjs'

export const VIDEO_NETWORK_PROFILES = Object.freeze({
  'asia-wifi': Object.freeze({
    offline: false,
    latency: 220,
    downloadThroughput: 2_000_000,
    uploadThroughput: 1_000_000,
    cpuThrottleRate: 1,
  }),
  'mobile-4g': Object.freeze({
    offline: false,
    latency: 250,
    downloadThroughput: 500_000,
    uploadThroughput: 187_500,
    cpuThrottleRate: 4,
  }),
})

function isMediaUrl(url) {
  if (typeof url !== 'string') return false
  return /\/api\/community\/channels\/[^/]+\/attachments\/[^/?#]+/.test(url)
    || /\/media\/v\d+\//.test(url)
}

function getHeaderCI(headers, name) {
  if (!headers || typeof headers !== 'object') return null
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return String(v)
  }
  return null
}

function extractD1Queries(serverTimingHeader) {
  if (!serverTimingHeader) return { d1Queries: 0, d1Ms: 0, totalMs: null }
  const entries = parseServerTimingEntries(serverTimingHeader, { strictDur: false, roundDur: true })
  let d1Queries = 0
  let d1Ms = 0
  let totalMs = null
  for (const entry of entries) {
    if (entry.name === 'd1') {
      if (typeof entry.queryCount === 'number') d1Queries += entry.queryCount
      if (typeof entry.durMs === 'number') d1Ms += entry.durMs
    } else if (entry.name === 'total' && typeof entry.durMs === 'number') {
      totalMs = entry.durMs
    }
  }
  return { d1Queries, d1Ms: round2(d1Ms), totalMs }
}

export function attachMediaNetworkTracker(cdp) {
  const inflight = new Map()
  const records = []

  const onRequest = params => {
    const url = params?.request?.url
    if (!isMediaUrl(url)) return
    inflight.set(params.requestId, {
      requestId: params.requestId,
      url,
      method: params.request?.method ?? 'GET',
      rangeHeader: getHeaderCI(params.request?.headers, 'range'),
      startedAt: performance.now(),
      status: null,
      fromDiskCache: false,
      fromServiceWorker: false,
      etag: null,
      contentRange: null,
      cacheControl: null,
      serverTiming: null,
      d1Queries: 0,
      d1Ms: 0,
      encodedDataLength: 0,
      receivedBytes: 0,
      failed: false,
      errorText: null,
      done: false,
    })
  }

  const onServedFromCache = params => {
    const rec = inflight.get(params.requestId)
    if (rec) rec.fromDiskCache = true
  }

  const onDataReceived = params => {
    const rec = inflight.get(params.requestId)
    if (!rec) return
    const delta = Number(params.encodedDataLength) || Number(params.dataLength) || 0
    rec.receivedBytes += delta
  }

  const onResponse = params => {
    const rec = inflight.get(params.requestId)
    if (!rec) return
    const res = params.response ?? {}
    rec.status = typeof res.status === 'number' ? res.status : null
    rec.fromDiskCache = rec.fromDiskCache || res.fromDiskCache === true
    rec.fromServiceWorker = res.fromServiceWorker === true
    rec.etag = getHeaderCI(res.headers, 'etag')
    rec.contentRange = getHeaderCI(res.headers, 'content-range')
    rec.cacheControl = getHeaderCI(res.headers, 'cache-control')
    rec.serverTiming = getHeaderCI(res.headers, 'server-timing')
    const st = extractD1Queries(rec.serverTiming)
    rec.d1Queries = st.d1Queries
    rec.d1Ms = st.d1Ms
  }

  const onFinished = params => {
    const rec = inflight.get(params.requestId)
    if (!rec) return
    rec.encodedDataLength = Math.max(Number(params.encodedDataLength) || 0, rec.receivedBytes)
    rec.done = true
    rec.durationMs = round2(performance.now() - rec.startedAt)
    records.push(rec)
    inflight.delete(params.requestId)
  }

  const onFailed = params => {
    const rec = inflight.get(params.requestId)
    if (!rec) return
    rec.encodedDataLength = Math.max(rec.encodedDataLength, rec.receivedBytes)
    rec.failed = true
    rec.errorText = params.errorText ?? 'failed'
    rec.done = true
    rec.durationMs = round2(performance.now() - rec.startedAt)
    records.push(rec)
    inflight.delete(params.requestId)
  }

  cdp.on('Network.requestWillBeSent', onRequest)
  cdp.on('Network.requestServedFromCache', onServedFromCache)
  cdp.on('Network.dataReceived', onDataReceived)
  cdp.on('Network.responseReceived', onResponse)
  cdp.on('Network.loadingFinished', onFinished)
  cdp.on('Network.loadingFailed', onFailed)

  return {
    mark() {
      return performance.now()
    },
    snapshot(sinceMs = 0) {
      const done = records.filter(r => r.startedAt >= sinceMs)
      const active = [...inflight.values()]
        .filter(r => r.startedAt >= sinceMs)
        .map(r => ({ ...r, encodedDataLength: Math.max(r.encodedDataLength, r.receivedBytes) }))
      return [...done, ...active]
    },
    detach() {
      cdp.off('Network.requestWillBeSent', onRequest)
      cdp.off('Network.requestServedFromCache', onServedFromCache)
      cdp.off('Network.dataReceived', onDataReceived)
      cdp.off('Network.responseReceived', onResponse)
      cdp.off('Network.loadingFinished', onFinished)
      cdp.off('Network.loadingFailed', onFailed)
    },
  }
}

export function summarizeMediaRequests(reqs) {
  const valid = reqs.filter(r => r && r.status !== null)
  const isThumb = r => /\/thumbnail(?:[?#]|$)/.test(r.url) || r.url.includes('kind=thumb')
  const thumbnailReqs = valid.filter(isThumb)
  const videoReqs = valid.filter(r => !isThumb(r))
  const range206 = videoReqs.filter(r => r.status === 206)
  const range206WithEtag = range206.filter(r => Boolean(r.etag))
  const isCached = r => r.fromDiskCache || (r.done && !r.failed && r.encodedDataLength === 0)
  const diskCached = valid.filter(isCached)
  const videoCached = videoReqs.filter(isCached)
  const totalBytes = reqs.reduce((sum, r) => sum + (Number(r.encodedDataLength) || 0), 0)
  const thumbBytes = thumbnailReqs.reduce((sum, r) => sum + (Number(r.encodedDataLength) || 0), 0)
  const videoBytes = Math.max(0, totalBytes - thumbBytes)
  const d1Queries = valid.reduce((sum, r) => sum + (r.fromDiskCache ? 0 : (r.d1Queries || 0)), 0)
  const d1Ms = round2(valid.reduce((sum, r) => sum + (r.fromDiskCache ? 0 : (r.d1Ms || 0)), 0))
  return {
    requestCount: valid.length,
    videoRequestCount: videoReqs.length,
    range206Count: range206.length,
    range206WithEtagCount: range206WithEtag.length,
    has206Etag: range206.length > 0 ? range206WithEtag.length === range206.length : null,
    thumbnailRequestCount: thumbnailReqs.length,
    diskCacheHitCount: diskCached.length,
    diskCacheHitPct: valid.length > 0 ? round2((diskCached.length / valid.length) * 100) : 0,
    videoDiskCacheHitPct: videoReqs.length > 0 ? round2((videoCached.length / videoReqs.length) * 100) : 0,
    transferBytes: totalBytes,
    transferMb: round2(totalBytes / (1024 * 1024)),
    videoTransferMb: round2(videoBytes / (1024 * 1024)),
    thumbTransferKb: round2(thumbBytes / 1024),
    d1Queries,
    d1Ms,
  }
}

async function applyNetworkProfile(cdp, profileName) {
  const preset = VIDEO_NETWORK_PROFILES[profileName]
  if (!preset) throw new Error(`Unknown network profile: ${profileName}`)
  await cdp.send('Network.emulateNetworkConditions', {
    offline: preset.offline,
    latency: preset.latency,
    downloadThroughput: preset.downloadThroughput,
    uploadThroughput: preset.uploadThroughput,
  })
  if (preset.cpuThrottleRate > 1) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: preset.cpuThrottleRate })
  }
}

async function openSeededSession(browser, { baseUrl, cookie, serverId, otherChannelId, timeoutMs, viewportHeight = 900 }) {
  const context = await browser.newContext({ viewport: { width: 1440, height: viewportHeight } })
  await context.addCookies(parseCookiesForContext(cookie, baseUrl))
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', err => pageErrors.push(err.message))
  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  const tracker = attachMediaNetworkTracker(cdp)

  // Land on plain text channel unthrottled so app shell is ready while video assets stay 100% cold.
  await page.goto(`${baseUrl}/c/channels/${encodeURIComponent(serverId)}/${encodeURIComponent(otherChannelId)}`, {
    waitUntil: 'domcontentloaded',
    timeout: timeoutMs,
  })
  await waitConversationInteractive(page, {
    channelId: otherChannelId,
    pathFragment: `/c/channels/${serverId}/${otherChannelId}`,
    timeoutMs,
  })

  return {
    context,
    page,
    cdp,
    tracker,
    pageErrors,
    async close() {
      tracker.detach()
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {})
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
      }).catch(() => {})
      await context.close()
    },
  }
}

async function switchChannel(page, channelId, timeoutMs) {
  const row = page.locator(`[data-testid="community-channel-row-${channelId}"]`).first()
  await row.waitFor({ state: 'visible', timeout: timeoutMs })
  const startedAt = performance.now()
  await row.click({ timeout: timeoutMs })
  return startedAt
}

async function waitCoverPainted(page, filename, timeoutMs) {
  const handle = await page.waitForFunction(
    name => {
      const block = document.querySelector(`[data-testid="community-media-block-${name}"]`)
      if (!block) return false
      const img = block.querySelector('img')
      if (img && img.complete && img.naturalWidth > 0) {
        return { mode: 'img-poster', width: img.naturalWidth, height: img.naturalHeight }
      }
      const video = block.querySelector('video')
      if (!video) return false
      const posterAttr = video.getAttribute('poster')
      if (posterAttr) {
        return { mode: 'video-poster-attr', width: video.videoWidth || 0, height: video.videoHeight || 0 }
      }
      if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return false
      try {
        const canvas = document.createElement('canvas')
        canvas.width = 16
        canvas.height = 16
        const ctx = canvas.getContext('2d')
        if (!ctx) return false
        ctx.drawImage(video, 0, 0, 16, 16)
        const data = ctx.getImageData(0, 0, 16, 16).data
        let maxSum = 0
        for (let i = 0; i < data.length; i += 4) {
          const sum = data[i] + data[i + 1] + data[i + 2]
          if (sum > maxSum) maxSum = sum
        }
        if (maxSum <= 24) return false
        return { mode: 'video-frame', width: video.videoWidth, height: video.videoHeight }
      } catch {
        return false
      }
    },
    filename,
    { timeout: timeoutMs, polling: 50 },
  )
  return handle.jsonValue()
}

async function clickPlayAndMeasureTtff(page, filename, timeoutMs) {
  const block = page.locator(`[data-testid="community-media-block-${filename}"]`).first()
  await block.waitFor({ state: 'visible', timeout: timeoutMs })
  const playBtn = block.locator(
    `button.alook-video-start, [data-testid="community-media-play-${filename}"], button[aria-label*="Play"]`,
  ).first()
  await playBtn.waitFor({ state: 'visible', timeout: timeoutMs })

  // Install frame observer BEFORE clicking play so we never miss the first presented frame.
  const ttffPromise = page.evaluate(({ name, limitMs }) => new Promise((resolve, reject) => {
    const deadline = performance.now() + limitMs
    let done = false
    const finish = (err, res) => {
      if (done) return
      done = true
      if (err) reject(new Error(err))
      else resolve(res)
    }
    const timer = setTimeout(() => finish(`TTFF timeout after ${limitMs}ms for ${name}`), limitMs)

    const attach = () => {
      const video = document.querySelector(`[data-testid="community-media-player-${name}"]`)
        ?? document.querySelector(`[data-testid="community-media-block-${name}"] video`)
      if (!video) {
        if (performance.now() < deadline) {
          requestAnimationFrame(attach)
          return
        }
        clearTimeout(timer)
        finish(`Video element never mounted for ${name}`)
        return
      }
      const startMediaTime = Number.isFinite(video.currentTime) ? video.currentTime : 0
      let framesSeen = 0
      const checkPlaying = () => {
        if (done) return
        if (!video.paused && video.readyState >= 2 && video.currentTime > startMediaTime + 0.02) {
          clearTimeout(timer)
          finish(null, { method: 'timeupdate', mediaTime: video.currentTime, at: performance.now() })
        }
      }
      video.addEventListener('timeupdate', checkPlaying)
      video.addEventListener('playing', checkPlaying)
      if (typeof video.requestVideoFrameCallback === 'function') {
        const onFrame = (_now, meta) => {
          if (done) return
          framesSeen += 1
          if (!video.paused && (framesSeen >= 2 || meta.mediaTime > startMediaTime + 0.01)) {
            clearTimeout(timer)
            finish(null, { method: 'rvfc', mediaTime: meta.mediaTime, at: performance.now() })
            return
          }
          video.requestVideoFrameCallback(onFrame)
        }
        video.requestVideoFrameCallback(onFrame)
      }
    }
    attach()
  }), { name: filename, limitMs: timeoutMs })

  const clickAt = await page.evaluate(() => performance.now())
  await playBtn.click({ timeout: timeoutMs })
  const result = await ttffPromise
  return { ttffMs: round2(Math.max(0, result.at - clickAt)), method: result.method }
}

async function measureSeek50(page, filename, timeoutMs) {
  const res = await page.evaluate(({ name, limitMs }) => new Promise((resolve, reject) => {
    const video = document.querySelector(`[data-testid="community-media-player-${name}"]`)
      ?? document.querySelector(`[data-testid="community-media-block-${name}"] video`)
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) {
      reject(new Error(`Video duration unavailable for seek on ${name}`))
      return
    }
    const target = video.duration * 0.5
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      reject(new Error(`50% seek timeout after ${limitMs}ms for ${name}`))
    }, limitMs)

    const onSeeked = () => {
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve({ seekMs: performance.now() - startedAt, target, actual: video.currentTime })
      }
      if (typeof video.requestVideoFrameCallback === 'function') {
        video.requestVideoFrameCallback(() => finish())
      } else {
        requestAnimationFrame(() => finish())
      }
    }

    video.addEventListener('seeked', onSeeked, { once: true })
    const startedAt = performance.now()
    video.currentTime = target
  }), { name: filename, limitMs: timeoutMs })
  return { seekMs: round2(res.seekMs), targetSec: round2(res.target) }
}

export async function runSingleVideoTrial(browser, {
  baseUrl,
  cookie,
  serverId,
  otherChannelId,
  channelId,
  filename,
  profileName,
  timeoutMs = 75_000,
}) {
  // Pass A: Fresh context -> Cold Cover Paint -> brief play -> switch to #other-channel -> switch back -> Warm Cover + Warm Play
  const sessionA = await openSeededSession(browser, { baseUrl, cookie, serverId, otherChannelId, timeoutMs })
  let coldCoverPaintMs
  let coldCoverMode
  let coldCoverNet
  let warmCoverPaintMs
  let warmCoverMode
  let warmPlayTtffMs
  let warmNet
  try {
    await applyNetworkProfile(sessionA.cdp, profileName)
    const coverMark = sessionA.tracker.mark()
    const navAt = await switchChannel(sessionA.page, channelId, timeoutMs)
    const coverInfo = await waitCoverPainted(sessionA.page, filename, timeoutMs)
    coldCoverPaintMs = round2(performance.now() - navAt)
    coldCoverMode = coverInfo.mode
    // Allow IDB preview write to settle briefly before moving to play.
    await sessionA.page.waitForTimeout(250)
    coldCoverNet = summarizeMediaRequests(sessionA.tracker.snapshot(coverMark))

    // Play briefly so any cacheable video bytes have a chance to enter browser HTTP disk cache.
    await clickPlayAndMeasureTtff(sessionA.page, filename, timeoutMs)
    await sessionA.page.waitForTimeout(300)

    // Switch to #other-channel to unmount the video component completely.
    await switchChannel(sessionA.page, otherChannelId, timeoutMs)
    await waitConversationInteractive(sessionA.page, {
      channelId: otherChannelId,
      pathFragment: `/c/channels/${serverId}/${otherChannelId}`,
      timeoutMs,
    })
    await sessionA.page.waitForFunction(
      name => !document.querySelector(`[data-testid="community-media-block-${name}"]`),
      filename,
      { timeout: 10_000 },
    )

    // Switch back to video channel and measure Warm Cover Paint + Warm Play TTFF + Disk Cache Hit Rate!
    const warmMark = sessionA.tracker.mark()
    const warmNavAt = await switchChannel(sessionA.page, channelId, timeoutMs)
    const warmCoverInfo = await waitCoverPainted(sessionA.page, filename, timeoutMs)
    warmCoverPaintMs = round2(performance.now() - warmNavAt)
    warmCoverMode = warmCoverInfo.mode
    const warmPlay = await clickPlayAndMeasureTtff(sessionA.page, filename, timeoutMs)
    warmPlayTtffMs = warmPlay.ttffMs
    await sessionA.page.waitForTimeout(200)
    warmNet = summarizeMediaRequests(sessionA.tracker.snapshot(warmMark))
  } finally {
    await sessionA.close()
  }

  // Pass B: Fresh context -> Immediate Cold Click-to-First-Frame TTFF + 50% Seek Latency (zero cover pre-buffer!)
  const sessionB = await openSeededSession(browser, { baseUrl, cookie, serverId, otherChannelId, timeoutMs })
  let coldPlayTtffMs
  let coldPlayNet
  let seek50Ms
  let seekNet
  try {
    await applyNetworkProfile(sessionB.cdp, profileName)
    const playMark = sessionB.tracker.mark()
    await switchChannel(sessionB.page, channelId, timeoutMs)
    const coldPlay = await clickPlayAndMeasureTtff(sessionB.page, filename, timeoutMs)
    coldPlayTtffMs = coldPlay.ttffMs
    await sessionB.page.waitForTimeout(150)
    coldPlayNet = summarizeMediaRequests(sessionB.tracker.snapshot(playMark))

    const seekMark = sessionB.tracker.mark()
    const seek = await measureSeek50(sessionB.page, filename, timeoutMs)
    seek50Ms = seek.seekMs
    await sessionB.page.waitForTimeout(150)
    seekNet = summarizeMediaRequests(sessionB.tracker.snapshot(seekMark))
  } finally {
    await sessionB.close()
  }

  return {
    coldCoverPaintMs,
    coldCoverMode,
    coldCoverNet,
    coldPlayTtffMs,
    coldPlayNet,
    seek50Ms,
    seekNet,
    warmCoverPaintMs,
    warmCoverMode,
    warmPlayTtffMs,
    warmNet,
  }
}

export async function runFeed5Trial(browser, {
  baseUrl,
  cookie,
  serverId,
  otherChannelId,
  channelId,
  filenames,
  profileName,
  timeoutMs = 90_000,
}) {
  const session = await openSeededSession(browser, {
    baseUrl, cookie, serverId, otherChannelId, timeoutMs, viewportHeight: 1500,
  })
  try {
    await applyNetworkProfile(session.cdp, profileName)
    const mark = session.tracker.mark()
    const navAt = await switchChannel(session.page, channelId, timeoutMs)

    const coverTimes = await Promise.all(
      filenames.map(async name => {
        const info = await waitCoverPainted(session.page, name, timeoutMs)
        return { name, ms: round2(performance.now() - navAt), mode: info.mode }
      }),
    )
    // Wait briefly for in-flight Range chunks spawned by cover probes to finish accounting.
    await session.page.waitForTimeout(300)
    const net = summarizeMediaRequests(session.tracker.snapshot(mark))
    const allCoverMs = coverTimes.map(c => c.ms)
    const dist = summarizeMetric(allCoverMs)
    return {
      coverTimes,
      coverP50Ms: dist.p50,
      coverMaxMs: dist.max,
      prePlayNet: net,
    }
  } finally {
    await session.close()
  }
}
