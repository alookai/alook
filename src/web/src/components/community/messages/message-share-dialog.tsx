"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { saveFile, fileSaveMessage } from "@/lib/file-save"
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react"
import { domToBlob } from "modern-screenshot"
import { toast } from "sonner"
import { Check, Copy, Download, Highlighter, Loader2 } from "@/components/icons/lucide"
import { isMobile, isTauri } from "@alook/shared"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  DEFAULT_SHARE_CARD_WIDTH_PRESET,
  MAX_SHARE_CARD_WIDTH,
  SHARE_CARD_WIDTH_PRESETS,
  ShareCard,
  shareCardWidthPx,
  type ShareCardWidthPreset,
  type ShareProfilesMap,
} from "./share-card"
import { useSharePreviewScale } from "@/hooks/community/use-share-preview-scale"
import { cn } from "@/lib/utils"
import { tid } from "@/lib/community/testids"
import { applyHighlightToRange, clearHighlights, hasHighlights } from "@/lib/community/highlight-range"
import type { RenderMsg } from "@/lib/community/models/message"
import { useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import { readCommunityProfile } from "@/lib/community/profile-read"
import {
  capturePreparedShareImage,
  prepareShareImageSession,
  ShareImageSessionError,
  type PreparedShareImageSession,
} from "@/lib/community/share-image-session"
import {
  shareCardRenderErrorMessage,
  shareImageErrorMessage,
  writeShareCardToClipboard,
} from "@/lib/community/share-image-export"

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
  const [widthPreset, setWidthPreset] = useAtom(useCreateAtom<ShareCardWidthPreset>(DEFAULT_SHARE_CARD_WIDTH_PRESET))
  const [captureRevision, setCaptureRevision] = useAtom(useCreateAtom(0))
  const [prepareAttempt, setPrepareAttempt] = useAtom(useCreateAtom(0))
  const [preparationNode, setPreparationNode] = useAtom(useCreateAtom<HTMLDivElement | null>(null))
  const [stageNode, setStageNode] = useAtom(useCreateAtom<HTMLDivElement | null>(null))
  const [cardNode, setCardNode] = useAtom(useCreateAtom<HTMLDivElement | null>(null))
  const setPreviewStage = useCallback((node: HTMLDivElement | null) => {
    previewRef.current = node
    setStageNode(node)
  }, [setStageNode])
  const cardWidth = shareCardWidthPx(widthPreset)
  const previewScale = useSharePreviewScale(stageNode, cardNode, cardWidth)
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
      const value = await prepareShareImageSession(node, { signal })
      assert()
      return { value, filename: `alook-message-${author?.name ?? "share"}.png` }
    },
  })
  const session: ShareSessionState = !open
    ? { status: "idle" }
    : preparation.data
      ? { status: "ready", ...preparation.data }
      : preparation.isError
        ? { status: "error", message: shareCardRenderErrorMessage(preparation.error) ?? "Couldn't prepare share image" }
        : { status: "preparing" }
  const pngOptions = {
    queryKey: ["community", "share-image", scopeId, "png", prepareAttempt, widthPreset, captureRevision] as const,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const assert = source.capture()
      assert()
      const prepared = client.getQueryData<{ value: PreparedShareImageSession; filename: string }>(preparationKey)
      const node = previewRef.current?.querySelector<HTMLElement>("[data-share-card]")
      if (!node || !prepared) throw new ShareImageSessionError("rasterize")
      const blob = await capturePreparedShareImage(node, prepared.value.fontEmbedCSS, domToBlob, { signal })
      assert()
      return blob
    },
  }
  useQuery({ ...pngOptions, enabled: false, subscribed: open })
  const exportKey = ["community", "share-image", scopeId, "export"]
  const command = useMutation({
    mutationKey: exportKey,
    gcTime: 0,
    mutationFn: async ({
      action,
      original,
      webCopyPromise,
    }: {
      action: "copy" | "download"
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
          const { copyMobileShareImage } = await import("@/lib/community/mobile-share-image")
          original()
          await copyMobileShareImage(blob, original)
        } else {
          await writeShareCardToClipboard(blob, original)
        }
        original()
        return { action, destination: null }
      }
      if (mobileNative) {
        const { saveMobileShareImage } = await import("@/lib/community/mobile-share-image")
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
        toast.success("Image copied to clipboard")
        copiedTimerRef.current = window.setTimeout(() => {
          try { intent.original() } catch { return }
          copiedTimerRef.current = null
          setCopied(false)
        }, 1600)
      } else if (result.destination === "photos") toast.success("Saved to Photos")
      else if (result.destination === "pictures") toast.success("Saved to Pictures/Alook")
      else if (result.destination === "document") toast.success("Image saved")
    },
    onError: (error, intent) => {
      try { intent.original() } catch { return }
      console.error("[share-image] export failed", intent.action, error)
      const message = shareImageErrorMessage(error, intent.action, mobileNative)
      if (message) toast.error(message)
    },
  })
  const busy = command.isPending ? command.variables.action : null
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
    setWidthPreset(DEFAULT_SHARE_CARD_WIDTH_PRESET)
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    }
  }, [scopeId, setCopied, setHighlighted, setWidthPreset])
  const startExport = async (action: "copy" | "download") => {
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

  const scalePercent = Math.round(previewScale.scale * 100)

  return (
    <Dialog open={visible} onOpenChange={(o) => !o && close()} onOpenChangeComplete={(next) => { if (!next) onClose() }}>
      <DialogContent data-alook="stage-dialog" className="flex w-188 min-w-0 max-w-[calc(var(--app-safe-width)-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[calc(var(--app-safe-width)-2rem)]">
        <DialogHeader className="shrink-0 gap-3 px-5 pt-5 pb-3">
          <DialogTitle>{snapshot.messages.length > 1 ? `Share ${snapshot.messages.length} messages` : "Share message"}</DialogTitle>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="radiogroup"
              aria-label="Card width"
              className="inline-flex items-center gap-0.5 rounded-lg bg-muted/70 p-0.5"
            >
              {SHARE_CARD_WIDTH_PRESETS.map((preset) => {
                const selected = widthPreset === preset.id
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-testid={tid.messageShareWidth(preset.id)}
                    disabled={busy !== null}
                    onClick={() => {
                      if (copiedTimerRef.current !== null) {
                        window.clearTimeout(copiedTimerRef.current)
                        copiedTimerRef.current = null
                      }
                      setCopied(false)
                      setWidthPreset(preset.id)
                    }}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
                      selected
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span>{preset.label}</span>
                    <span className="tabular-nums opacity-70">{preset.width}</span>
                  </button>
                )
              })}
            </div>
            <span
              data-share-preview-meta=""
              className="tabular-nums text-xs text-muted-foreground"
            >
              {previewScale.scale < 1 ? `${cardWidth}px · ${scalePercent}%` : `${cardWidth}px`}
            </span>
          </div>
        </DialogHeader>

        <ScrollArea
          orientation="vertical"
          className="flex min-h-0 min-w-0 flex-auto flex-col overflow-hidden bg-muted/40"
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
                        width: `${cardWidth}px`,
                        transform: `scale(${previewScale.scale})`,
                        transformOrigin: "top left",
                      }
                    : { width: `${cardWidth}px` }}
                >
                  <ShareCard
                    messages={snapshot.messages}
                    profilesByUserId={snapshot.profilesByUserId}
                    mode="ready"
                    width={cardWidth}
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
                    Retry
                  </Button>
                </>
              ) : (
                <>
                  <Loader2 className="animate-spin" />
                  <span>Preparing share image…</span>
                </>
              )}
            </div>
          )}
          {open && session.status !== "ready" && (
            <div
              aria-hidden
              className="pointer-events-none fixed top-0 left-[-10000px] opacity-0"
              style={{ width: `${MAX_SHARE_CARD_WIDTH}px` }}
            >
              <ShareCard
                messages={snapshot.messages}
                profilesByUserId={snapshot.profilesByUserId}
                mode="prepare"
                width={MAX_SHARE_CARD_WIDTH}
                cardRef={setPreparationNode}
              />
            </div>
          )}
        </ScrollArea>

        <div className="flex shrink-0 items-center justify-between gap-2 px-5 pt-3 pb-5">
          <div>
            {highlighted && (
              <Button variant="ghost" size="sm" onClick={resetHighlights} disabled={busy !== null}>
                <Highlighter />
                Reset highlight
              </Button>
            )}
          </div>
          <div className="flex gap-2">
            <Button
              variant="ghost"
              size="sm"
              data-testid={mobileNative ? tid.messageShareSave : undefined}
              onClick={download}
              disabled={busy !== null || session.status !== "ready"}
            >
              {busy === "download" ? <Loader2 className="animate-spin" /> : <Download />}
              {mobileNative ? "Save image" : "Download"}
            </Button>
            <Button
              size="sm"
              data-testid={tid.messageShareCopy}
              onClick={copy}
              disabled={busy !== null || session.status !== "ready"}
            >
              {busy === "copy" ? <Loader2 className="animate-spin" /> : copied ? <Check /> : <Copy />}
              {copied ? "Copied" : "Copy image"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
