import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { relocateMp4MoovToFront } from '@alook/shared/mp4-faststart'

export const VIDEO_FIXTURE_SPECS = [
  {
    id: '4mb-faststart',
    filename: 'clip-4mb-faststart.mp4',
    contentType: 'application/octet-stream',
    width: 1280,
    height: 720,
    durationSec: 12,
    bitrateKbps: 2650,
    faststart: true,
    seedOffset: 0,
  },
  {
    id: '4mb-nonfaststart',
    filename: 'clip-4mb-nonfaststart.mp4',
    contentType: 'application/octet-stream',
    width: 1280,
    height: 720,
    durationSec: 12,
    bitrateKbps: 2650,
    faststart: false,
    seedOffset: 1,
  },
  {
    id: '15mb-nonfaststart',
    filename: 'clip-15mb-nonfaststart.mp4',
    contentType: 'application/octet-stream',
    width: 1920,
    height: 1080,
    durationSec: 20,
    bitrateKbps: 6000,
    faststart: false,
    seedOffset: 2,
  },
]

export const FEED_5_FIXTURE_SPECS = Array.from({ length: 5 }, (_, idx) => ({
  id: `feed-video-${idx + 1}`,
  filename: `feed-video-${idx + 1}.mp4`,
  contentType: 'application/octet-stream',
  width: 1280,
  height: 720,
  durationSec: 11,
  bitrateKbps: 2900,
  faststart: false,
  seedOffset: 10 + idx,
}))

export function inspectMp4Layout(filePath) {
  const bytes = new Uint8Array(readFileSync(filePath))
  const check = relocateMp4MoovToFront(bytes)
  return {
    sizeBytes: statSync(filePath).size,
    faststart: !check.relocated,
  }
}

function generateSingleMp4(outDir, spec) {
  const filePath = resolve(outDir, spec.filename)
  const rate = `${spec.bitrateKbps}k`
  const maxrate = `${Math.round(spec.bitrateKbps * 1.1)}k`
  const bufsize = `${Math.round(spec.bitrateKbps * 1.5)}k`
  const freq = 440 + spec.seedOffset * 37
  const hueDeg = (spec.seedOffset * 47) % 360
  // Use fast SIMD filters (hue + temporal noise) so H.264 hits target bitrate & non-black frames quickly.
  const vf = `hue=h=${hueDeg},noise=alls=40:allf=t+u,format=yuv420p`
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-f', 'lavfi',
    '-i', `testsrc2=size=${spec.width}x${spec.height}:rate=30:duration=${spec.durationSec}`,
    '-f', 'lavfi',
    '-i', `sine=frequency=${freq}:duration=${spec.durationSec}:sample_rate=44100`,
    '-vf', vf,
    '-c:v', 'libx264',
    '-profile:v', 'baseline',
    '-level', '3.1',
    '-preset', 'ultrafast',
    '-b:v', rate,
    '-minrate', rate,
    '-maxrate', maxrate,
    '-bufsize', bufsize,
    '-g', '60',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    ...(spec.faststart ? ['-movflags', '+faststart'] : []),
    '-shortest',
    filePath,
  ]
  execFileSync('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })
  const layout = inspectMp4Layout(filePath)
  if (layout.faststart !== spec.faststart) {
    throw new Error(`Fixture ${spec.filename} faststart mismatch: expected ${spec.faststart}, got ${layout.faststart}`)
  }
  return { ...spec, filePath, layout }
}

export function generateVideoFixtures(outDir) {
  mkdirSync(outDir, { recursive: true })
  const single = VIDEO_FIXTURE_SPECS.map(spec => generateSingleMp4(outDir, spec))
  const feed5 = FEED_5_FIXTURE_SPECS.map(spec => generateSingleMp4(outDir, spec))
  return { single, feed5 }
}

export function prepareModernUploadPayload(fixture, outDir) {
  const raw = new Uint8Array(readFileSync(fixture.filePath))
  const relocated = relocateMp4MoovToFront(raw)
  const posterPath = resolve(outDir, `${fixture.id}-poster.jpg`)
  execFileSync(
    'ffmpeg',
    [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', '0.1', '-i', fixture.filePath, '-frames:v', '1',
      '-vf', "scale='min(720,iw)':'min(720,ih)':force_original_aspect_ratio=decrease",
      '-q:v', '5', posterPath,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  const posterBytes = readFileSync(posterPath)
  return {
    bytes: relocated.bytes,
    relocated: relocated.relocated,
    contentType: 'video/mp4',
    posterBytes,
    posterContentType: 'image/jpeg',
    width: fixture.width,
    height: fixture.height,
    preparedLayout: {
      sizeBytes: relocated.bytes.byteLength,
      faststart: !relocateMp4MoovToFront(relocated.bytes).relocated,
    },
  }
}
