import {
  community_messages_composer_attach_failed,
} from "#paraglide/messages/community_messages_composer_attach_failed"
import { isBuiltinMemeUrl } from "@alook/shared"
import { isMobile } from "@alook/shared/mode"
import {
  cancelAnalyticsTimer,
  peekAnalyticsTimerToken,
  startAnalyticsTimer,
} from "@/lib/analytics-foundation"
import { rememberLocalSentNonce } from "@/lib/community/analytics/core-message-e2e"
import { isAbortError } from "@/lib/errors"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import { sendNonce, tempMessageId, toAttachmentVm, type SendMessageArgs } from "@/lib/community/messages/message-send-input"
import { zipUploadResultsWithDimensions, type UploadFileArgs, type UploadFileResult } from "@/lib/community/media/attachment-upload"
import { isVideoUploadFile } from "@/lib/community/media/video-upload-prep"
import { toastApiError } from "@/lib/api/client"
import type { CommunityRuntime } from "@/stores/community/runtime"
import type { MessageStreamScope } from "./message-stream"
import type { SendAttachment } from "../models/message"
import { toOptimisticReplyPreview } from "./reply-preview"

export function messageSendError(error: unknown): Error {
  if (error instanceof Error) return error
  return isAbortError(error)
    ? Object.assign(new Error("Aborted"), { name: "AbortError" })
    : new Error("Failed to send message")
}

export function acceptMessageIntent(runtime: CommunityRuntime, scope: MessageStreamScope,
  input: Pick<SendMessageArgs, "content" | "author" | "replyTo" | "nonce" | "mentionType" | "analyticsOperation"> & {
    attachments?: SendAttachment[]
    page?: AlookPageEmbed
  },
): string | undefined {
  if (!input.content && !input.attachments?.length && !input.page) return undefined
  const content = input.content
  const nonce = input.nonce ?? sendNonce()
  const startedToken = !peekAnalyticsTimerToken("inbox.reply_optimistic")
    ? startAnalyticsTimer("message.send_optimistic", "message.send_optimistic", {
      surface: scope.kind,
      target: input.attachments?.length ? "media" : "text",
      matchId: scope.id,
      preserve: "*",
    })
    : 0
  const createdPreviewUrls: string[] = []
  const accepted = runtime.messageStream.actions.accept(scope, {
    nonce,
    tempId: tempMessageId(),
    message: {
      type: "chat",
      authorId: input.author.id,
      authorName: input.author.name,
      authorAvatar: input.author.avatar,
      content,
      createdAt: new Date().toISOString(),
      ...(input.replyTo ? { replyTo: toOptimisticReplyPreview(input.replyTo) } : {}),
      ...(input.page ? { pages: [input.page] } : {}),
    },
    localUploads: input.attachments?.map((attachment) => {
      const previewObjectUrl = attachment.previewObjectUrl ?? URL.createObjectURL(attachment.file)
      if (!attachment.previewObjectUrl && previewObjectUrl.startsWith("blob:")) createdPreviewUrls.push(previewObjectUrl)
      const thumbUrl = attachment.thumbnailObjectUrl
        ?? (!attachment.previewObjectUrl && attachment.thumbnailBlob && isVideoUploadFile(attachment.file)
          ? URL.createObjectURL(attachment.thumbnailBlob)
          : undefined)
      if (!attachment.thumbnailObjectUrl && thumbUrl?.startsWith("blob:")) createdPreviewUrls.push(thumbUrl)
      return {
        file: attachment.file,
        thumbnailBlob: attachment.thumbnailBlob,
        ...(thumbUrl ? { thumbnailObjectUrl: thumbUrl } : {}),
        previewObjectUrl,
        width: attachment.width,
        height: attachment.height,
        ...(attachment.existingAttachmentId ? { existingAttachmentId: attachment.existingAttachmentId } : {}),
        ...(attachment.hasThumbnail ? { hasThumbnail: true } : {}),
        ...(attachment.builtinMemeSlug ? { builtinMemeSlug: attachment.builtinMemeSlug } : {}),
        ...(attachment.sourceUrl ? { sourceUrl: attachment.sourceUrl } : {}),
        ...(attachment.displayMode != null ? { displayMode: attachment.displayMode } : {}),
      }
    }) ?? [],
    mentionType: input.mentionType,
    ...(input.analyticsOperation ? { analyticsOperation: input.analyticsOperation } : {}),
  })
  if (!accepted) {
    if (startedToken) cancelAnalyticsTimer("message.send_optimistic", startedToken)
    for (const url of createdPreviewUrls) URL.revokeObjectURL(url)
    return undefined
  }
  rememberLocalSentNonce(nonce)
  return nonce
}

function canMarkOutboxScopeFailed(
  runtime: CommunityRuntime,
  scope: MessageStreamScope,
  parentChannelId?: string | null,
): boolean {
  if (!runtime.lifecycle.get().active) return false
  const serverId = scope.kind === "channel" ? scope.serverId : null
  return !runtime.ws.actions.isChannelAccessRevoked(scope.id, serverId, parentChannelId ?? undefined)
}

export function markOutboxPostFailedIfLive(
  runtime: CommunityRuntime,
  scope: MessageStreamScope,
  nonce: string,
  parentChannelId?: string | null,
): boolean {
  if (!nonce || !canMarkOutboxScopeFailed(runtime, scope, parentChannelId)) return false
  runtime.messageStream.actions.dispatch(scope, { type: "postFail", nonce })
  return true
}

function uploadConcurrencyLimit(): number {
  if (isMobile()) return 1
  if (
    typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches
  ) {
    return 1
  }
  return 2
}

export async function runWithUploadConcurrency<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex
      nextIndex += 1
      results[idx] = await worker(items[idx]!, idx)
    }
  }
  const workerCount = Math.min(Math.max(1, uploadConcurrencyLimit()), items.length)
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  return results
}

export async function prepareMessageIntent<Target extends UploadFileArgs["target"]>({
  runtime, scope, nonce, parentChannelId, assertOwner, assertActive, assertCommand, uploadFileAsync, target,
}: {
  runtime: CommunityRuntime
  scope: MessageStreamScope
  nonce: string
  parentChannelId?: string | null
  assertOwner: () => void
  assertActive?: UploadFileArgs["assertActive"]
  assertCommand?: () => void
  target: Target
  uploadFileAsync: (input: Omit<UploadFileArgs, "target"> & { target: Target }) => Promise<UploadFileResult>
}) {
  const assert = () => { assertOwner(); (assertCommand ?? assertActive)?.() }
  const assertUi = () => { assertOwner(); assertActive?.() }
  assert()
  const streamStore = runtime.messageStream.actions
  const payload = streamStore.getRetryPayload(scope, nonce)
  if (!payload) return { ok: false as const, error: new Error("Message intent is no longer available") }
  let uploadedAttachments: UploadFileResult[] | undefined
  if (payload.localUploads.length > 0 && payload.uploadStatus === "settled") {
    const projected = payload.message.attachments
    if (projected?.length === payload.localUploads.length) {
      uploadedAttachments = projected.map((attachment, index) => {
        const local = payload.localUploads[index]!
        return {
          id: local.uploadedAttachmentId
            ?? local.existingAttachmentId
            ?? attachment.id
            ?? attachment.url.slice(attachment.url.lastIndexOf("/") + 1),
          filename: local.file.name,
          contentType: local.file.type,
          size: local.file.size || local.uploadedSizeBytes || attachment.sizeBytes || 0,
          ...(attachment.thumbnailUrl != null || local.uploadedHasThumbnail || local.hasThumbnail
            ? { hasThumbnail: true }
            : {}),
          width: local.width,
          height: local.height,
          ...(local.displayMode != null ? { displayMode: local.displayMode } : {}),
        }
      })
    }
  }
  if (payload.localUploads.length > 0 && !uploadedAttachments) {
    const results = await runWithUploadConcurrency(
      payload.localUploads,
      async (upload, index): Promise<UploadFileResult | null> => {
        const settledId = upload.uploadedAttachmentId ?? upload.existingAttachmentId
        if (settledId) {
          return {
            id: settledId,
            filename: upload.file.name,
            contentType: upload.file.type,
            size: upload.file.size || upload.uploadedSizeBytes || 0,
            ...(upload.uploadedHasThumbnail || upload.hasThumbnail ? { hasThumbnail: true } : {}),
            width: upload.width,
            height: upload.height,
            ...(upload.displayMode != null ? { displayMode: upload.displayMode } : {}),
          }
        }
        const recordUploaded = (uploaded: UploadFileResult): UploadFileResult => {
          if (canMarkOutboxScopeFailed(runtime, scope, parentChannelId)) {
            streamStore.dispatch(scope, {
              type: "uploadFileSettled",
              nonce,
              index,
              attachmentId: uploaded.id,
              hasThumbnail: uploaded.hasThumbnail,
            })
          }
          return uploaded
        }
        if (upload.builtinMemeSlug) {
          return uploadFileAsync({
            assertActive,
            assertCommand,
            target,
            file: upload.file,
            builtinMemeSlug: upload.builtinMemeSlug,
            width: upload.width,
            height: upload.height,
            ...(upload.displayMode != null ? { displayMode: upload.displayMode } : {}),
          }).then(recordUploaded, (error) => {
            toastApiError(error, community_messages_composer_attach_failed(), assertUi)
            return null
          })
        }
        return (async () => {
          let file = upload.file
          if (upload.sourceUrl && file.size === 0) {
            const res = await fetch(upload.sourceUrl, { signal: assertCommand ? undefined : assertActive?.signal })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const bytes = await res.arrayBuffer()
            if (bytes.byteLength === 0) throw new Error("Empty attachment")
            file = new File([bytes], file.name, {
              type: file.type || res.headers.get("content-type") || "application/octet-stream",
            })
          }
          const uploaded = await uploadFileAsync({
            assertActive,
            assertCommand,
            target,
            file,
            thumbnailBlob: upload.thumbnailBlob,
            width: upload.width,
            height: upload.height,
            ...(upload.displayMode != null ? { displayMode: upload.displayMode } : {}),
          })
          return recordUploaded(uploaded)
        })().catch((error) => {
          toastApiError(error, community_messages_composer_attach_failed(), assertUi)
          return null
        })
      },
    )
    if (results.some((result) => result === null)) {
      if (canMarkOutboxScopeFailed(runtime, scope, parentChannelId)) {
        streamStore.dispatch(scope, { type: "uploadFailed", nonce })
      }
      try { assertOwner() } catch (error) { return { ok: false as const, error: messageSendError(error) } }
      return { ok: false as const, error: new Error("Failed to attach file") }
    }
    uploadedAttachments = zipUploadResultsWithDimensions(
      results as UploadFileResult[],
      [...payload.localUploads],
    )
    try { assert() } catch (error) {
      if (canMarkOutboxScopeFailed(runtime, scope, parentChannelId)) {
        streamStore.dispatch(scope, { type: "uploadFailed", nonce })
      }
      return { ok: false as const, error: messageSendError(error) }
    }
    streamStore.dispatch(scope, {
      type: "uploadSettled",
      nonce,
      attachments: uploadedAttachments.map((attachment, index) => {
        const previewUrl = payload.localUploads[index]?.previewObjectUrl
        return toAttachmentVm(scope.id, attachment, isBuiltinMemeUrl(previewUrl) ? previewUrl : undefined)
      }),
    })
  }
  return { ok: true as const, payload, attachments: uploadedAttachments }
}
