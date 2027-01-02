"use client"
import type { AlookUploadProgressHooks } from "@alook/sdk/transport"
import { measureAnalyticsOperation, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import {
  buildAttachmentUploadFormData, isVideoThumbnailRejectError,
  type UploadFileArgs, type UploadFileResult, type UploadTarget,
} from "@/lib/community/media/attachment-upload"
import { ApiError, isAbortError } from "@/lib/errors"
import { triggerActiveUserWsNetworkProbe } from "@/lib/ws-network-probe-bridge"

import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"

import { useCallback } from "react"

import { webSdk } from "@/lib/alook-sdk"
import { useCommunityMutationOrigin } from "../community-origin"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { runWithUploadConcurrency } from "@/lib/community/messages/message-send-intent"
import type { SendAttachment } from "@/lib/community/models/message"
import { runWithAutoReloadBlocker } from "@/lib/service-worker/auto-reload-guard"

const ATTACHMENT_UPLOAD_BASE_TIMEOUT_MS = 30_000
const ATTACHMENT_UPLOAD_MAX_TIMEOUT_MS = 180_000
const ATTACHMENT_UPLOAD_TIMEOUT_BYTES_STEP = 256 * 1024
const ATTACHMENT_UPLOAD_TIMEOUT_STEP_MS = 1_000
const ATTACHMENT_UPLOAD_STALL_TIMEOUT_MS = 10_000
const ATTACHMENT_UPLOAD_RESPONSE_TIMEOUT_MS = 12_000
const ATTACHMENT_UPLOAD_SMALL_TIMEOUT_RETRY_MAX_BYTES = 10 * 1024 * 1024
const ATTACHMENT_UPLOAD_RETRY_BACKOFF_MS = 350
const ATTACHMENT_UPLOAD_MAX_RETRIES = 1

type UploadTimeoutReason = "upload_stall" | "upload_response_timeout" | "upload_budget_timeout"

type TaggedUploadTimeoutError = DOMException & {
  uploadTimeoutReason: UploadTimeoutReason
}

function createUploadTimeoutError(reason: UploadTimeoutReason): TaggedUploadTimeoutError {
  const message = reason === "upload_stall"
    ? "Attachment upload stalled"
    : reason === "upload_response_timeout"
      ? "Attachment upload response timed out"
      : "Attachment upload timed out"
  const error = new DOMException(message, "TimeoutError") as TaggedUploadTimeoutError
  error.uploadTimeoutReason = reason
  return error
}

function resolveUploadAnalyticsErrorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "uploadTimeoutReason" in error) {
    const reason = (error as { uploadTimeoutReason?: unknown }).uploadTimeoutReason
    if (typeof reason === "string") return reason
  }
  if (error instanceof ApiError && error.status === 0) {
    return error.kind === "timeout" ? "upload_budget_timeout" : "network_error"
  }
  return undefined
}

function computeUploadTimeoutMs(payloadSizeBytes: number): number {
  const safeBytes = Math.max(0, payloadSizeBytes)
  return Math.min(
    ATTACHMENT_UPLOAD_MAX_TIMEOUT_MS,
    ATTACHMENT_UPLOAD_BASE_TIMEOUT_MS
      + Math.ceil(safeBytes / ATTACHMENT_UPLOAD_TIMEOUT_BYTES_STEP) * ATTACHMENT_UPLOAD_TIMEOUT_STEP_MS,
  )
}

function isRetryableUploadError(error: unknown, payloadSizeBytes: number): boolean {
  if (isAbortError(error)) return false
  if (error && typeof error === "object" && "name" in error && error.name === "TimeoutError") {
    return payloadSizeBytes <= ATTACHMENT_UPLOAD_SMALL_TIMEOUT_RETRY_MAX_BYTES
  }
  if (error instanceof ApiError) return error.status === 0
  return false
}

function sleepWithSignal(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function runUploadAttemptWithTimeout<T>(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
  enableProgressWatchdog: boolean,
  assertEligible: () => void,
  run: (signal: AbortSignal, uploadProgress?: AlookUploadProgressHooks) => Promise<T>,
): Promise<T> {
  if (callerSignal?.aborted) throw callerSignal.reason ?? new DOMException("Aborted", "AbortError")
  const controller = new AbortController()
  let timeoutReason: UploadTimeoutReason | null = null
  let stallTimer: ReturnType<typeof setTimeout> | null = null
  let responseTimer: ReturnType<typeof setTimeout> | null = null
  let lastLoaded = 0
  let uploadCompleted = false

  const clearWatchdogTimers = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer)
      stallTimer = null
    }
    if (responseTimer !== null) {
      clearTimeout(responseTimer)
      responseTimer = null
    }
  }

  const triggerTimeout = (reason: UploadTimeoutReason) => {
    if (timeoutReason !== null || callerSignal?.aborted) return
    timeoutReason = reason
    clearWatchdogTimers()
    controller.abort(createUploadTimeoutError(reason))
  }

  const armStallTimer = () => {
    if (stallTimer !== null) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => triggerTimeout("upload_stall"), ATTACHMENT_UPLOAD_STALL_TIMEOUT_MS)
  }

  const onCallerAbort = () => {
    clearWatchdogTimers()
    controller.abort(callerSignal?.reason)
  }
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true })
  const budgetTimer = setTimeout(() => triggerTimeout("upload_budget_timeout"), timeoutMs)

  let uploadProgress: AlookUploadProgressHooks | undefined
  if (enableProgressWatchdog) {
    armStallTimer()
    uploadProgress = {
      onProgress: (loaded) => {
        if (uploadCompleted || timeoutReason !== null || callerSignal?.aborted) return
        if (loaded > lastLoaded) {
          lastLoaded = loaded
          armStallTimer()
        }
      },
      onUploadComplete: () => {
        if (uploadCompleted || timeoutReason !== null || callerSignal?.aborted) return
        uploadCompleted = true
        if (stallTimer !== null) {
          clearTimeout(stallTimer)
          stallTimer = null
        }
        responseTimer = setTimeout(
          () => triggerTimeout("upload_response_timeout"),
          ATTACHMENT_UPLOAD_RESPONSE_TIMEOUT_MS,
        )
      },
    }
  }

  try {
    return await run(controller.signal, uploadProgress)
  } catch (error) {
    if (timeoutReason !== null && !callerSignal?.aborted) {
      assertEligible()
      throw createUploadTimeoutError(timeoutReason)
    }
    throw error
  } finally {
    clearTimeout(budgetTimer)
    clearWatchdogTimers()
    callerSignal?.removeEventListener("abort", onCallerAbort)
  }
}

function uploadTargetId(target: UploadTarget): string | null {
  return target.threadId ?? target.dmId ?? target.channelId ?? null
}

async function executeAttachmentUploadWithRetry<T>({
  file,
  builtinMemeSlug,
  thumbnailBlob,
  width,
  height,
  displayMode,
  callerSignal,
  enableProgressWatchdog = false,
  checkEligible,
  send,
}: Pick<UploadFileArgs, "file" | "builtinMemeSlug" | "thumbnailBlob" | "width" | "height" | "displayMode"> & {
  callerSignal?: AbortSignal
  enableProgressWatchdog?: boolean
  checkEligible: () => void
  send: (
    body: FormData | { builtinMemeSlug: NonNullable<UploadFileArgs["builtinMemeSlug"]> },
    signal: AbortSignal,
    uploadProgress?: AlookUploadProgressHooks,
  ) => Promise<T>
}): Promise<T> {
  const payloadSizeBytes = builtinMemeSlug ? 0 : file.size + (thumbnailBlob?.size ?? 0)
  const timeoutMs = computeUploadTimeoutMs(payloadSizeBytes)
  let effectiveThumb = thumbnailBlob
  const buildBody = () => builtinMemeSlug
    ? { builtinMemeSlug }
    : buildAttachmentUploadFormData({ file, thumbnailBlob: effectiveThumb, width, height, displayMode })
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runUploadAttemptWithTimeout(
        callerSignal,
        timeoutMs,
        enableProgressWatchdog && !builtinMemeSlug,
        checkEligible,
        (signal, uploadProgress) => send(buildBody(), signal, uploadProgress),
      )
    } catch (error) {
      if (!builtinMemeSlug && isVideoThumbnailRejectError(error, file, effectiveThumb)) {
        effectiveThumb = undefined
        attempt -= 1
        checkEligible()
        continue
      }
      if (error && typeof error === "object" && "name" in error && error.name === "TimeoutError") {
        triggerActiveUserWsNetworkProbe("mutation_timeout")
      }
      if (attempt >= ATTACHMENT_UPLOAD_MAX_RETRIES || !isRetryableUploadError(error, payloadSizeBytes)) throw error
      checkEligible()
      await sleepWithSignal(ATTACHMENT_UPLOAD_RETRY_BACKOFF_MS, callerSignal)
      checkEligible()
    }
  }
}

export function uploadAttachmentsWithRetry<T>(
  attachments: readonly SendAttachment[],
  surface: string,
  checkEligible: () => void,
  send: (
    body: FormData | { builtinMemeSlug: NonNullable<UploadFileArgs["builtinMemeSlug"]> },
    signal: AbortSignal,
  ) => Promise<T>,
): Promise<T[]> {
  return runWithUploadConcurrency(attachments, (attachment) => measureAnalyticsOperation(
    "attachment.upload",
    () => executeAttachmentUploadWithRetry({
      file: attachment.file,
      builtinMemeSlug: attachment.builtinMemeSlug,
      thumbnailBlob: attachment.thumbnailBlob,
      width: attachment.width,
      height: attachment.height,
      displayMode: attachment.displayMode,
      checkEligible,
      send,
    }),
    { surface, errorCode: resolveUploadAnalyticsErrorCode },
  ))
}

export function useUploadFile(options: { gcTime?: number } = {}) {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = UploadFileArgs & { original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation<UploadFileResult, Error, Intent>({
    mutationKey: ["community", "file-upload"], gcTime: options.gcTime ?? 0,
    mutationFn: ({ target, file, builtinMemeSlug, thumbnailBlob, width, height, displayMode, original, assertActive, assertCommand }) => runWithAutoReloadBlocker(async () => {
      const assertEligible = assertCommand ?? assertActive
      const checkEligible = () => { origin.assert(original); assertEligible?.() }
      checkEligible()
      const targetId = uploadTargetId(target)
      if (!targetId) throw new Error("Upload target requires channelId, dmId, or threadId")
      const callerSignal = assertCommand ? undefined : assertActive?.signal
      const isSticker = Boolean(builtinMemeSlug) || displayMode === "sticker"
      const result = await measureAnalyticsOperation(
        "attachment.upload",
        () => executeAttachmentUploadWithRetry({
          file,
          builtinMemeSlug,
          thumbnailBlob,
          width,
          height,
          displayMode,
          callerSignal,
          enableProgressWatchdog: !builtinMemeSlug,
          checkEligible,
          send: (body, signal, uploadProgress) => origin.runWith(
            original,
            (opts) => webSdk.channels.uploadAttachment<UploadFileResult>(
              targetId,
              body,
              uploadProgress ? { ...opts, uploadProgress } : opts,
            ),
            { signal, assertActive: assertEligible },
          ),
        }),
        { surface: isSticker ? "sticker" : "file", errorCode: resolveUploadAnalyticsErrorCode },
      )
      if (isSticker) trackAnalyticsEvent({ kind: "feature", name: "feature.use", surface: "composer", target: "sticker_meme" })
      return result
    }),
  })
  const capture = useCallback((input: UploadFileArgs): Intent => { (input.assertCommand ?? input.assertActive)?.(); return { ...input, original: input.assertCommand ? captureCommunityLiveSnapshotToken(queryClient, input.target.threadId ?? input.target.dmId ?? input.target.channelId) : origin.begin().token } }, [origin, queryClient])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}
