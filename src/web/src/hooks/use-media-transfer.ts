"use client"

import { community_settings_saved_label } from "#paraglide/messages/community_settings_saved_label"
import { canonicalMediaAttachmentUrl } from "@alook/shared/constants/community"
import { useCallback, useRef, useState } from "react"
import { toast } from "sonner"
import { useApplicationViewSource } from "@/hooks/use-application-view-source"
import { invalidateApplicationAuthentication } from "@/lib/application-owner"
import { fileSaveMessage } from "@/lib/file-save"
import { useTransferCapabilities } from "@/lib/transfer/capabilities"
import {
  copyImage,
  saveToFiles,
  saveToPhotos,
  shareOutMedia,
  type MediaTransferSource,
  type TransferActionResult,
} from "@/lib/transfer/outbound-transfer"

export type MediaTransferKind = "image" | "video" | "file"
export type BusyTransferAction = "copy" | "photos" | "files" | "share" | null

export function useMediaTransfer(target: {
  url: string
  name: string
  contentType?: string
  kind: MediaTransferKind
}) {
  const caps = useTransferCapabilities()
  const canonicalUrl = canonicalMediaAttachmentUrl(target.url)
  const view = useApplicationViewSource(JSON.stringify(["media-transfer", canonicalUrl, target.name]))
  const [busyAction, setBusyAction] = useState<BusyTransferAction>(null)
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null)
  const [savedPhotosUrl, setSavedPhotosUrl] = useState<string | null>(null)
  const copied = copiedUrl === canonicalUrl
  const savedToPhotos = savedPhotosUrl === canonicalUrl
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const busyRef = useRef<BusyTransferAction>(null)

  const runAction = useCallback(
    async (
      action: Exclude<BusyTransferAction, null>,
      executor: (
        source: MediaTransferSource,
        opts: {
          signal: AbortSignal
          assertActive: () => void
          authenticationAccount?: string
          onUnauthorized: () => Promise<boolean>
        },
      ) => Promise<TransferActionResult>,
    ): Promise<TransferActionResult> => {
      if (busyRef.current !== null) return { status: "cancelled" }
      const original = view.capture()
      try {
        original.assert()
      } catch {
        return { status: "cancelled" }
      }
      busyRef.current = action
      setBusyAction(action)
      try {
        const source: MediaTransferSource = {
          kind: "url",
          url: canonicalUrl,
          name: target.name,
          contentType: target.contentType,
        }
        const result = await executor(source, {
          signal: original.signal,
          assertActive: original.assert,
          authenticationAccount: view.owner.userId,
          onUnauthorized: () => invalidateApplicationAuthentication(original.token, original.signal),
        })
        original.assert()
        if (result.status === "ok") {
          if (action === "copy") {
            setCopiedUrl(canonicalUrl)
            if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
            copiedTimerRef.current = setTimeout(() => {
              copiedTimerRef.current = null
              try {
                original.assert()
                setCopiedUrl((current) => (current === canonicalUrl ? null : current))
              } catch {
                return
              }
            }, 1600)
          } else if (action === "photos") {
            setSavedPhotosUrl(canonicalUrl)
          }
          if (action !== "share") toast.success(result.message)
        } else if (result.status === "error") {
          toast.error(result.message)
        }
        return result
      } catch {
        return { status: "cancelled" }
      } finally {
        if (busyRef.current === action) {
          busyRef.current = null
          setBusyAction(null)
        }
      }
    },
    [canonicalUrl, target.contentType, target.name, view],
  )

  const handleCopyImage = useCallback(
    () => runAction("copy", copyImage),
    [runAction],
  )

  const handleSaveToPhotos = useCallback(
    () => runAction("photos", saveToPhotos),
    [runAction],
  )

  const handleSaveToFiles = useCallback(
    () =>
      runAction("files", async (source, opts) => {
        const result = await saveToFiles(source, opts)
        if (result.status === "cancelled") return { status: "cancelled" }
        if (result.status === "error") {
          return { status: "error", code: result.code, message: fileSaveMessage(result) ?? result.message }
        }
        return {
          status: "ok",
          message: fileSaveMessage(result) ?? community_settings_saved_label(),
          destination: result.destination,
        }
      }),
    [runAction],
  )

  const handleShare = useCallback(
    () => runAction("share", shareOutMedia),
    [runAction],
  )

  const canCopyImage = target.kind === "image" && caps.copyImage
  const canSaveToPhotos =
    (target.kind === "image" && caps.saveImageToPhotos)
    || (target.kind === "video" && caps.saveVideoToPhotos)
  const canShare = caps.shareFile
  const preferSaveToFilesLabel = caps.nativeMobileTransfer && caps.saveToFiles

  return {
    caps,
    busyAction,
    copied,
    savedToPhotos,
    canCopyImage,
    canSaveToPhotos,
    canShare,
    preferSaveToFilesLabel,
    copyImage: handleCopyImage,
    saveToPhotos: handleSaveToPhotos,
    saveToFiles: handleSaveToFiles,
    share: handleShare,
  }
}
