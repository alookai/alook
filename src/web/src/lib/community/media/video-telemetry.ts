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
  replay = false,
): void {
  const triggered = useRef(false)
  const replayedVideo = useRef<HTMLVideoElement | null>(null)
  const latest = useRef(onAutoPlay)
  useLayoutEffect(() => { latest.current = onAutoPlay }, [onAutoPlay])
  useLayoutEffect(() => {
    if (!video) return
    if (autoPlay && !triggered.current) {
      triggered.current = true
      latest.current(video, playStartMs ?? analyticsNowMs())
    } else if (replay && video.isConnected && replayedVideo.current !== video) {
      replayedVideo.current = video
      latest.current(video, playStartMs ?? analyticsNowMs())
    }
  }, [autoPlay, playStartMs, replay, video])
}

export function resetVideoProbeQueueForTests(): void {
  activeProbes = 0
  probeWaiters.clear()
}

export function useVideoProbeGate(element: HTMLElement | null, needed: boolean, timeoutMs = LEGACY_PROBE_TIMEOUT_MS): boolean {
  const [granted, setGranted] = useState(false)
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

export function measurePosterPaint(src: string, fallbackStartMs: number): { target: "cold" | "warm"; durationMs: number } {
  const entry = globalThis.performance?.getEntriesByName?.(src, "resource").at(-1) as PerformanceResourceTiming | undefined
  if (entry && entry.duration > 0) {
    return { target: entry.transferSize === 0 && entry.decodedBodySize > 0 ? "warm" : "cold", durationMs: entry.duration }
  }
  const durationMs = Math.max(0, analyticsNowMs() - fallbackStartMs)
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
