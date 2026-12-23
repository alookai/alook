import { round2 } from './stats.mjs'

function nonNegativeFinite(value) {
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? num : 0
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min
  if (value < min) return min
  if (value > max) return max
  return value
}

export function computeLoafPhaseBreakdown(entry) {
  const rawStart = Number(entry?.startTime)
  const rawDur = Number(entry?.duration)
  const valid = Number.isFinite(rawStart) && rawStart >= 0 && Number.isFinite(rawDur) && rawDur >= 0

  const startTime = valid ? rawStart : nonNegativeFinite(entry?.startTime)
  const duration = valid ? rawDur : nonNegativeFinite(entry?.duration)
  const blockingDuration = nonNegativeFinite(entry?.blockingDuration)
  const renderStart = nonNegativeFinite(entry?.renderStart)
  const styleAndLayoutStart = nonNegativeFinite(entry?.styleAndLayoutStart)
  const firstUIEventTimestamp = nonNegativeFinite(entry?.firstUIEventTimestamp)
  const frameEnd = startTime + duration

  const hasRender = valid && renderStart > 0 && renderStart >= startTime && renderStart <= frameEnd
  let scriptMs = 0
  let preLayoutRenderMs = 0
  let styleAndLayoutMs = 0
  let renderTotalMs = 0

  if (valid) {
    if (hasRender) {
      scriptMs = clamp(renderStart - startTime, 0, duration)
      renderTotalMs = clamp(frameEnd - renderStart, 0, duration)
      const hasStyleAndLayout = (
        styleAndLayoutStart > 0
        && styleAndLayoutStart >= renderStart
        && styleAndLayoutStart <= frameEnd
      )
      if (hasStyleAndLayout) {
        preLayoutRenderMs = clamp(styleAndLayoutStart - renderStart, 0, renderTotalMs)
        styleAndLayoutMs = clamp(frameEnd - styleAndLayoutStart, 0, renderTotalMs)
      } else {
        preLayoutRenderMs = renderTotalMs
        styleAndLayoutMs = 0
      }
    } else {
      scriptMs = duration
    }
  }

  let forcedStyleAndLayoutMs = 0
  if (Array.isArray(entry?.scripts)) {
    for (const s of entry.scripts) {
      forcedStyleAndLayoutMs += nonNegativeFinite(s?.forcedStyleAndLayoutDuration)
    }
  }

  return {
    valid,
    startTime: round2(startTime),
    duration: round2(duration),
    blockingDuration: round2(blockingDuration),
    renderStart: round2(renderStart),
    styleAndLayoutStart: round2(styleAndLayoutStart),
    firstUIEventTimestamp: round2(firstUIEventTimestamp),
    hasRender,
    scriptMs,
    preLayoutRenderMs,
    styleAndLayoutMs,
    renderTotalMs,
    forcedStyleAndLayoutMs,
  }
}
