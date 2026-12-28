import type { AnalyticsEventOutcome } from "@alook/shared/analytics"
import { relocateMp4MoovToFront } from "@alook/shared/mp4-faststart"
import { analyticsNowMs, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { renderCommunityThumbnail } from "@/lib/community-image-thumbnail"
import { resolveAttachmentPresentation, resolveMediaContentType } from "./attachment-presentation"
import { detachVideoElement } from "./video-telemetry"

const ISOBMFF_RE = /\.(?:mp4|mov|m4v)$/i
const DEFAULT_PREP_TIMEOUT_MS = 3_000

type FaststartStatus = "relocated" | "already_fast" | "not_applicable" | "error"
type ThumbPrepStatus = "ok" | "timeout" | "error" | "no_dom" | "cancelled"

export type VideoUploadPrepSurface = "web_upload" | "mobile_share_in"
type VideoUploadPrepTarget =
  | "relocated"
  | "relocated_no_thumb"
  | "already_fast"
  | "thumb_only"
  | "passthrough"

export type Mp4FaststartFn = (bytes: Uint8Array) => { bytes: Uint8Array; relocated: boolean }
export type CommunityVideoPreparation = { file: File; blob: Blob | null; width?: number; height?: number }

export function isVideoUploadFile(file: Pick<File, "name" | "type">): boolean {
  return resolveAttachmentPresentation(file.name, file.type).category === "video"
}

function resolvePrepTarget(faststart: FaststartStatus, hasThumb: boolean): VideoUploadPrepTarget {
  if (faststart === "relocated") return hasThumb ? "relocated" : "relocated_no_thumb"
  if (hasThumb) return faststart === "already_fast" ? "already_fast" : "thumb_only"
  return "passthrough"
}

function emitVideoUploadPrep(
  surface: VideoUploadPrepSurface,
  faststart: FaststartStatus,
  thumb: ThumbPrepStatus,
  startedAtMs: number,
): void {
  const [outcome, errorCode]: [AnalyticsEventOutcome, string | undefined] =
    thumb === "cancelled" ? ["cancelled", "aborted"]
    : thumb === "timeout" ? ["timeout", "thumb_timeout"]
    : faststart === "error" ? ["error", "faststart_failed"]
    : thumb === "error" ? ["error", "thumb_failed"]
    : ["ok", undefined]
  trackAnalyticsEvent({
    kind: "operation",
    name: "video.upload_prep",
    surface,
    target: resolvePrepTarget(faststart, thumb === "ok"),
    outcome,
    ...(errorCode ? { errorCode } : {}),
    durationMs: Math.max(0, analyticsNowMs() - startedAtMs),
  })
}

async function applyMp4Faststart(
  file: File,
  faststart: Mp4FaststartFn,
  signal?: AbortSignal,
): Promise<{ file: File; status: Exclude<FaststartStatus, "error"> }> {
  const mime = file.type.toLowerCase()
  if (!ISOBMFF_RE.test(file.name) && mime !== "video/mp4" && mime !== "video/quicktime") {
    return { file, status: "not_applicable" }
  }
  signal?.throwIfAborted()
  const result = faststart(new Uint8Array(await file.arrayBuffer()))
  signal?.throwIfAborted()
  if (!result.relocated) return { file, status: "already_fast" }
  const type = resolveMediaContentType(file.name, file.type) ?? file.type
  return {
    file: new File([result.bytes as BlobPart], file.name, { type, lastModified: file.lastModified }),
    status: "relocated",
  }
}

function loadVideoMetadataAndSeek(
  video: HTMLVideoElement,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<"ok" | "timeout" | "error"> {
  return new Promise<"ok" | "timeout" | "error">((resolve, reject) => {
    let settled = false
    const settle = (status: "ok" | "timeout" | "error", abortErr?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      Object.assign(video, { onloadedmetadata: null, onseeked: null, onerror: null })
      if (abortErr !== undefined) reject(abortErr)
      else resolve(status)
    }
    const onAbort = () =>
      settle("error", signal?.reason ?? new DOMException("Video preparation cancelled", "AbortError"))
    const timer = setTimeout(() => settle(video.readyState >= 2 ? "ok" : "timeout"), timeoutMs)
    signal?.addEventListener("abort", onAbort, { once: true })
    if (signal?.aborted) return onAbort()
    Object.assign(video, { muted: true, playsInline: true, preload: "auto" })
    video.onloadedmetadata = () => {
      video.onloadedmetadata = null
      if (video.videoWidth <= 0 || video.videoHeight <= 0) return settle("error")
      video.currentTime = Number.isFinite(video.duration) && video.duration > 0 ? Math.min(0.1, video.duration / 2) : 0.1
    }
    video.onseeked = () => settle("ok")
    video.onerror = () => settle("error")
    video.src = url
  })
}

export async function prepareCommunityVideo(
  file: File,
  signal?: AbortSignal,
  options?: { faststart?: Mp4FaststartFn; timeoutMs?: number; surface?: VideoUploadPrepSurface },
): Promise<CommunityVideoPreparation | null> {
  if (!isVideoUploadFile(file)) return null
  const startedAtMs = analyticsNowMs()
  const surface = options?.surface ?? "web_upload"
  let preparedFile = file
  let faststartStatus: FaststartStatus = "not_applicable"
  try {
    const res = await applyMp4Faststart(file, options?.faststart ?? relocateMp4MoovToFront, signal)
    preparedFile = res.file
    faststartStatus = res.status
  } catch (error) {
    if (signal?.aborted) {
      emitVideoUploadPrep(surface, faststartStatus, "cancelled", startedAtMs)
      throw error
    }
    faststartStatus = "error"
  }
  if (typeof document === "undefined" || typeof URL?.createObjectURL !== "function") {
    emitVideoUploadPrep(surface, faststartStatus, "no_dom", startedAtMs)
    return { file: preparedFile, blob: null }
  }
  const objectUrl = URL.createObjectURL(preparedFile)
  const video = document.createElement("video")
  try {
    const seekStatus = await loadVideoMetadataAndSeek(
      video,
      objectUrl,
      options?.timeoutMs ?? DEFAULT_PREP_TIMEOUT_MS,
      signal,
    )
    if (video.videoWidth <= 0 || video.videoHeight <= 0) {
      emitVideoUploadPrep(surface, faststartStatus, seekStatus === "timeout" ? "timeout" : "error", startedAtMs)
      return { file: preparedFile, blob: null }
    }
    const blob = seekStatus === "ok"
      ? await renderCommunityThumbnail(video.videoWidth, video.videoHeight, (w, h) => {
          const canvas = Object.assign(document.createElement("canvas"), { width: w, height: h })
          const ctx = canvas.getContext("2d")
          if (!ctx) return null
          ctx.drawImage(video, 0, 0, w, h)
          return (quality) => new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality))
        }, signal)
      : null
    signal?.throwIfAborted()
    const thumbStatus: ThumbPrepStatus = blob ? "ok" : seekStatus === "timeout" ? "timeout" : "error"
    emitVideoUploadPrep(surface, faststartStatus, thumbStatus, startedAtMs)
    return { file: preparedFile, blob, width: video.videoWidth, height: video.videoHeight }
  } catch (error) {
    if (signal?.aborted) {
      emitVideoUploadPrep(surface, faststartStatus, "cancelled", startedAtMs)
      throw error
    }
    emitVideoUploadPrep(surface, faststartStatus, "error", startedAtMs)
    return { file: preparedFile, blob: null }
  } finally {
    detachVideoElement(video)
    URL.revokeObjectURL(objectUrl)
  }
}
