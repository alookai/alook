import { isBuiltinMemeUrl } from "@alook/shared"
import {
  analyticsNowMs,
  cancelAnalyticsTimer,
  finishAnalyticsTimer,
  peekAnalyticsTimerToken,
  startAnalyticsTimer,
} from "@/lib/analytics-foundation"
import { isAbortError } from "@/lib/errors"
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
  input: Pick<SendMessageArgs, "content" | "author" | "replyTo" | "nonce" | "mentionType" | "analyticsOperation"> & { attachments?: SendAttachment[] },
): string | undefined {
  if (!input.content && !input.attachments?.length) return undefined
  const content = input.content
  const nonce = input.nonce ?? sendNonce()
  const startedToken = !peekAnalyticsTimerToken("message.send_optimistic")
    && !peekAnalyticsTimerToken("inbox.reply_optimistic")
    ? startAnalyticsTimer("message.send_optimistic", "message.send_optimistic", {
      surface: scope.kind,
      target: input.attachments?.length ? "media" : "text",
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
  if (startedToken) {
    queueMicrotask(() => {
      if (peekAnalyticsTimerToken("message.send_optimistic") === startedToken) {
        finishAnalyticsTimer("message.send_optimistic", {
          afterPaint: true,
          paintStartAt: analyticsNowMs(),
        })
      }
    })
  }
  return nonce
}

export async function prepareMessageIntent<Target extends UploadFileArgs["target"]>({
  runtime, scope, nonce, assertOwner, assertActive, assertCommand, uploadFileAsync, target,
}: {
  runtime: CommunityRuntime
  scope: MessageStreamScope
  nonce: string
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
        const local = payload.localUploads[index]
        return {
          id: attachment.id ?? attachment.url.slice(attachment.url.lastIndexOf("/") + 1),
          filename: local.file.name,
          contentType: local.file.type,
          size: local.file.size,
          ...(attachment.thumbnailUrl != null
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
    const results = await Promise.all(
      payload.localUploads.map((upload): Promise<UploadFileResult | null> => {
        if (upload.existingAttachmentId) {
          return Promise.resolve({
            id: upload.existingAttachmentId,
            filename: upload.file.name,
            contentType: upload.file.type,
            size: upload.file.size,
            ...(upload.hasThumbnail ? { hasThumbnail: true } : {}),
            width: upload.width,
            height: upload.height,
            ...(upload.displayMode != null ? { displayMode: upload.displayMode } : {}),
          })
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
          }).catch((error) => {
            toastApiError(error, "Failed to attach file", assertUi)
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
            file = new File([bytes], file.name, { type: file.type || res.headers.get("content-type") || "application/octet-stream" })
          }
          return await uploadFileAsync({
            assertActive,
            assertCommand,
            target,
            file,
            thumbnailBlob: upload.thumbnailBlob,
            width: upload.width,
            height: upload.height,
            ...(upload.displayMode != null ? { displayMode: upload.displayMode } : {}),
          })
        })().catch((error) => {
          toastApiError(error, "Failed to attach file", assertUi)
          return null
        })
      }),
    )
    if (results.some((result) => result === null)) {
      try { assertOwner() } catch (error) { return { ok: false as const, error: messageSendError(error) } }
      streamStore.dispatch(scope, { type: "uploadFailed", nonce })
      return { ok: false as const, error: new Error("Failed to attach file") }
    }
    uploadedAttachments = zipUploadResultsWithDimensions(
      results as UploadFileResult[],
      [...payload.localUploads],
    )
    try { assert() } catch (error) {
      try { assertOwner(); streamStore.dispatch(scope, { type: "uploadFailed", nonce }) } catch {}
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
