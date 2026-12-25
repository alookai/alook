import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { assertNoSecretLeak } from '../src/route-bench/auth.mjs'
import { inspectMp4Bytes, runFfmpeg } from '../src/video-bench/fixtures.mjs'
import { killProcessTree } from '../src/video-bench/local-stack.mjs'
import { attachMediaNetworkTracker, summarizeMediaRequests } from '../src/video-bench/probe.mjs'
import {
  computeWarmCachePct,
  formatVideoBenchMarkdown,
  parseVideoBenchArgs,
  summarizeFeedTrials,
  summarizeSingleTrials,
} from '../src/video-bench/runner.mjs'

function makeBox(type, payloadSize = 8) {
  const size = 8 + payloadSize
  const buf = new Uint8Array(size)
  const view = new DataView(buf.buffer)
  view.setUint32(0, size, false)
  for (let i = 0; i < 4; i += 1) buf[4 + i] = type.charCodeAt(i)
  return buf
}

function concatBytes(...chunks) {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

test('parseVideoBenchArgs validates defaults, flags, bounds, and refuses production/unsupported domains', () => {
  const defaults = parseVideoBenchArgs([])
  assert.deepEqual(defaults, {
    trials: 3,
    profiles: ['asia-wifi', 'mobile-4g'],
    outDir: null,
    baseUrl: null,
    keepTemp: false,
    timeoutMs: 90_000,
    browserChannel: 'chrome',
    uploadMode: 'legacy',
  })

  const custom = parseVideoBenchArgs([
    '--trials', '5',
    '--profiles', 'asia-wifi',
    '--base-url', 'http://127.0.0.1:8787',
    '--timeout-ms', '45000',
    '--upload-mode', 'modern',
    '--browser-channel', 'chromium',
    '--out-dir', '/tmp/vb-out',
    '--keep-temp',
  ])
  assert.equal(custom.trials, 5)
  assert.deepEqual(custom.profiles, ['asia-wifi'])
  assert.equal(custom.baseUrl, 'http://127.0.0.1:8787')
  assert.equal(custom.timeoutMs, 45_000)
  assert.equal(custom.uploadMode, 'modern')
  assert.equal(custom.keepTemp, true)

  assert.equal(
    parseVideoBenchArgs(['--base-url', 'https://staging.alook.ai']).baseUrl,
    'https://staging.alook.ai',
  )

  for (const bad of [
    ['--base-url', 'https://alook.ai'],
    ['--base-url', 'https://www.alook.ai'],
    ['--base-url', 'https://api.alook.ai'],
    ['--base-url', 'https://evil.example.com'],
    ['--trials'],
    ['--trials', '0'],
    ['--trials', '21'],
    ['--profiles', ''],
    ['--profiles', 'bogus-profile'],
    ['--timeout-ms', '500'],
    ['--timeout-ms', 'abc'],
    ['--upload-mode', 'invalid'],
    ['--out-dir', '--keep-temp'],
    ['--unknown-flag'],
  ]) {
    assert.throws(() => parseVideoBenchArgs(bad), `expected failure for ${JSON.stringify(bad)}`)
  }
})

test('inspectMp4Bytes accurately distinguishes faststart, non-faststart, fragmented, and corrupt/non-MP4 payloads', () => {
  const faststart = concatBytes(makeBox('ftyp', 12), makeBox('moov', 16), makeBox('mdat', 32))
  const fsLayout = inspectMp4Bytes(faststart)
  assert.equal(fsLayout.validMp4, true)
  assert.equal(fsLayout.hasFtyp, true)
  assert.equal(fsLayout.fragmented, false)
  assert.equal(fsLayout.faststart, true)
  assert.ok(fsLayout.moovOffset < fsLayout.mdatOffset)

  const nonFaststart = concatBytes(makeBox('ftyp', 12), makeBox('mdat', 32), makeBox('moov', 16))
  const nfsLayout = inspectMp4Bytes(nonFaststart)
  assert.equal(nfsLayout.validMp4, true)
  assert.equal(nfsLayout.faststart, false)
  assert.ok(nfsLayout.moovOffset > nfsLayout.mdatOffset)

  const fragmented = concatBytes(makeBox('ftyp', 12), makeBox('moov', 16), makeBox('moof', 16), makeBox('mdat', 32))
  const fragLayout = inspectMp4Bytes(fragmented)
  assert.equal(fragLayout.fragmented, true)
  assert.equal(fragLayout.faststart, false)

  for (const bad of [
    new Uint8Array([]),
    new TextEncoder().encode('not an mp4 file at all'),
    concatBytes(makeBox('moov', 8), makeBox('mdat', 8)),
    faststart.slice(0, faststart.byteLength - 4),
  ]) {
    const layout = inspectMp4Bytes(bad)
    assert.equal(layout.validMp4, false)
    assert.equal(layout.faststart, false)
  }
})

test('runFfmpeg surfaces actionable ENOENT and truncated stderr errors with 120s timeout', () => {
  let capturedOpts = null
  runFfmpeg(['-version'], 'probing version', (_cmd, _args, opts) => {
    capturedOpts = opts
  })
  assert.equal(capturedOpts.timeout, 120_000)

  assert.throws(
    () => runFfmpeg(['-version'], 'generating clip', () => {
      const err = new Error('spawnSync ffmpeg ENOENT')
      err.code = 'ENOENT'
      throw err
    }),
    /ffmpeg binary not found in PATH while generating clip/,
  )

  const hugeStderr = 'x'.repeat(1000) + 'TAIL_MARKER'
  assert.throws(
    () => runFfmpeg(['-i', 'bad'], 'extracting poster', () => {
      const err = new Error('Command failed')
      err.status = 1
      err.stderr = Buffer.from(hugeStderr, 'utf8')
      throw err
    }),
    err => err.message.includes('TAIL_MARKER') && err.message.length < 700,
  )
})

test('attachMediaNetworkTracker handles diskCache=0, 304, 206/ETag, Server-Timing, and CDP timestamp slicing', () => {
  const cdp = new EventEmitter()
  const tracker = attachMediaNetworkTracker(cdp)
  const videoUrl = 'http://127.0.0.1:8787/api/community/channels/ch1/attachments/att1'
  const thumbUrl = `${videoUrl}/thumbnail`

  // Phase 1: 206 video + 200 thumbnail
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'r1',
    timestamp: 100.0,
    request: { url: videoUrl, method: 'GET', headers: { Range: 'bytes=0-1048575' } },
  })
  cdp.emit('Network.responseReceived', {
    requestId: 'r1',
    timestamp: 100.1,
    response: {
      status: 206,
      headers: { ETag: '"abc"', 'Content-Range': 'bytes 0-1048575/4000000', 'Server-Timing': 'd1;dur=12.4;desc="2 queries", total;dur=20' },
    },
  })
  cdp.emit('Network.dataReceived', { requestId: 'r1', timestamp: 100.2, encodedDataLength: 524_288, dataLength: 524_288 })
  cdp.emit('Network.loadingFinished', { requestId: 'r1', timestamp: 100.3, encodedDataLength: 1_048_576 })

  cdp.emit('Network.requestWillBeSent', {
    requestId: 'r2',
    timestamp: 100.05,
    request: { url: thumbUrl, method: 'GET', headers: {} },
  })
  cdp.emit('Network.responseReceived', {
    requestId: 'r2',
    timestamp: 100.15,
    response: { status: 200, headers: { 'Server-Timing': 'd1;dur=3.1;desc="1 query"' } },
  })
  cdp.emit('Network.loadingFinished', { requestId: 'r2', timestamp: 100.2, encodedDataLength: 20_480 })

  const phase1 = summarizeMediaRequests(tracker.snapshot(0))
  assert.equal(phase1.requestCount, 2)
  assert.equal(phase1.range206Count, 1)
  assert.equal(phase1.has206Etag, true)
  assert.equal(phase1.transferBytes, 1_048_576 + 20_480)
  assert.equal(phase1.thumbTransferKb, 20)
  assert.equal(phase1.videoTransferMb, 1)
  assert.equal(phase1.d1Queries, 3)
  assert.equal(phase1.d1Ms, 15.5)

  // Phase 2 mark at CDP timestamp 105.0: late Phase 1 event (100.5) must NOT leak into Phase 2!
  const mark2 = tracker.mark(105.0)
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'r-stale',
    timestamp: 100.5,
    request: { url: videoUrl, method: 'GET', headers: {} },
  })
  cdp.emit('Network.responseReceived', { requestId: 'r-stale', timestamp: 100.6, response: { status: 206, headers: {} } })
  cdp.emit('Network.loadingFinished', { requestId: 'r-stale', timestamp: 100.7, encodedDataLength: 99_999 })

  // Disk cache hit with large decoded dataLength and encodedDataLength=0 -> network transfer MUST be 0!
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'r3',
    timestamp: 105.1,
    request: { url: videoUrl, method: 'GET', headers: { Range: 'bytes=0-1048575' } },
  })
  cdp.emit('Network.requestServedFromCache', { requestId: 'r3', timestamp: 105.11 })
  cdp.emit('Network.responseReceived', {
    requestId: 'r3',
    timestamp: 105.12,
    response: { status: 206, fromDiskCache: true, headers: { ETag: '"abc"', 'Server-Timing': 'd1;dur=9.0;desc="2 queries"' } },
  })
  cdp.emit('Network.dataReceived', { requestId: 'r3', timestamp: 105.13, encodedDataLength: 0, dataLength: 1_048_576 })
  cdp.emit('Network.loadingFinished', { requestId: 'r3', timestamp: 105.14, encodedDataLength: 0 })

  // 304 Not Modified -> network revalidation, NOT a disk cache hit!
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'r4',
    timestamp: 105.2,
    request: { url: thumbUrl, method: 'GET', headers: {} },
  })
  cdp.emit('Network.responseReceived', {
    requestId: 'r4',
    timestamp: 105.25,
    response: { status: 304, fromDiskCache: false, headers: { 'Server-Timing': 'd1;dur=1.5;desc="1 query"' } },
  })
  cdp.emit('Network.loadingFinished', { requestId: 'r4', timestamp: 105.26, encodedDataLength: 0 })

  // Aborted non-cached request falls back to dataLength
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'r5',
    timestamp: 105.3,
    request: { url: videoUrl, method: 'GET', headers: {} },
  })
  cdp.emit('Network.responseReceived', { requestId: 'r5', timestamp: 105.31, response: { status: 206, headers: {} } })
  cdp.emit('Network.dataReceived', { requestId: 'r5', timestamp: 105.32, encodedDataLength: 0, dataLength: 4096 })
  cdp.emit('Network.loadingFailed', { requestId: 'r5', timestamp: 105.33, errorText: 'net::ERR_ABORTED' })

  const phase2 = summarizeMediaRequests(tracker.snapshot(mark2))
  assert.equal(phase2.requestCount, 3)
  assert.equal(phase2.diskCacheHitCount, 1)
  assert.equal(phase2.revalidated304Count, 1)
  assert.equal(phase2.transferBytes, 4096)
  assert.equal(phase2.d1Queries, 1)
  assert.equal(phase2.d1Ms, 1.5)
  tracker.detach()
})

test('summarizeSingleTrials, summarizeFeedTrials, formatVideoBenchMarkdown, and secret-leak checks work end-to-end', () => {
  const zeroWarm = {
    requestCount: 0,
    videoRequestCount: 0,
    range206Count: 0,
    has206Etag: null,
    diskCacheHitPct: 0,
    videoDiskCacheHitPct: 0,
    transferBytes: 0,
    transferMb: 0,
    videoTransferMb: 0,
    thumbTransferKb: 0,
    d1Queries: 0,
    d1Ms: 0,
  }
  assert.equal(computeWarmCachePct(zeroWarm), 100)
  assert.equal(computeWarmCachePct({ ...zeroWarm, requestCount: 2, diskCacheHitPct: 50 }), 50)

  const singleSummary = summarizeSingleTrials([
    {
      coldCoverPaintMs: 120,
      coldCoverMode: 'img-poster',
      coldPlayTtffMs: 420,
      coldPlayNet: { ...zeroWarm, requestCount: 2, range206Count: 1, has206Etag: true, transferMb: 0.5, d1Queries: 1 },
      seek50Ms: 310,
      warmCoverPaintMs: 35,
      warmCoverMode: 'img-poster',
      warmPlayTtffMs: 90,
      warmNet: zeroWarm,
    },
  ])
  const feedSummary = summarizeFeedTrials([
    {
      coverP50Ms: 110,
      coverMaxMs: 180,
      prePlayNet: { ...zeroWarm, requestCount: 5, thumbTransferKb: 95, transferMb: 0.09, d1Queries: 5 },
    },
  ])
  const report = {
    runId: 'video-bench-test',
    baseUrl: 'http://127.0.0.1:8787',
    uploadMode: 'modern',
    trials: 1,
    methodology: { cacheContext: 'ephemeral-browser-context (in-memory HTTP cache)' },
    totals: { pageErrors: 1 },
    pageErrors: [{ profile: 'asia-wifi', target: '4mb-faststart', trial: 1, message: 'boom' }],
    fixtures: {
      single: [{ filename: 'clip.mp4', sizeBytes: 4 * 1024 * 1024, faststart: true }],
      feed5: [{ filename: 'feed-1.mp4', sizeBytes: 4 * 1024 * 1024, faststart: false }],
    },
    results: { 'asia-wifi': { single: { '4mb-faststart': singleSummary }, feed5: feedSummary } },
  }
  const md = formatVideoBenchMarkdown(report)
  assert.match(md, /Page Errors\*\*: 1/)
  assert.match(md, /100\.0%/)
  assert.match(md, /1\/1/)
  assertNoSecretLeak(md, ['Vb!SuperSecretPassword123'], 'summary.md')
  assert.throws(
    () => assertNoSecretLeak(`${md} Vb!SuperSecretPassword123`, ['Vb!SuperSecretPassword123'], 'summary.md'),
    /Secret leak detected/,
  )
})

test('killProcessTree guards pid <= 1, uses POSIX process-group kill with fallback, and uses direct pid on win32', () => {
  const calls = []
  const stub = (pid, sig) => calls.push([pid, sig])

  for (const invalidPid of [0, 1, -10, NaN, null, undefined, 1.5]) {
    assert.equal(killProcessTree(invalidPid, 'SIGTERM', { killFn: stub, platform: 'darwin' }), false)
  }
  assert.deepEqual(calls, [])

  assert.equal(killProcessTree(4321, 'SIGTERM', { killFn: stub, platform: 'darwin' }), true)
  assert.deepEqual(calls, [[-4321, 'SIGTERM']])

  calls.length = 0
  const epermThenOk = (pid, sig) => {
    calls.push([pid, sig])
    if (pid < 0) {
      const err = new Error('EPERM')
      err.code = 'EPERM'
      throw err
    }
  }
  assert.equal(killProcessTree(4321, 'SIGKILL', { killFn: epermThenOk, platform: 'linux' }), true)
  assert.deepEqual(calls, [[-4321, 'SIGKILL'], [4321, 'SIGKILL']])

  calls.length = 0
  const esrch = (pid, sig) => {
    calls.push([pid, sig])
    const err = new Error('ESRCH')
    err.code = 'ESRCH'
    throw err
  }
  assert.equal(killProcessTree(4321, 'SIGTERM', { killFn: esrch, platform: 'linux' }), false)
  assert.deepEqual(calls, [[-4321, 'SIGTERM']])

  calls.length = 0
  assert.equal(killProcessTree(4321, 'SIGTERM', { killFn: stub, platform: 'win32' }), true)
  assert.deepEqual(calls, [[4321, 'SIGTERM']])
})
