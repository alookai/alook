"use client"

import * as i18n from "#paraglide/messages"
import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_action_share } from "#paraglide/messages/common_action_share"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import { community_messages_action_share_message } from "#paraglide/messages/community_messages_action_share_message"
import { community_messages_share_count_title } from "#paraglide/messages/community_messages_share_count_title"
import { community_messages_share_preparing } from "#paraglide/messages/community_messages_share_preparing"
import { community_messages_share_reset_highlight } from "#paraglide/messages/community_messages_share_reset_highlight"
import { nav_download } from "#paraglide/messages/nav_download"
import { tools_codex_save_prefix } from "#paraglide/messages/tools_codex_save_prefix"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { saveFile, fileSaveMessage } from "@/lib/file-save"
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react"
import { domToBlob } from "modern-screenshot"
import { toast } from "sonner"
import { Check, Copy, Download, Highlighter, ImageDown, Share2 } from "@/components/icons/lucide"
import { isMobile, isTauri } from "@alook/shared"
import { shareOutMedia, useTransferCapabilities } from "@/lib/transfer"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { ScrollArea } from "@/components/ui/scroll-area"
import { SHARE_CARD_WIDTH, ShareCard, type ShareProfilesMap } from "./share-card"
import {
  useShareImagePrerender,
  useShareImageThemeSignature,
} from "@/hooks/community/use-share-image-prerender"
import { useSharePreviewScale } from "@/hooks/community/use-share-preview-scale"
import { tid } from "@/lib/community/testids"
import { applyHighlightToRange, clearHighlights, hasHighlights } from "@/lib/community/messages/highlight-range"
import type { RenderMsg } from "@/lib/community/models/message"
import { useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import {
  capturePreparedShareImage,
  prepareShareImageSession,
  ShareImageSessionError,
  type PreparedShareImageSession,
} from "@/lib/community/media/share-image-session"
import {
  DESKTOP_CLIPBOARD_MAX_BYTES,
  shareCardRenderErrorMessage,
  shareImageErrorMessage,
  writeShareCardToClipboard,
} from "@/lib/community/media/share-image-export"

export { shareCardRenderErrorMessage, writeShareCardToClipboard }

type ShareSessionState =
  | { status: "idle" | "preparing" }
  | { status: "ready"; value: PreparedShareImageSession; filename: string }
  | { status: "error"; message: string }

type FrozenShareSnapshot = Readonly<{
  scopeId: string
  messages: readonly RenderMsg[]
  profilesByUserId: ShareProfilesMap
}>

function mergeAbortSignals(primary: AbortSignal, secondary: AbortSignal): {
  signal: AbortSignal
  cleanup: () => void
} {
  if (primary.aborted) return { signal: primary, cleanup: () => undefined }
  if (secondary.aborted) return { signal: secondary, cleanup: () => undefined }
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  primary.addEventListener("abort", onAbort, { once: true })
  secondary.addEventListener("abort", onAbort, { once: true })
  return {
    signal: controller.signal,
    cleanup: () => {
      primary.removeEventListener("abort", onAbort)
      secondary.removeEventListener("abort", onAbort)
    },
  }
}

export function MessageShareDialog({ m, open, onClose }: {
  m: RenderMsg | RenderMsg[]
  open: boolean
  onClose: () => void
}) {
  const [prevOpen, setPrevOpen] = useState(open)
  const [visible, setVisible] = useState(open)
  if (prevOpen !== open) {
    setPrevOpen(open)
    setVisible(open)
  }
  const messages = useMemo(() => (Array.isArray(m) ? m : [m]), [m])
  const mobileNative = isTauri() && isMobile()
  const transferCaps = useTransferCapabilities()
  const runtime = useCommunityRuntime(), client = useQueryClient()
  const messageIdentity = messages.map((message) => message.id).join(":")
  const scopeId = useMemo(() => ({ runtime, messageIdentity, open, id: crypto.randomUUID() }), [runtime, messageIdentity, open]).id
  const source = useCommunityViewSource(`share-image:${scopeId}`, open)
  const profileIds = useMemo(
    () => [...new Set(messages.flatMap((message) => [message.authorId, message.replyTo?.authorId].filter((id): id is string => !!id)))],
    [messages],
  )
  const liveProfilesByUserId = useCanonicalProfilesByUserId(profileIds)
  const [snapshot, setSnapshot] = useState<FrozenShareSnapshot>(() => ({
    scopeId,
    messages,
    profilesByUserId: new Map(liveProfilesByUserId),
  }))
  if (snapshot.scopeId !== scopeId) {
    setSnapshot({
      scopeId,
      messages,
      profilesByUserId: new Map(liveProfilesByUserId),
    })
  }
  const previewRef = useRef<HTMLDivElement | null>(null)
  const copiedTimerRef = useRef<number | null>(null)
  const [copied, setCopied] = useAtom(useCreateAtom(false))
  const [highlighted, setHighlighted] = useAtom(useCreateAtom(false))
  const [captureRevision, setCaptureRevision] = useAtom(useCreateAtom(0))
  const [prepareAttempt, setPrepareAttempt] = useAtom(useCreateAtom(0))
  const [preparationNode, setPreparationNode] = useAtom(useCreateAtom<HTMLDivElement | null>(null))
  const [stageNode, setStageNode] = useAtom(useCreateAtom<HTMLDivElement | null>(null))
  const [cardNode, setCardNode] = useAtom(useCreateAtom<HTMLDivElement | null>(null))
  const setPreviewStage = useCallback((node: HTMLDivElement | null) => {
    previewRef.current = node
    setStageNode(node)
  }, [setStageNode])
  const previewScale = useSharePreviewScale(stageNode, cardNode, SHARE_CARD_WIDTH)
  const preparationKey = ["community", "share-image", scopeId, "prepare", prepareAttempt] as const
  const preparation = useQuery({
    queryKey: preparationKey,
    enabled: open && !!preparationNode,
    subscribed: open,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const assert = source.capture()
      assert()
      const node = preparationNode
      if (!node) throw new ShareImageSessionError("source")
      const authorId = snapshot.messages[0]?.authorId
      const author = authorId ? readCommunityProfile(snapshot.profilesByUserId.get(authorId), authorId) : null
      try {
        const value = await prepareShareImageSession(node, { signal })
        assert()
        return { value, filename: `alook-message-${author?.name ?? "share"}.png` }
      } catch (error) {
        if ((error as { name?: unknown })?.name !== "AbortError") {
          console.error("[share-image] prepare failed", error)
        }
        throw error
      }
    },
  })
  const session: ShareSessionState = !open
    ? { status: "idle" }
    : preparation.data
      ? { status: "ready", ...preparation.data }
      : preparation.isError
        ? {
          status: "error",
          message: shareCardRenderErrorMessage(preparation.error) ?? i18n.community_messages_share_prepare_error(),
        }
        : { status: "preparing" }
  const themeSignature = useShareImageThemeSignature(open && visible)
  const pngOptions = {
    queryKey: [
      "community",
      "share-image",
      scopeId,
      "png",
      prepareAttempt,
      captureRevision,
      themeSignature,
    ] as const,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const assert = source.capture()
      assert()
      const prepared = client.getQueryData<{ value: PreparedShareImageSession; filename: string }>(preparationKey)
      const node = previewRef.current?.querySelector<HTMLElement>("[data-share-card]")
      if (!node || !prepared) throw new ShareImageSessionError("rasterize")
      const merged = mergeAbortSignals(signal, assert.signal)
      try {
        const blob = await capturePreparedShareImage(node, prepared.value.fontEmbedCSS, domToBlob, {
          signal: merged.signal,
          ...(isTauri() ? { maxBytes: DESKTOP_CLIPBOARD_MAX_BYTES } : {}),
        })
        assert()
        return blob
      } finally {
        merged.cleanup()
      }
    },
  }
  const exportKey = ["community", "share-image", scopeId, "export"]
  const command = useMutation({
    mutationKey: exportKey,
    gcTime: 0,
    mutationFn: async ({
      action,
      original,
      webCopyPromise,
    }: {
      action: "copy" | "download" | "share"
      original: ReturnType<typeof source.capture>
      webCopyPromise?: Promise<void>
    }) => {
      original()
      if (action === "copy" && webCopyPromise) {
        await webCopyPromise
        original()
        return { action, destination: null }
      }
      const prepared = client.getQueryData<{ value: PreparedShareImageSession; filename: string }>(preparationKey)
      if (!prepared) throw new ShareImageSessionError("source")
      const blob = await client.query({ ...pngOptions, select: undefined })
      original()
      if (action === "copy") {
        if (mobileNative) {
          const { copyMobileShareImage } = await import("@/lib/community/media/mobile-share-image")
          original()
          await copyMobileShareImage(blob, original)
        } else {
          await writeShareCardToClipboard(blob, original)
        }
        original()
        return { action, destination: null }
      }
      if (action === "share") {
        const result = await shareOutMedia(
          { kind: "blob", blob, name: prepared.filename, contentType: "image/png" },
          { signal: original.signal, assertActive: original },
        )
        original()
        if (result.status === "error") toast.error(result.message)
        return { action, destination: null }
      }
      if (mobileNative) {
        const { saveMobileShareImage } = await import("@/lib/community/media/mobile-share-image")
        original()
        const result = await saveMobileShareImage(blob, prepared.filename, original)
        original()
        return { action, destination: result.destination }
      }
      const result = await saveFile(blob, prepared.filename, { signal: original.signal })
      original()
      if (result.status === "error") toast.error(fileSaveMessage(result))
      else if (result.status !== "cancelled") toast.success(fileSaveMessage(result))
      return { action, destination: null }
    },
    onSuccess: (result, intent) => {
      try { intent.original() } catch { return }
      if (result.action === "copy") {
        setCopied(true)
        toast.success(common_state_copied())
        copiedTimerRef.current = window.setTimeout(() => {
          try { intent.original() } catch { return }
          copiedTimerRef.current = null
          setCopied(false)
        }, 1600)
      } else if (result.action === "download") {
        if (result.destination === "photos") toast.success(i18n.community_messages_lightbox_saved_photos())
        else if (result.destination === "pictures") toast.success(i18n.community_messages_transfer_saved_pictures())
        else if (result.destination === "document") toast.success(i18n.community_settings_saved_label())
      }
    },
    onError: (error, intent) => {
      try { intent.original() } catch { return }
      console.error("[share-image] export failed", intent.action, error)
      if (intent.action === "share") {
        const renderMsg = shareCardRenderErrorMessage(error)
        toast.error(renderMsg ?? i18n.community_messages_transfer_share_error())
        return
      }
      const message = shareImageErrorMessage(error, intent.action, mobileNative)
      if (message) toast.error(message)
    },
  })
  const busy = command.isPending ? command.variables.action : null
  const prerenderEnabled = useShareImagePrerender({
    active: open && visible && session.status === "ready" && !!cardNode,
    paused: busy !== null,
    resetKey: `${scopeId}:${prepareAttempt}:${captureRevision}:${themeSignature}`,
  })
  useQuery({ ...pngOptions, enabled: prerenderEnabled, subscribed: open && visible })
  const anyHighlight = useCallback(() => {
    const preview = previewRef.current
    return !!preview && [...preview.querySelectorAll<HTMLElement>("[data-share-body-id]")].some((body) => hasHighlights(body))
  }, [])
  const onPreviewMouseUp = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (busy !== null) return
    source.capture()()
    const target = event.target instanceof Element ? event.target : null
    const body = target?.closest<HTMLElement>("[data-share-body-id]")
    if (!body || !previewRef.current?.contains(body)) return
    const selection = window.getSelection?.()
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    if (!body.contains(range.commonAncestorContainer)) return
    const added = applyHighlightToRange(body, range)
    selection.removeAllRanges()
    if (added <= 0) return
    setCaptureRevision((value) => value + 1)
    setHighlighted(anyHighlight())
  }, [anyHighlight, busy, setCaptureRevision, setHighlighted, source])
  const resetHighlights = useCallback(() => {
    source.capture()()
    const preview = previewRef.current
    if (!preview) return
    for (const body of preview.querySelectorAll<HTMLElement>("[data-share-body-id]")) clearHighlights(body)
    setCaptureRevision((value) => value + 1)
    setHighlighted(false)
  }, [setCaptureRevision, setHighlighted, source])
  useEffect(() => {
    setCopied(false)
    setHighlighted(false)
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    }
  }, [scopeId, setCopied, setHighlighted])
  const startExport = async (action: "copy" | "download" | "share") => {
    const original = source.capture()
    original()
    if (session.status !== "ready" || client.getMutationCache().findAll({ mutationKey: exportKey, status: "pending" }).length) return
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = null
    }
    setCopied(false)
    let webCopyPromise: Promise<void> | undefined
    if (action === "copy" && !isTauri()) {
      const cached = client.getQueryData<Blob>(pngOptions.queryKey)
      const blobOrPromise = cached ?? client.query({ ...pngOptions, select: undefined })
      webCopyPromise = writeShareCardToClipboard(blobOrPromise, original)
    }
    try {
      await command.mutateAsync({ action, original, webCopyPromise })
    } catch {
      // handled in onError
    }
  }
  const close = () => { source.retire(); setVisible(false) }
  const copy = () => { void startExport("copy") }
  const download = () => { void startExport("download") }
  const share = () => { void startExport("share") }

  return (
    <Dialog open={visible} onOpenChange={(o) => !o && close()} onOpenChangeComplete={(next) => { if (!next) onClose() }}>
      <DialogContent data-alook="stage-dialog" className="flex w-180 min-w-0 max-w-[calc(var(--app-safe-width)-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[calc(var(--app-safe-width)-2rem)]">
        <DialogHeader className="shrink-0 px-5 pt-5 pb-3">
          <DialogTitle>
            {snapshot.messages.length > 1
              ? community_messages_share_count_title({ count: snapshot.messages.length })
              : community_messages_action_share_message()}
          </DialogTitle>
        </DialogHeader>

        <ScrollArea
          orientation="vertical"
          className="flex min-h-0 min-w-0 flex-auto flex-col overflow-hidden"
          viewportClassName="min-h-0 flex-1"
          contentClassName="min-w-0 px-3 py-4 sm:px-6 sm:py-6"
        >
          {session.status === "ready" ? (
            <div
              ref={setPreviewStage}
              onMouseUp={onPreviewMouseUp}
              data-share-preview-stage=""
              className="w-full min-w-0"
            >
              <div
                data-share-preview-frame=""
                data-share-preview-scale={previewScale.scale.toFixed(4)}
                className="relative mx-auto shrink-0"
                style={{
                  width: `${previewScale.scaledWidth}px`,
                  ...(previewScale.scaledHeight !== null ? { height: `${previewScale.scaledHeight}px` } : {}),
                }}
              >
                <div
                  data-share-preview-transform=""
                  style={previewScale.scale < 1
                    ? {
                        width: `${SHARE_CARD_WIDTH}px`,
                        transform: `scale(${previewScale.scale})`,
                        transformOrigin: "top left",
                      }
                    : { width: `${SHARE_CARD_WIDTH}px` }}
                >
                  <ShareCard
                    messages={snapshot.messages}
                    profilesByUserId={snapshot.profilesByUserId}
                    mode="ready"
                    resolvedAssets={session.value.assets}
                    cardRef={setCardNode}
                  />
                </div>
              </div>
            </div>
          ) : (
            <div
              data-share-session-state={session.status}
              className="flex min-h-48 flex-col items-center justify-center gap-3 rounded-xl bg-card p-5 text-sm text-muted-foreground shadow-(--e1)"
            >
              {session.status === "error" ? (
                <>
                  <span>{session.message}</span>
                  <Button size="sm" variant="outline" onClick={() => setPrepareAttempt((value) => value + 1)}>
                    {common_action_retry()}
                  </Button>
                </>
              ) : (
                <>
                  <Spinner />
                  <span>{community_messages_share_preparing()}</span>
                </>
              )}
            </div>
          )}
          {open && session.status !== "ready" && (
            <div
              aria-hidden
              className="pointer-events-none fixed top-0 left-[-10000px] opacity-0"
              style={{ width: `${SHARE_CARD_WIDTH}px` }}
            >
              <ShareCard
                messages={snapshot.messages}
                profilesByUserId={snapshot.profilesByUserId}
                mode="prepare"
                cardRef={setPreparationNode}
              />
            </div>
          )}
        </ScrollArea>

        <div className="flex shrink-0 flex-col gap-2 px-5 pt-3 pb-5 sm:flex-row sm:items-center sm:justify-between">
          {highlighted ? (
            <Button
              variant="ghost"
              size="sm"
              className="self-start"
              onClick={resetHighlights}
              disabled={busy !== null}
            >
              <Highlighter />
              <span>{community_messages_share_reset_highlight()}</span>
            </Button>
          ) : (
            <div className="hidden sm:block" />
          )}
          <div className="flex w-full flex-nowrap items-center justify-end gap-2 sm:w-auto">
            <Button
              variant="outline"
              size="sm"
              className="min-w-0 flex-1 sm:flex-none"
              data-testid={mobileNative ? tid.messageShareSave : undefined}
              onClick={download}
              disabled={busy !== null || session.status !== "ready"}
            >
              {busy === "download"
                ? <Spinner />
                : transferCaps.saveImageToPhotos ? <ImageDown /> : <Download />}
              <span>
                {transferCaps.saveImageToPhotos
                  ? tools_codex_save_prefix().trim()
                  : nav_download()}
              </span>
            </Button>
            {transferCaps.shareFile && (
              <Button
                variant="outline"
                size="sm"
                className="min-w-0 flex-1 sm:flex-none"
                data-testid={tid.messageShareOut}
                onClick={share}
                disabled={busy !== null || session.status !== "ready"}
              >
                {busy === "share" ? <Spinner /> : <Share2 />}
                <span>{common_action_share()}</span>
              </Button>
            )}
            {transferCaps.copyImage && (
              <Button
                size="sm"
                className="min-w-0 flex-1 sm:flex-none"
                data-testid={tid.messageShareCopy}
                onClick={copy}
                disabled={busy !== null || session.status !== "ready"}
              >
                {busy === "copy" ? <Spinner /> : copied ? <Check /> : <Copy />}
                <span>{copied ? common_state_copied() : common_action_copy()}</span>
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
