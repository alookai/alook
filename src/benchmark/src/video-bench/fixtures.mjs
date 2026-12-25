import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { relocateMp4MoovToFront } from '@alook/shared/mp4-faststart'

const FFMPEG_TIMEOUT_MS = 120_000
const MAX_TOP_LEVEL_BOXES = 512
const TWO_POW_32 = 4294967296

export const VIDEO_FIXTURE_SPECS = [
  {
    id: '4mb-faststart', filename: 'clip-4mb-faststart.mp4', contentType: 'application/octet-stream',
    width: 1280, height: 720, durationSec: 12, bitrateKbps: 2650, faststart: true, seedOffset: 0,
  },
  {
    id: '4mb-nonfaststart', filename: 'clip-4mb-nonfaststart.mp4', contentType: 'application/octet-stream',
    width: 1280, height: 720, durationSec: 12, bitrateKbps: 2650, faststart: false, seedOffset: 1,
  },
  {
    id: '15mb-nonfaststart', filename: 'clip-15mb-nonfaststart.mp4', contentType: 'application/octet-stream',
    width: 1920, height: 1080, durationSec: 20, bitrateKbps: 6000, faststart: false, seedOffset: 2,
  },
]

export const FEED_5_FIXTURE_SPECS = Array.from({ length: 5 }, (_, idx) => ({
  id: `feed-video-${idx + 1}`, filename: `feed-video-${idx + 1}.mp4`, contentType: 'application/octet-stream',
  width: 1280, height: 720, durationSec: 11, bitrateKbps: 2900, faststart: false, seedOffset: 10 + idx,
}))

export function runFfmpeg(args, label, execFn = execFileSync) {
  try {
    execFn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: FFMPEG_TIMEOUT_MS })
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(`ffmpeg binary not found in PATH while ${label}; install ffmpeg first`)
    }
    const stderr = Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf8') : String(err?.stderr ?? '')
    const detail = stderr.trim().slice(-600) || err?.message || `exit status ${err?.status ?? 'unknown'}`
    throw new Error(`ffmpeg failed while ${label}: ${detail}`)
  }
}

export function inspectMp4Bytes(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const sizeBytes = buf.byteLength
  const invalid = {
    sizeBytes, validMp4: false, fragmented: false, hasFtyp: false, moovOffset: null, mdatOffset: null, faststart: false,
  }
  if (sizeBytes < 8) return invalid

  const view = new DataView(buf.buffer, buf.byteOffset, sizeBytes)
  const boxes = []
  let offset = 0
  while (offset < sizeBytes) {
    if (boxes.length >= MAX_TOP_LEVEL_BOXES || offset + 8 > sizeBytes) return invalid
    const rawSize = view.getUint32(offset, false)
    const type = String.fromCharCode(buf[offset + 4], buf[offset + 5], buf[offset + 6], buf[offset + 7])
    let size = rawSize
    let extendsToEof = false
    if (rawSize === 1) {
      if (offset + 16 > sizeBytes) return invalid
      size = view.getUint32(offset + 8, false) * TWO_POW_32 + view.getUint32(offset + 12, false)
      if (!Number.isSafeInteger(size) || size < 16 || offset + size > sizeBytes) return invalid
    } else if (rawSize === 0) {
      size = sizeBytes - offset
      extendsToEof = true
    } else if (rawSize < 8 || offset + rawSize > sizeBytes) {
      return invalid
    }
    boxes.push({ type, offset })
    offset += size
    if (extendsToEof) break
  }
  if (offset !== sizeBytes || boxes.length === 0) return invalid

  const hasFtyp = boxes[0].type === 'ftyp'
  const moov = boxes.find(b => b.type === 'moov')
  const mdat = boxes.find(b => b.type === 'mdat')
  const fragmented = boxes.some(b => b.type === 'moof')
  const validMp4 = hasFtyp && Boolean(moov) && Boolean(mdat)
  return {
    sizeBytes,
    validMp4,
    fragmented,
    hasFtyp,
    moovOffset: moov ? moov.offset : null,
    mdatOffset: mdat ? mdat.offset : null,
    faststart: validMp4 && !fragmented && moov.offset < mdat.offset,
  }
}

export function inspectMp4Layout(filePath) {
  return inspectMp4Bytes(new Uint8Array(readFileSync(filePath)))
}

function generateSingleMp4(outDir, spec) {
  const filePath = resolve(outDir, spec.filename)
  const rate = `${spec.bitrateKbps}k`
  const maxrate = `${Math.round(spec.bitrateKbps * 1.1)}k`
  const bufsize = `${Math.round(spec.bitrateKbps * 1.5)}k`
  const vf = `hue=h=${(spec.seedOffset * 47) % 360},noise=alls=40:allf=t+u,format=yuv420p`
  runFfmpeg(
    [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `testsrc2=size=${spec.width}x${spec.height}:rate=30:duration=${spec.durationSec}`,
      '-f', 'lavfi', '-i', `sine=frequency=${440 + spec.seedOffset * 37}:duration=${spec.durationSec}:sample_rate=44100`,
      '-vf', vf, '-c:v', 'libx264', '-profile:v', 'baseline', '-level', '3.1', '-preset', 'ultrafast',
      '-b:v', rate, '-minrate', rate, '-maxrate', maxrate, '-bufsize', bufsize, '-g', '60', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', ...(spec.faststart ? ['-movflags', '+faststart'] : []), '-shortest', filePath,
    ],
    `generating fixture ${spec.filename}`,
  )
  const layout = inspectMp4Layout(filePath)
  if (!layout.validMp4 || layout.faststart !== spec.faststart) {
    throw new Error(`Fixture ${spec.filename} layout mismatch: valid=${layout.validMp4}, faststart=${layout.faststart}`)
  }
  return { ...spec, filePath, layout }
}

export function generateVideoFixtures(outDir) {
  mkdirSync(outDir, { recursive: true })
  return {
    single: VIDEO_FIXTURE_SPECS.map(spec => generateSingleMp4(outDir, spec)),
    feed5: FEED_5_FIXTURE_SPECS.map(spec => generateSingleMp4(outDir, spec)),
  }
}

export function prepareModernUploadPayload(fixture, outDir) {
  const relocated = relocateMp4MoovToFront(new Uint8Array(readFileSync(fixture.filePath)))
  if (!fixture.faststart && !relocated.relocated) {
    throw new Error(`Expected relocateMp4MoovToFront to relocate non-faststart fixture ${fixture.filename}`)
  }
  const preparedLayout = inspectMp4Bytes(relocated.bytes)
  if (!preparedLayout.faststart) {
    throw new Error(`Prepared modern payload for ${fixture.filename} is not faststart`)
  }
  const posterPath = resolve(outDir, `${fixture.id}-poster.jpg`)
  runFfmpeg(
    [
      '-hide_banner', '-loglevel', 'error', '-y', '-ss', '0.1', '-i', fixture.filePath, '-frames:v', '1',
      '-vf', "scale='min(720,iw)':'min(720,ih)':force_original_aspect_ratio=decrease", '-q:v', '5', posterPath,
    ],
    `extracting poster for ${fixture.filename}`,
  )
  return {
    bytes: relocated.bytes,
    relocated: relocated.relocated,
    contentType: 'video/mp4',
    posterBytes: readFileSync(posterPath),
    posterContentType: 'image/jpeg',
    width: fixture.width,
    height: fixture.height,
    preparedLayout,
  }
}
