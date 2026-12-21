"use client"
import { ANALYTICS_EVENTS } from "@alook/shared/analytics"
import { measureAnalyticsOperation, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { buildAttachmentUploadFormData, type UploadTarget, type UploadFileArgs, type UploadFileResult } from "@/lib/community/media/attachment-upload"

import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"

import { useCallback } from "react"

import { useCommunityMutationOrigin } from "../community-origin"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"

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
      origin.assert(original); (assertCommand ?? assertActive)?.()
      const path = uploadPath(target)
      if (!path) throw new Error("Upload target requires channelId, dmId, or threadId")
      const body = builtinMemeSlug
        ? JSON.stringify({ builtinMemeSlug })
        : buildAttachmentUploadFormData({ file, thumbnailBlob, width, height, displayMode })
      const isSticker = Boolean(builtinMemeSlug) || displayMode === "sticker"
      const result = await measureAnalyticsOperation(
        ANALYTICS_EVENTS.ATTACHMENT_UPLOAD,
        () => origin.request<UploadFileResult>(original, path, { method: "POST", body, signal: assertCommand ? undefined : assertActive?.signal, assertActive: assertCommand ?? assertActive }),
        { surface: isSticker ? "sticker" : "file" },
      )
      if (isSticker) trackAnalyticsEvent({ kind: "feature", name: ANALYTICS_EVENTS.FEATURE_USE, surface: "composer", target: "sticker_meme" })
      return result
    },
  })
  const capture = useCallback((input: UploadFileArgs): Intent => { (input.assertCommand ?? input.assertActive)?.(); return { ...input, original: input.assertCommand ? captureCommunityLiveSnapshotToken(queryClient, input.target.threadId ?? input.target.dmId ?? input.target.channelId) : origin.begin().token } }, [origin, queryClient])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}
