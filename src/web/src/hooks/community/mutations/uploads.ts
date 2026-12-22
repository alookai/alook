"use client"
import { measureAnalyticsOperation, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { buildAttachmentUploadFormData, type UploadTarget, type UploadFileArgs, type UploadFileResult } from "@/lib/community/media/attachment-upload"
import { ApiError, CommunityApiError, isAbortError } from "@/lib/errors"

import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"

import { useCallback } from "react"

import { useCommunityMutationOrigin } from "../community-origin"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"

const ATTACHMENT_UPLOAD_TIMEOUT_MS = 30_000
const ATTACHMENT_UPLOAD_MAX_RETRIES = 1

function isRetryableUploadError(error: unknown): boolean {
  if (isAbortError(error)) return false
  if (error && typeof error === "object" && "name" in error && error.name === "TimeoutError") return true
  if (error instanceof CommunityApiError) return error.retryable && error.status >= 500
  if (error instanceof ApiError) return error.status === 0 || error.status >= 500
  return false
}

async function runUploadAttemptWithTimeout<T>(
  callerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (callerSignal?.aborted) throw callerSignal.reason ?? new DOMException("Aborted", "AbortError")
  const controller = new AbortController()
  let timedOut = false
  const onCallerAbort = () => controller.abort(callerSignal?.reason)
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new DOMException("Attachment upload timed out", "TimeoutError"))
  }, ATTACHMENT_UPLOAD_TIMEOUT_MS)
  try {
    return await run(controller.signal)
  } catch (error) {
    if (timedOut && !callerSignal?.aborted) {
      throw new DOMException("Attachment upload timed out", "TimeoutError")
    }
    throw error
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener("abort", onCallerAbort)
  }
}

function uploadPath(target: UploadTarget): string | null {

  const id = target.threadId ?? target.dmId ?? target.channelId
  return id ? `/api/community/channels/${id}/attachments` : null
}

export function useUploadFile(options: { gcTime?: number } = {}) {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = UploadFileArgs & { original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation<UploadFileResult, Error, Intent>({
    mutationKey: ["community", "file-upload"], gcTime: options.gcTime ?? 0,
    mutationFn: async ({ target, file, builtinMemeSlug, thumbnailBlob, width, height, displayMode, original, assertActive, assertCommand }) => {
      const assertEligible = assertCommand ?? assertActive
      origin.assert(original); assertEligible?.()
      const path = uploadPath(target)
      if (!path) throw new Error("Upload target requires channelId, dmId, or threadId")
      const callerSignal = assertCommand ? undefined : assertActive?.signal
      const buildBody = () => builtinMemeSlug
        ? JSON.stringify({ builtinMemeSlug })
        : buildAttachmentUploadFormData({ file, thumbnailBlob, width, height, displayMode })
      const isSticker = Boolean(builtinMemeSlug) || displayMode === "sticker"
      const result = await measureAnalyticsOperation(
        "attachment.upload",
        async () => {
          for (let attempt = 0; ; attempt += 1) {
            try {
              return await runUploadAttemptWithTimeout(callerSignal, (signal) =>
                origin.request<UploadFileResult>(original, path, {
                  method: "POST",
                  body: buildBody(),
                  signal,
                  assertActive: assertEligible,
                }),
              )
            } catch (error) {
              if (attempt >= ATTACHMENT_UPLOAD_MAX_RETRIES || !isRetryableUploadError(error)) throw error
              origin.assert(original); assertEligible?.()
            }
          }
        },
        { surface: isSticker ? "sticker" : "file" },
      )
      if (isSticker) trackAnalyticsEvent({ kind: "feature", name: "feature.use", surface: "composer", target: "sticker_meme" })
      return result
    },
  })
  const capture = useCallback((input: UploadFileArgs): Intent => { (input.assertCommand ?? input.assertActive)?.(); return { ...input, original: input.assertCommand ? captureCommunityLiveSnapshotToken(queryClient, input.target.threadId ?? input.target.dmId ?? input.target.channelId) : origin.begin().token } }, [origin, queryClient])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}
