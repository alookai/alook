"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_MESSAGE_CONTENT_LENGTH,
} from "@alook/shared"
import { useAutoReloadBlocker } from "@/hooks/use-auto-reload-blocker"
import { useSendDmMessage, useSendMessage } from "@/hooks/community/mutations/messages"
import { useUploadFile } from "@/hooks/community/mutations/uploads"
import type { ForwardTarget } from "@/hooks/community/use-forward-picker"
import { isInlineAttachmentContentType } from "@/lib/community/media/attachment-content-type"
import type { UploadFileResult } from "@/lib/community/media/attachment-upload"
import { isVideoUploadFile, prepareCommunityVideo } from "@/lib/community/media/video-upload-prep"
import { sendNonce } from "@/lib/community/messages/message-send-input"
import {
  composeShareInDraftText,
  readMobileShareInFile,
  type ShareInBatch,
  type ShareInFileMeta,
} from "@/lib/community/share-in/mobile-share-in"
import { isAbortError } from "@/lib/errors"
import { prepareCommunityImage } from "@/lib/image-thumbnail"

export type PreparedShareInItem = Readonly<{
  meta: ShareInFileMeta
  file: File | null
  thumbnailUrl: string | null
  thumbnailBlob: Blob | null
  width?: number
  height?: number
  preparing: boolean
  failed: boolean
}>

export type ShareInAuthor = Readonly<{
  id: string
  name: string
  avatar: string
}>

export function composeShareInMessageContent(
  batch: Pick<ShareInBatch, "text" | "url">,
  optionalMessage: string,
): string {
  const shared = composeShareInDraftText(batch)
  const note = optionalMessage.trim()
  if (note && shared) return `${note}\n${shared}`
  return note || shared
}

export function formatShareInFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function revokeObjectUrls(urls: Iterable<string>): void {
  for (const url of urls) {
    try {
      URL.revokeObjectURL(url)
    } catch {
      // Ignore already-revoked URLs.
    }
  }
}

function initialItemsForBatch(batch: ShareInBatch): readonly PreparedShareInItem[] {
  if (batch.files.length === 0 || batch.files.length > MAX_ATTACHMENTS_PER_MESSAGE) return []
  return batch.files.map((meta) => ({
    meta,
    file: null,
    thumbnailUrl: null,
    thumbnailBlob: null,
    preparing: true,
    failed: false,
  }))
}

function initialErrorForBatch(batch: ShareInBatch): string | null {
  if (batch.files.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return `You can share up to ${MAX_ATTACHMENTS_PER_MESSAGE} files`
  }
  return null
}

export function useMobileShareInSession({
  batch,
  author,
  onComplete,
  onDiscard,
}: {
  batch: ShareInBatch
  author: ShareInAuthor
  onComplete: (batchId: string) => Promise<void>
  onDiscard: (batchId: string) => Promise<void>
}) {
  const uploadFile = useUploadFile()
  const sendMessage = useSendMessage()
  const sendDmMessage = useSendDmMessage()

  const [prepState, setPrepState] = useState(() => ({
    batchId: batch.batchId,
    items: initialItemsForBatch(batch),
    error: initialErrorForBatch(batch),
  }))
  const items = prepState.batchId === batch.batchId ? prepState.items : initialItemsForBatch(batch)
  const preparationError = prepState.batchId === batch.batchId
    ? prepState.error
    : initialErrorForBatch(batch)
  const [sending, setSending] = useState(false)

  const urlsRef = useRef(new Set<string>())
  const noncesRef = useRef(new Map<string, string>())
  const sendingRef = useRef(false)

  useAutoReloadBlocker(() => sending)

  useEffect(() => {
    const controller = new AbortController()
    const createdUrls = urlsRef.current
    noncesRef.current.clear()

    if (batch.files.length === 0 || batch.files.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      return () => {
        controller.abort()
      }
    }

    const baseItems = initialItemsForBatch(batch)
    void (async () => {
      let hadError = false
      const working = [...baseItems]
      for (let index = 0; index < batch.files.length; index += 1) {
        const meta = batch.files[index]!
        if (controller.signal.aborted) return
        try {
          if (meta.bytes > MAX_ATTACHMENT_SIZE_BYTES) {
            throw new Error(`"${meta.name}" exceeds 25 MB limit`)
          }
          const rawFile = await readMobileShareInFile(batch.batchId, meta, controller.signal)
          if (controller.signal.aborted) return

          let effectiveFile = rawFile
          let thumbnailBlob: Blob | null = null
          let thumbnailUrl: string | null = null
          let width = meta.width
          let height = meta.height

          if (isInlineAttachmentContentType(rawFile.type)) {
            const prepared = await prepareCommunityImage(rawFile, controller.signal)
            if (controller.signal.aborted) return
            thumbnailBlob = prepared?.blob ?? null
            width = prepared?.width ?? width
            height = prepared?.height ?? height
            const previewSource = thumbnailBlob ?? rawFile
            thumbnailUrl = URL.createObjectURL(previewSource)
            createdUrls.add(thumbnailUrl)
          } else if (isVideoUploadFile(rawFile)) {
            const prepared = await prepareCommunityVideo(rawFile, controller.signal, {
              surface: "mobile_share_in",
            })
            if (controller.signal.aborted) return
            if (prepared) {
              effectiveFile = prepared.file
              thumbnailBlob = prepared.blob
              width = prepared.width ?? width
              height = prepared.height ?? height
              if (prepared.blob) {
                thumbnailUrl = URL.createObjectURL(prepared.blob)
                createdUrls.add(thumbnailUrl)
              }
            }
          }

          working[index] = {
            meta,
            file: effectiveFile,
            thumbnailBlob,
            thumbnailUrl,
            width,
            height,
            preparing: false,
            failed: false,
          }
          setPrepState({
            batchId: batch.batchId,
            items: [...working],
            error: hadError ? "Couldn’t prepare shared files" : null,
          })
        } catch (error) {
          if (controller.signal.aborted || isAbortError(error)) return
          hadError = true
          working[index] = {
            ...working[index]!,
            preparing: false,
            failed: true,
          }
          setPrepState({
            batchId: batch.batchId,
            items: [...working],
            error: "Couldn’t prepare shared files",
          })
        }
      }
    })()

    return () => {
      controller.abort()
      revokeObjectUrls(createdUrls)
      createdUrls.clear()
    }
  }, [batch])

  const sendToTargets = useCallback(
    async (
      targets: readonly ForwardTarget[],
      optionalMessage: string,
    ): Promise<{ readonly failedIds: readonly string[] }> => {
      if (sendingRef.current || targets.length === 0) {
        return { failedIds: targets.map((t) => t.id) }
      }
      const preparing = items.some((item) => item.preparing)
      const failedPrep = items.some((item) => item.failed || !item.file)
      if (preparing || failedPrep || preparationError) {
        toast.error(preparationError ?? "Shared files are not ready")
        return { failedIds: targets.map((t) => t.id) }
      }

      const content = composeShareInMessageContent(batch, optionalMessage)
      if (content.length > MAX_MESSAGE_CONTENT_LENGTH) {
        toast.error(`Message exceeds ${MAX_MESSAGE_CONTENT_LENGTH} character limit`)
        return { failedIds: targets.map((t) => t.id) }
      }
      if (!content && items.length === 0) {
        return { failedIds: targets.map((t) => t.id) }
      }

      sendingRef.current = true
      setSending(true)
      const succeededIds: string[] = []
      const failedIds: string[] = []

      try {
        for (const target of targets) {
          let nonce = noncesRef.current.get(target.id)
          if (!nonce) {
            nonce = sendNonce()
            noncesRef.current.set(target.id, nonce)
          }
          try {
            let uploaded: UploadFileResult[] | undefined
            if (items.length > 0) {
              const uploadTarget = target.kind === "dm" || target.kind === "group_dm"
                ? { dmId: target.id }
                : target.kind === "thread"
                  ? { threadId: target.id }
                  : { channelId: target.id }
              uploaded = []
              for (const item of items) {
                const receipt = await uploadFile.mutateAsync({
                  target: uploadTarget,
                  file: item.file!,
                  thumbnailBlob: item.thumbnailBlob ?? undefined,
                  width: item.width,
                  height: item.height,
                })
                uploaded.push(receipt)
              }
            }

            if (target.kind === "dm" || target.kind === "group_dm") {
              await sendDmMessage.mutateAsync({
                dmId: target.id,
                content,
                nonce,
                ...(uploaded ? { attachments: uploaded } : {}),
              })
            } else {
              await sendMessage.mutateAsync({
                serverId: target.serverId ?? null,
                channelId: target.id,
                ...(target.parentChannelType === "forum" && target.parentChannelId
                  ? { forumParentChannelId: target.parentChannelId }
                  : {}),
                content,
                nonce,
                author,
                ...(uploaded ? { attachments: uploaded } : {}),
              })
            }
            succeededIds.push(target.id)
            noncesRef.current.delete(target.id)
          } catch {
            failedIds.push(target.id)
          }
        }
      } finally {
        sendingRef.current = false
        setSending(false)
      }

      if (failedIds.length === 0) {
        revokeObjectUrls(urlsRef.current)
        urlsRef.current.clear()
        await onComplete(batch.batchId)
        toast.success(
          succeededIds.length === 1 ? "Sent" : `Sent to ${succeededIds.length} chats`,
        )
        return { failedIds: [] }
      }

      toast.error(
        succeededIds.length > 0
          ? `Sent to ${succeededIds.length}, failed for ${failedIds.length}`
          : "Failed to send",
      )
      return { failedIds }
    },
    [author, batch, items, onComplete, preparationError, sendDmMessage, sendMessage, uploadFile],
  )

  const cancel = useCallback(() => {
    if (sendingRef.current) return
    revokeObjectUrls(urlsRef.current)
    urlsRef.current.clear()
    void onDiscard(batch.batchId)
  }, [batch.batchId, onDiscard])

  return {
    items,
    preparing: items.some((item) => item.preparing),
    preparationError,
    sending,
    sendToTargets,
    cancel,
  }
}
