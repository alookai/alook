import { parseServerTimingEntries } from '../telemetry/server-timing.mjs'
import { round2, summarizeMetric } from '../telemetry/stats.mjs'
import { parseCookiesForContext } from '../route-bench/auth.mjs'
import { waitConversationInteractive } from '../route-bench/route-targets.mjs'

export const VIDEO_NETWORK_PROFILES = Object.freeze({
  'asia-wifi': Object.freeze({
    offline: false, latency: 220, downloadThroughput: 2_000_000, uploadThroughput: 1_000_000, cpuThrottleRate: 1,
  }),
  'mobile-4g': Object.freeze({
    offline: false, latency: 250, downloadThroughput: 500_000, uploadThroughput: 187_500, cpuThrottleRate: 4,
  }),
})

const isMediaUrl = url => typeof url === 'string'
  && (/\/api\/community\/channels\/[^/]+\/attachments\/[^/?#]+/.test(url) || /\/media\/v\d+\//.test(url))

function getHeaderCI(headers, name) {
  if (!headers || typeof headers !== 'object') return null
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return String(v)
  }
  return null
}

function extractD1Queries(serverTimingHeader) {
  if (!serverTimingHeader) return { d1Queries: 0, d1Ms: 0 }
  let d1Queries = 0
  let d1Ms = 0
  for (const entry of parseServerTimingEntries(serverTimingHeader, { strictDur: false, roundDur: true })) {
    if (entry.name === 'd1') {
      if (typeof entry.queryCount === 'number') d1Queries += entry.queryCount
      if (typeof entry.durMs === 'number') d1Ms += entry.durMs
    }
  }
  return { d1Queries, d1Ms: round2(d1Ms) }
}

function resolveNetworkTransferBytes(rec, finishedEncoded = 0, allowRawFallback = false) {
  if (rec.fromDiskCache) return 0
  const encoded = Math.max(Number(finishedEncoded) || 0, rec.encodedDeltaBytes)
  return encoded > 0 ? encoded : (allowRawFallback ? rec.rawDataLength : 0)
}

export function attachMediaNetworkTracker(cdp) {
  const inflight = new Map()
  const records = []
  let latestCdpTs = null
  const touchTs = params => {
    if (typeof params?.timestamp === 'number' && Number.isFinite(params.timestamp)) {
      latestCdpTs = latestCdpTs === null ? params.timestamp : Math.max(latestCdpTs, params.timestamp)
    }
  }

  const onRequest = params => {
    touchTs(params)
    const url = params?.request?.url
    if (!isMediaUrl(url)) return
    inflight.set(params.requestId, {
      requestId: params.requestId, url, method: params.request?.method ?? 'GET',
      rangeHeader: getHeaderCI(params.request?.headers, 'range'),
      startedAt: performance.now(),
      cdpTs: typeof params.timestamp === 'number' && Number.isFinite(params.timestamp) ? params.timestamp : null,
      status: null, fromDiskCache: false, fromServiceWorker: false,
      etag: null, contentRange: null, cacheControl: null, serverTiming: null,
      d1Queries: 0, d1Ms: 0, encodedDataLength: 0, encodedDeltaBytes: 0, rawDataLength: 0,
      failed: false, errorText: null, done: false,
    })
  }
  const onServedFromCache = params => {
    touchTs(params)
    const rec = inflight.get(params.requestId)
    if (!rec) return
    rec.fromDiskCache = true
    rec.encodedDataLength = 0
  }
  const onDataReceived = params => {
    touchTs(params)
    const rec = inflight.get(params.requestId)
    if (!rec || rec.fromDiskCache) return
    const encoded = Number(params.encodedDataLength)
    if (Number.isFinite(encoded) && encoded > 0) rec.encodedDeltaBytes += encoded
    const raw = Number(params.dataLength)
    if (Number.isFinite(raw) && raw > 0) rec.rawDataLength += raw
  }
  const onResponse = params => {
    touchTs(params)
    const rec = inflight.get(params.requestId)
    if (!rec) return
    const res = params.response ?? {}
    rec.status = typeof res.status === 'number' ? res.status : null
    rec.fromDiskCache = rec.fromDiskCache || res.fromDiskCache === true
    if (rec.fromDiskCache) rec.encodedDataLength = 0
    rec.fromServiceWorker = res.fromServiceWorker === true
    rec.etag = getHeaderCI(res.headers, 'etag')
    rec.contentRange = getHeaderCI(res.headers, 'content-range')
    rec.cacheControl = getHeaderCI(res.headers, 'cache-control')
    rec.serverTiming = getHeaderCI(res.headers, 'server-timing')
    const st = extractD1Queries(rec.serverTiming)
    rec.d1Queries = st.d1Queries
    rec.d1Ms = st.d1Ms
  }
  const complete = (params, failed) => {
    touchTs(params)
    const rec = inflight.get(params.requestId)
    if (!rec) return
    rec.encodedDataLength = resolveNetworkTransferBytes(rec, failed ? 0 : params.encodedDataLength, failed)
    if (failed) {
      rec.failed = true
      rec.errorText = params.errorText ?? 'failed'
    }
    rec.done = true
    rec.durationMs = round2(performance.now() - rec.startedAt)
    records.push(rec)
    inflight.delete(params.requestId)
  }
  const handlers = [
    ['Network.requestWillBeSent', onRequest], ['Network.requestServedFromCache', onServedFromCache],
    ['Network.dataReceived', onDataReceived], ['Network.responseReceived', onResponse],
    ['Network.loadingFinished', p => complete(p, false)], ['Network.loadingFailed', p => complete(p, true)],
  ]
  for (const [ev, fn] of handlers) cdp.on(ev, fn)

  const matchesMark = (rec, since) => {
    if (!since) return true
    if (typeof since === 'number') return rec.startedAt >= since
    if (since.seenIds?.has(rec.requestId)) return false
    if (since.cdpTs !== null && rec.cdpTs !== null) return rec.cdpTs >= since.cdpTs
    return rec.startedAt >= since.wallMs
  }

  return {
    mark(explicitCdpTs = null) {
      return {
        cdpTs: typeof explicitCdpTs === 'number' ? explicitCdpTs : latestCdpTs,
        wallMs: performance.now(),
        seenIds: new Set([...inflight.keys(), ...records.map(r => r.requestId)]),
      }
    },
    snapshot(since = 0) {
      const done = records.filter(r => matchesMark(r, since))
      const active = [...inflight.values()]
        .filter(r => matchesMark(r, since))
        .map(r => ({ ...r, encodedDataLength: resolveNetworkTransferBytes(r, 0, true) }))
      return [...done, ...active]
    },
    detach() {
      for (const [ev, fn] of handlers) cdp.off(ev, fn)
    },
  }
}

export function summarizeMediaRequests(reqs) {
  const valid = reqs.filter(r => r && r.status !== null)
  const isThumb = r => /\/thumbnail(?:[?#]|$)/.test(r.url) || r.url.includes('kind=thumb')
  const thumbnailReqs = valid.filter(isThumb)
  const videoReqs = valid.filter(r => !isThumb(r))
  const range206 = videoReqs.filter(r => r.status === 206)
  const range206WithEtagCount = range206.filter(r => Boolean(r.etag)).length
  // 304 Not Modified still hits the network for revalidation and must not count as a disk cache hit.
  const isCached = r => r.fromDiskCache || (r.done && !r.failed && r.status !== 304 && r.encodedDataLength === 0)
  const diskCacheHitCount = valid.filter(isCached).length
  const videoCachedCount = videoReqs.filter(isCached).length
  const netBytes = r => (r.fromDiskCache ? 0 : (Number(r.encodedDataLength) || 0))
  const transferBytes = reqs.reduce((sum, r) => sum + netBytes(r), 0)
  const thumbBytes = thumbnailReqs.reduce((sum, r) => sum + netBytes(r), 0)
  return {
    requestCount: valid.length,
    videoRequestCount: videoReqs.length,
    range206Count: range206.length,
    range206WithEtagCount,
    has206Etag: range206.length > 0 ? range206WithEtagCount === range206.length : null,
    revalidated304Count: valid.filter(r => r.status === 304).length,
    thumbnailRequestCount: thumbnailReqs.length,
    diskCacheHitCount,
    diskCacheHitPct: valid.length > 0 ? round2((diskCacheHitCount / valid.length) * 100) : 0,
    videoDiskCacheHitPct: videoReqs.length > 0 ? round2((videoCachedCount / videoReqs.length) * 100) : 0,
    transferBytes,
    transferMb: round2(transferBytes / (1024 * 1024)),
    videoTransferMb: round2(Math.max(0, transferBytes - thumbBytes) / (1024 * 1024)),
    thumbTransferKb: round2(thumbBytes / 1024),
    d1Queries: valid.reduce((sum, r) => sum + (r.fromDiskCache ? 0 : (r.d1Queries || 0)), 0),
    d1Ms: round2(valid.reduce((sum, r) => sum + (r.fromDiskCache ? 0 : (r.d1Ms || 0)), 0)),
  }
}

async function openSeededSession(browser, {
  baseUrl, cookie, serverId, otherChannelId, profileName, timeoutMs, viewportHeight = 900,
}) {
  // Ephemeral Playwright BrowserContext uses Chromium's in-memory HTTP cache isolated per pass.
  const context = await browser.newContext({ viewport: { width: 1440, height: viewportHeight } })
  await context.addCookies(parseCookiesForContext(cookie, baseUrl))
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', err => pageErrors.push(err.message))
  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  const tracker = attachMediaNetworkTracker(cdp)
  await page.goto(`${baseUrl}/c/channels/${encodeURIComponent(serverId)}/${encodeURIComponent(otherChannelId)}`, {
    waitUntil: 'domcontentloaded', timeout: timeoutMs,
  })
  await waitConversationInteractive(page, {
    channelId: otherChannelId, pathFragment: `/c/channels/${serverId}/${otherChannelId}`, timeoutMs,
  })
  const preset = VIDEO_NETWORK_PROFILES[profileName]
  if (!preset) throw new Error(`Unknown network profile: ${profileName}`)
  await cdp.send('Network.emulateNetworkConditions', {
    offline: preset.offline, latency: preset.latency,
    downloadThroughput: preset.downloadThroughput, uploadThroughput: preset.uploadThroughput,
  })
  if (preset.cpuThrottleRate > 1) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: preset.cpuThrottleRate })
  }
  return {
    page, tracker, pageErrors,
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
  const startedAt = await page.evaluate(() => performance.now())
  await row.click({ force: true, timeout: timeoutMs })
  return startedAt
}

async function waitCoverPainted(page, filename, timeoutMs) {
  return page.evaluate(({ name, limitMs }) => new Promise((resolve, reject) => {
    const deadline = performance.now() + limitMs
    let done = false
    let pendingPosterUrl = null
    let decodedImgEl = null
    const nextRaf = () => new Promise(r => requestAnimationFrame(() => r()))
    const finish = (err, val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) reject(new Error(err))
      else resolve(val)
    }
    const report = (mode, width, height) => finish(null, { mode, width, height, at: performance.now() })
    const timer = setTimeout(() => finish(`Cover paint timeout after ${limitMs}ms for ${name}`), limitMs)

    const tick = () => {
      if (done) return
      const block = document.querySelector(`[data-testid="community-media-block-${name}"]`)
      const img = block?.querySelector('img')
      if (img && img.complete && img.naturalWidth > 0 && decodedImgEl !== img) {
        decodedImgEl = img
        Promise.resolve(typeof img.decode === 'function' ? img.decode() : undefined).catch(() => {}).then(nextRaf).then(() => {
          if (!done && img.isConnected && img.naturalWidth > 0) report('img-poster', img.naturalWidth, img.naturalHeight)
        })
        return
      }
      const video = block?.querySelector('video')
      if (video) {
        const posterUrl = video.getAttribute('poster') ? video.poster : ''
        if (posterUrl && pendingPosterUrl !== posterUrl) {
          pendingPosterUrl = posterUrl
          const probeImg = new Image()
          probeImg.src = posterUrl
          const retry = () => {
            if (!done) {
              pendingPosterUrl = null
              requestAnimationFrame(tick)
            }
          }
          Promise.resolve(typeof probeImg.decode === 'function' ? probeImg.decode() : undefined).then(nextRaf).then(() => {
            if (!done && probeImg.naturalWidth > 0) report('video-poster-attr', probeImg.naturalWidth, probeImg.naturalHeight)
            else retry()
          }).catch(retry)
          return
        }
        if (!posterUrl && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
          try {
            const canvas = Object.assign(document.createElement('canvas'), { width: 16, height: 16 })
            const ctx = canvas.getContext('2d')
            if (ctx) {
              ctx.drawImage(video, 0, 0, 16, 16)
              const data = ctx.getImageData(0, 0, 16, 16).data
              let maxSum = 0
              for (let i = 0; i < data.length; i += 4) maxSum = Math.max(maxSum, data[i] + data[i + 1] + data[i + 2])
              if (maxSum > 24) {
                nextRaf().then(() => report('video-frame', video.videoWidth, video.videoHeight))
                return
              }
            }
          } catch {}
        }
      }
      if (performance.now() < deadline) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }), { name: filename, limitMs: timeoutMs })
}

async function clickPlayAndMeasureTtff(page, filename, timeoutMs) {
  const block = page.locator(`[data-testid="community-media-block-${filename}"]`).first()
  await block.waitFor({ state: 'visible', timeout: timeoutMs })
  const playBtn = block.locator(
    `button.alook-video-start, [data-testid="community-media-play-${filename}"], button[aria-label*="Play"]`,
  ).first()
  await playBtn.waitFor({ state: 'visible', timeout: timeoutMs })

  const ttffPromise = page.evaluate(({ name, limitMs }) => new Promise((resolve, reject) => {
    const deadline = performance.now() + limitMs
    let done = false
    let cleanup = () => {}
    const finish = (err, res) => {
      if (done) return
      done = true
      clearTimeout(timer)
      cleanup()
      if (err) reject(new Error(err))
      else resolve(res)
    }
    const timer = setTimeout(() => finish(`TTFF timeout after ${limitMs}ms for ${name}`), limitMs)
    const attach = () => {
      if (done) return
      const video = document.querySelector(`[data-testid="community-media-player-${name}"]`)
        ?? document.querySelector(`[data-testid="community-media-block-${name}"] video`)
      if (!video) {
        if (performance.now() < deadline) requestAnimationFrame(attach)
        else finish(`Video element never mounted for ${name}`)
        return
      }
      const startMediaTime = Number.isFinite(video.currentTime) ? video.currentTime : 0
      let framesSeen = 0
      const checkPlaying = () => {
        if (!done && !video.paused && video.readyState >= 2 && video.currentTime > startMediaTime + 0.02) {
          finish(null, { method: 'timeupdate', mediaTime: video.currentTime, at: performance.now() })
        }
      }
      video.addEventListener('timeupdate', checkPlaying)
      video.addEventListener('playing', checkPlaying)
      cleanup = () => {
        video.removeEventListener('timeupdate', checkPlaying)
        video.removeEventListener('playing', checkPlaying)
      }
      if (typeof video.requestVideoFrameCallback === 'function') {
        const onFrame = (_now, meta) => {
          if (done) return
          framesSeen += 1
          if (!video.paused && (framesSeen >= 1 || meta.mediaTime > startMediaTime + 0.01)) {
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
  await playBtn.click({ force: true, timeout: timeoutMs })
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
    const onSeeked = () => {
      const present = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        video.removeEventListener('seeked', onSeeked)
        resolve({ seekMs: performance.now() - startedAt, target })
      }
      // requestVideoFrameCallback stalls on paused videos in Chromium; only await it while playing.
      if (!video.paused && typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(present)
      else requestAnimationFrame(present)
    }
    const timer = setTimeout(() => {
      if (done) return
      done = true
      video.removeEventListener('seeked', onSeeked)
      reject(new Error(`50% seek timeout after ${limitMs}ms for ${name}`))
    }, limitMs)
    video.addEventListener('seeked', onSeeked, { once: true })
    const startedAt = performance.now()
    video.currentTime = target
  }), { name: filename, limitMs: timeoutMs })
  return { seekMs: round2(res.seekMs), targetSec: round2(res.target) }
}

export async function runSingleVideoTrial(browser, opts) {
  const { baseUrl, cookie, serverId, otherChannelId, channelId, filename, profileName, timeoutMs = 75_000 } = opts
  const sessionOpts = { baseUrl, cookie, serverId, otherChannelId, profileName, timeoutMs }
  const measureCoverSwitch = async session => {
    const mark = session.tracker.mark()
    const navAt = await switchChannel(session.page, channelId, timeoutMs)
    const info = await waitCoverPainted(session.page, filename, timeoutMs)
    return { mark, ms: round2(Math.max(0, info.at - navAt)), mode: info.mode }
  }
  const sessionA = await openSeededSession(browser, sessionOpts)
  let coldCover, coldCoverNet, warmCover, warmPlayTtffMs, warmNet
  try {
    coldCover = await measureCoverSwitch(sessionA)
    await sessionA.page.waitForTimeout(250)
    coldCoverNet = summarizeMediaRequests(sessionA.tracker.snapshot(coldCover.mark))
    await clickPlayAndMeasureTtff(sessionA.page, filename, timeoutMs)
    await sessionA.page.waitForTimeout(300)

    await switchChannel(sessionA.page, otherChannelId, timeoutMs)
    await waitConversationInteractive(sessionA.page, {
      channelId: otherChannelId, pathFragment: `/c/channels/${serverId}/${otherChannelId}`, timeoutMs,
    })
    await sessionA.page.waitForFunction(
      name => !document.querySelector(`[data-testid="community-media-block-${name}"]`), filename, { timeout: 10_000 },
    )

    warmCover = await measureCoverSwitch(sessionA)
    warmPlayTtffMs = (await clickPlayAndMeasureTtff(sessionA.page, filename, timeoutMs)).ttffMs
    await sessionA.page.waitForTimeout(200)
    warmNet = summarizeMediaRequests(sessionA.tracker.snapshot(warmCover.mark))
  } finally {
    await sessionA.close()
  }

  // Pass B: fresh context clicking play as soon as mounted (note legacy preload="metadata" may probe on mount).
  const sessionB = await openSeededSession(browser, sessionOpts)
  let coldPlayTtffMs, coldPlayNet, seek50Ms, seekNet
  try {
    const playMark = sessionB.tracker.mark()
    await switchChannel(sessionB.page, channelId, timeoutMs)
    coldPlayTtffMs = (await clickPlayAndMeasureTtff(sessionB.page, filename, timeoutMs)).ttffMs
    await sessionB.page.waitForTimeout(150)
    coldPlayNet = summarizeMediaRequests(sessionB.tracker.snapshot(playMark))
    const seekMark = sessionB.tracker.mark()
    seek50Ms = (await measureSeek50(sessionB.page, filename, timeoutMs)).seekMs
    await sessionB.page.waitForTimeout(150)
    seekNet = summarizeMediaRequests(sessionB.tracker.snapshot(seekMark))
  } finally {
    await sessionB.close()
  }

  return {
    coldCoverPaintMs: coldCover.ms, coldCoverMode: coldCover.mode, coldCoverNet,
    coldPlayTtffMs, coldPlayNet, seek50Ms, seekNet,
    warmCoverPaintMs: warmCover.ms, warmCoverMode: warmCover.mode, warmPlayTtffMs, warmNet,
    pageErrors: [...sessionA.pageErrors, ...sessionB.pageErrors],
  }
}

export async function runFeed5Trial(browser, opts) {
  const { baseUrl, cookie, serverId, otherChannelId, channelId, filenames, profileName, timeoutMs = 90_000 } = opts
  const session = await openSeededSession(browser, {
    baseUrl, cookie, serverId, otherChannelId, profileName, timeoutMs, viewportHeight: 1500,
  })
  try {
    const mark = session.tracker.mark()
    const navAt = await switchChannel(session.page, channelId, timeoutMs)
    const coverTimes = await Promise.all(
      filenames.map(async name => {
        const info = await waitCoverPainted(session.page, name, timeoutMs)
        return { name, ms: round2(Math.max(0, info.at - navAt)), mode: info.mode }
      }),
    )
    await session.page.waitForTimeout(300)
    const prePlayNet = summarizeMediaRequests(session.tracker.snapshot(mark))
    const dist = summarizeMetric(coverTimes.map(c => c.ms))
    return { coverTimes, coverP50Ms: dist.p50, coverMaxMs: dist.max, prePlayNet, pageErrors: [...session.pageErrors] }
  } finally {
    await session.close()
  }
}
