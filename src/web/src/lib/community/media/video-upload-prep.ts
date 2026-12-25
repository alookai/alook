import { relocateMp4MoovToFront } from "@alook/shared/mp4-faststart"
import { renderCommunityThumbnail } from "@/lib/community-image-thumbnail"
import { resolveAttachmentPresentation, resolveMediaContentType } from "./attachment-presentation"
import { detachVideoElement } from "./video-telemetry"

const ISOBMFF_RE = /\.(?:mp4|mov|m4v)$/i
const DEFAULT_PREP_TIMEOUT_MS = 3_000

export type Mp4FaststartFn = (bytes: Uint8Array) => { bytes: Uint8Array; relocated: boolean }
export type CommunityVideoPreparation = { file: File; blob: Blob | null; width?: number; height?: number }

export function isVideoUploadFile(file: Pick<File, "name" | "type">): boolean {
  return resolveAttachmentPresentation(file.name, file.type).category === "video"
}

async function applyMp4Faststart(file: File, faststart: Mp4FaststartFn, signal?: AbortSignal): Promise<File> {
  const mime = file.type.toLowerCase()
  if (!ISOBMFF_RE.test(file.name) && mime !== "video/mp4" && mime !== "video/quicktime") return file
  signal?.throwIfAborted()
  const result = faststart(new Uint8Array(await file.arrayBuffer()))
  signal?.throwIfAborted()
  if (!result.relocated) return file
  const type = resolveMediaContentType(file.name, file.type) ?? file.type
  return new File([result.bytes as BlobPart], file.name, { type, lastModified: file.lastModified })
}

function loadVideoMetadataAndSeek(video: HTMLVideoElement, url: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    let settled = false
    const settle = (hasFrame: boolean, abortErr?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      Object.assign(video, { onloadedmetadata: null, onseeked: null, onerror: null })
      if (abortErr !== undefined) reject(abortErr)
      else resolve(hasFrame)
    }
    const onAbort = () => settle(false, signal?.reason ?? new DOMException("Video preparation cancelled", "AbortError"))
    const timer = setTimeout(() => settle(video.readyState >= 2), timeoutMs)
    signal?.addEventListener("abort", onAbort, { once: true })
    if (signal?.aborted) return onAbort()
    Object.assign(video, { muted: true, playsInline: true, preload: "auto" })
    video.onloadedmetadata = () => {
      video.onloadedmetadata = null
      if (video.videoWidth <= 0 || video.videoHeight <= 0) return settle(false)
      video.currentTime = Number.isFinite(video.duration) && video.duration > 0 ? Math.min(0.1, video.duration / 2) : 0.1
    }
    video.onseeked = () => settle(true)
    video.onerror = () => settle(false)
    video.src = url
  })
}

export async function prepareCommunityVideo(
  file: File,
  signal?: AbortSignal,
  options?: { faststart?: Mp4FaststartFn; timeoutMs?: number },
): Promise<CommunityVideoPreparation | null> {
  if (!isVideoUploadFile(file)) return null
  let preparedFile = file
  try { preparedFile = await applyMp4Faststart(file, options?.faststart ?? relocateMp4MoovToFront, signal) }
  catch (error) { if (signal?.aborted) throw error }
  if (typeof document === "undefined" || typeof URL?.createObjectURL !== "function") return { file: preparedFile, blob: null }
  const objectUrl = URL.createObjectURL(preparedFile)
  const video = document.createElement("video")
  try {
    const hasFrame = await loadVideoMetadataAndSeek(video, objectUrl, options?.timeoutMs ?? DEFAULT_PREP_TIMEOUT_MS, signal)
    if (video.videoWidth <= 0 || video.videoHeight <= 0) return { file: preparedFile, blob: null }
    const blob = hasFrame
      ? await renderCommunityThumbnail(video.videoWidth, video.videoHeight, (w, h) => {
          const canvas = Object.assign(document.createElement("canvas"), { width: w, height: h })
          const ctx = canvas.getContext("2d")
          if (!ctx) return null
          ctx.drawImage(video, 0, 0, w, h)
          return (quality) => new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality))
        }, signal)
      : null
    return { file: preparedFile, blob, width: video.videoWidth, height: video.videoHeight }
  } catch (error) {
    if (signal?.aborted) throw error
    return { file: preparedFile, blob: null }
  } finally {
    detachVideoElement(video)
    URL.revokeObjectURL(objectUrl)
  }
}
