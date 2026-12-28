"use client"

import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { analyticsNowMs, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { reportClientError } from "@/lib/client-errors"

const MAX_CONCURRENT_LEGACY_PROBES = 4
const LEGACY_PROBE_TIMEOUT_MS = 10_000
const MEDIA_ERROR_CODES = [
  "media_err_unknown", "media_err_aborted", "media_err_network", "media_err_decode", "media_err_src_not_supported",
] as const

let activeProbes = 0
const probeWaiters = new Set<() => void>()

export function detachVideoElement(media: HTMLVideoElement): void {
  media.pause()
  media.removeAttribute("src")
  media.load()
}

export function useVideoAutoPlay(
  video: HTMLVideoElement | null,
  autoPlay: boolean,
  playStartMs: number | undefined,
  onAutoPlay: (media: HTMLVideoElement, startedAt: number) => void,
): void {
  const triggered = useRef(false)
  const latest = useRef(onAutoPlay)
  useLayoutEffect(() => { latest.current = onAutoPlay }, [onAutoPlay])
  useLayoutEffect(() => {
    if (!video || !autoPlay || triggered.current) return
    triggered.current = true
    latest.current(video, playStartMs ?? analyticsNowMs())
  }, [autoPlay, playStartMs, video])
}

export function resetVideoProbeQueueForTests(): void {
  activeProbes = 0
  probeWaiters.clear()
}

export function useVideoProbeGate(
  element: HTMLElement | null,
  needed: boolean,
  timeoutMs = LEGACY_PROBE_TIMEOUT_MS,
  onGrant?: (grantedAtMs: number) => void,
): boolean {
  const [granted, setGranted] = useState(false)
  const latestOnGrant = useRef(onGrant)
  useLayoutEffect(() => { latestOnGrant.current = onGrant }, [onGrant])
  useEffect(() => {
    if (!needed || !element) return
    let active = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const release = () => {
      clearTimeout(timer)
      if (probeWaiters.delete(grant) || !active) return
      active = false
      activeProbes = Math.max(0, activeProbes - 1)
      const next = probeWaiters.values().next().value
      if (next) {
        probeWaiters.delete(next)
        next()
      }
    }
    const grant = () => {
      active = true
      activeProbes += 1
      latestOnGrant.current?.(analyticsNowMs())
      setGranted(true)
      timer = setTimeout(() => {
        setGranted(false)
        release()
      }, timeoutMs)
    }
    const enqueue = () => (activeProbes < MAX_CONCURRENT_LEGACY_PROBES ? grant() : void probeWaiters.add(grant))
    let io: IntersectionObserver | undefined
    if (typeof IntersectionObserver === "undefined") enqueue()
    else {
      io = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        io?.disconnect()
        enqueue()
      }, { rootMargin: "100px" })
      io.observe(element)
    }
    return () => {
      io?.disconnect()
      release()
      setGranted(false)
    }
  }, [element, needed, timeoutMs])
  return needed && granted
}

export const videoMediaErrorCode = (media: HTMLVideoElement | null): string =>
  MEDIA_ERROR_CODES[media?.error?.code ?? 0] ?? "media_err_unknown"

const RESOURCE_TIMING_CLOCK_EPSILON_MS = 50

export interface PosterTimingSnapshot {
  loadStartMs: number
  visibleAtMs: number | null
  wasOffscreen: boolean
}

export function useLazyPosterTiming(
  element: HTMLElement | null,
  src: string | undefined,
): () => PosterTimingSnapshot {
  const [initialStart] = useState(analyticsNowMs)
  const stateRef = useRef({
    src,
    loadStartMs: initialStart,
    visibleAtMs: null as number | null,
    wasOffscreen: false,
    visible: false,
  })

  useLayoutEffect(() => {
    const state = stateRef.current
    if (state.src === src) return
    const now = analyticsNowMs()
    state.src = src
    state.loadStartMs = now
    state.visibleAtMs = state.visible ? now : null
    state.wasOffscreen = !state.visible && state.wasOffscreen
  }, [src])

  useEffect(() => {
    if (!element || !src || typeof IntersectionObserver === "undefined") return
    const state = stateRef.current
    const io = new IntersectionObserver((entries) => {
      const nowVisible = entries.some((entry) => entry.isIntersecting)
      state.visible = nowVisible
      if (nowVisible) {
        state.visibleAtMs ??= analyticsNowMs()
      } else if (state.visibleAtMs === null) {
        state.wasOffscreen = true
      }
    }, { rootMargin: "200px" })
    io.observe(element)
    return () => io.disconnect()
  }, [element, src])

  return () => ({
    loadStartMs: stateRef.current.loadStartMs,
    visibleAtMs: stateRef.current.visibleAtMs,
    wasOffscreen: stateRef.current.wasOffscreen,
  })
}

export function resolvePosterStartMs(
  fallbackStartMs: number,
  opts?: { visibleAtMs?: number | null; wasOffscreen?: boolean },
): number | undefined {
  if (opts?.visibleAtMs != null) return Math.max(fallbackStartMs, opts.visibleAtMs)
  return opts?.wasOffscreen ? undefined : fallbackStartMs
}

function findPosterResourceEntries(src: string): PerformanceResourceTiming[] {
  const getByName = globalThis.performance?.getEntriesByName
  if (typeof getByName !== "function" || !src) return []
  const direct = getByName.call(globalThis.performance, src, "resource") as PerformanceResourceTiming[]
  if (direct.length > 0) return direct
  try {
    const base = globalThis.document?.baseURI || globalThis.location?.href
    if (base) {
      const resolved = new URL(src, base).href
      if (resolved !== src) {
        return getByName.call(globalThis.performance, resolved, "resource") as PerformanceResourceTiming[]
      }
    }
  } catch {}
  return []
}

export function measurePosterPaint(
  src: string,
  fallbackStartMs: number,
  opts?: { visibleAtMs?: number | null; wasOffscreen?: boolean },
): { target: "cold" | "warm"; durationMs: number } | null {
  const hasPerfClock = typeof globalThis.performance?.now === "function"
  const entry = hasPerfClock ? findPosterResourceEntries(src).at(-1) : undefined
  const hasTimingEntry = Boolean(entry && Number.isFinite(entry.duration) && entry.duration >= 0)
  const startTime = hasTimingEntry ? entry!.startTime : Number.NaN
  const isFreshEntry =
    hasTimingEntry
    && Number.isFinite(startTime)
    && startTime >= fallbackStartMs - RESOURCE_TIMING_CLOCK_EPSILON_MS

  if (isFreshEntry) {
    const isWarm = entry!.transferSize === 0 && (entry!.decodedBodySize > 0 || entry!.duration === 0)
    return { target: isWarm ? "warm" : "cold", durationMs: entry!.duration }
  }

  const effectiveStart = resolvePosterStartMs(fallbackStartMs, opts)
  if (hasTimingEntry) {
    return {
      target: "warm",
      durationMs: effectiveStart === undefined ? 0 : Math.max(0, analyticsNowMs() - effectiveStart),
    }
  }

  if (effectiveStart === undefined) return null
  const durationMs = Math.max(0, analyticsNowMs() - effectiveStart)
  return { target: durationMs < 25 ? "warm" : "cold", durationMs }
}

export function trackVideoOp(
  name: "video.poster_paint" | "video.play_ttff" | "video.seek" | "video.playback",
  surface: "server_thumb" | "idb_cache" | "client_probe" | "poster_card" | "inline_player" | "player",
  target: "cold" | "warm" | "scrub" | "inline" | "dialog",
  outcome: "ok" | "error",
  opts?: { startedAtMs?: number; durationMs?: number; errorCode?: string },
): void {
  const durationMs = opts?.durationMs
    ?? (opts?.startedAtMs !== undefined ? Math.max(0, analyticsNowMs() - opts.startedAtMs) : undefined)
  trackAnalyticsEvent({
    kind: "operation", name, surface, target, outcome,
    ...(opts?.errorCode ? { errorCode: opts.errorCode } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  })
  if (name === "video.playback" && outcome === "error") {
    const code = opts?.errorCode ?? "media_err_unknown"
    reportClientError(`Video playback failed (${code})`, {
      kind: "ui_load_failed", boundary: target === "dialog" ? "video_player_dialog" : "video_player", code,
    })
  }
}

export function observeVideoFirstFrame(media: HTMLVideoElement, onFirstFrame: () => void): () => void {
  let done = false
  let frameId: number | null = null
  const typed = media as HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: () => void) => number
    cancelVideoFrameCallback?: (id: number) => void
  }
  const cleanup = () => {
    media.removeEventListener("playing", finish)
    if (frameId !== null) try { typed.cancelVideoFrameCallback?.(frameId) } catch {}
    frameId = null
  }
  const finish = () => {
    if (done) return
    done = true
    cleanup()
    onFirstFrame()
  }
  try { frameId = typed.requestVideoFrameCallback?.(finish) ?? null } catch {}
  media.addEventListener("playing", finish, { once: true })
  return cleanup
}
