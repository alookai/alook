"use client"

import * as m from "#paraglide/messages"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_share } from "#paraglide/messages/common_action_share"
import {
  community_messages_attachment_fallback_title,
} from "#paraglide/messages/community_messages_attachment_fallback_title"
import { community_messages_code_preview_loading } from "#paraglide/messages/community_messages_code_preview_loading"
import { community_messages_pdf_loading } from "#paraglide/messages/community_messages_pdf_loading"
import { community_messages_preview_loading } from "#paraglide/messages/community_messages_preview_loading"
import { community_messages_preview_unavailable } from "#paraglide/messages/community_messages_preview_unavailable"
import { errors_lazy_target_code_preview } from "#paraglide/messages/errors_lazy_target_code_preview"
import { errors_lazy_target_pdf_preview } from "#paraglide/messages/errors_lazy_target_pdf_preview"
import { useCallback, useMemo, useState } from "react"
import { EmptyState } from "../../empty-state"
import { useQuery } from "@tanstack/react-query"
import { applicationKey, assertApplicationOwner, captureApplicationOwner, invalidateApplicationAuthentication, useApplicationOwner } from "@/lib/application-owner"
import { fetchAttachmentResponse } from "@/lib/file-save"
import { UnauthorizedError } from "@/lib/errors"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { FileWarning } from "lucide-react";
import { CircleCheck, Download, Loader2, RefreshCw, Share2 } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { useDesktopPaneItem } from "@/contexts/community/desktop-pane-context"
import { useDesktopSlotId } from "@/contexts/community/desktop-tabs"
import { useAnalyticsOpenTimer, useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { useCancelAttachmentPreviewOnClose } from "@/hooks/community/use-attachment-preview-query"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import type { BlockQuotePayload } from "@/lib/community/messages/message-selection-quote"
import {
  buildSidepaneBlockQuote,
  resolveSidepaneQuoteTarget,
  type DesktopPaneQuoteSource,
} from "@/lib/community/messages/sidepane-selection-quote"
import { useActiveSlotComposer } from "@/lib/community/messages/slot-composer"
import { cn } from "@/lib/utils"
import {
  MessageBlockActionsContext,
  type MessageBlockActionsContextValue,
} from "../markdown/message-block-action-bar"
import { MessageBody } from "../markdown/message-body"
import type { FileAttachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import {
  formatAttachmentSize,
  maxAttachmentPreviewBytes,
  MAX_TEXT_ATTACHMENT_PREVIEW_BYTES,
  resolveAttachmentPresentation,
} from "@/lib/community/media/attachment-presentation"
import {
  fileDownloadStatusText,
  useFileDownload,
} from "@/lib/file-download"
import { useMediaTransfer } from "@/hooks/use-media-transfer"

export const CodePreview = createPreloadableLazy(
  () => import("./code-preview").then((module) => module.CodePreview),
  () => (
    <div
      data-testid={tid.codePreview}
      role="status"
      aria-label={community_messages_code_preview_loading()}
      aria-busy="true"
      className="flex min-h-40 flex-col gap-2.5 p-4"
    >
      <span className="sr-only">{community_messages_code_preview_loading()}</span>
      {["w-2/5", "w-3/4", "w-3/5", "w-4/5", "w-1/2", "w-2/3"].map((width, index) => (
        <div key={index} aria-hidden="true" className="flex items-center gap-3">
          <Skeleton className="h-3.5 w-6 shrink-0 rounded" />
          <Skeleton className={`h-3.5 ${width} rounded`} />
        </div>
      ))}
    </div>
  ),
  { stage: "code preview", displayLabel: errors_lazy_target_code_preview },
).Component

export const PdfPreview = createPreloadableLazy(
  () => import("./pdf-preview").then((module) => module.PdfPreview),
  () => (
    <div
      data-testid={tid.pdfPreviewStatus}
      role="status"
      aria-label={community_messages_pdf_loading()}
      aria-busy="true"
      className="flex min-h-40 flex-col items-center p-4"
    >
      <span className="sr-only">{community_messages_pdf_loading()}</span>
      <div aria-hidden="true" className="w-full max-w-2xl space-y-3 rounded-lg border border-border/60 bg-background p-6">
        <Skeleton className="h-5 w-1/3 rounded" />
        <Skeleton className="h-3.5 w-full rounded" />
        <Skeleton className="h-3.5 w-11/12 rounded" />
        <Skeleton className="h-3.5 w-4/5 rounded" />
        <Skeleton className="mt-4 h-32 w-full rounded-md" />
      </div>
    </div>
  ),
  { stage: "PDF preview", displayLabel: errors_lazy_target_pdf_preview },
).Component

type PreviewState =
  | { status: "idle" | "loading"; content: null; error: null }
  | { status: "ready"; kind: "text"; content: string; error: null }
  | { status: "ready"; kind: "pdf"; content: Uint8Array<ArrayBuffer>; error: null }
  | { status: "error"; content: null; error: string }

const IDLE_STATE: PreviewState = { status: "idle", content: null, error: null }

function AttachmentPreviewDownload({ attachment }: { attachment: FileAttachment }) {
  const download = useFileDownload(attachment)
  const transfer = useMediaTransfer({
    url: attachment.url,
    name: attachment.name,
    contentType: attachment.contentType,
    kind: "file",
  })
  const statusText = fileDownloadStatusText(download.state)
  const defaultLabel = transfer.preferSaveToFilesLabel
    ? m.community_messages_media_save_file()
    : m.nav_download()
  const Icon = download.state.status === "downloading"
    ? Loader2
    : (download.state.status === "saved" || download.state.status === "started")
      ? CircleCheck
      : download.state.status === "error"
        ? RefreshCw
        : Download

  return (
    <div className="flex w-full flex-nowrap items-center justify-end gap-2 sm:w-auto">
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid={tid.attachmentPreviewDownload}
        onClick={() => download.state.status === "downloading" ? download.cancel() : void download.start()}
        aria-busy={download.state.status === "downloading"}
        className={
          "min-w-0 flex-1 disabled:cursor-not-allowed disabled:bg-muted "
          + "disabled:text-muted-foreground sm:flex-none"
        }
      >
        <Icon
          className={cn(
            "size-3.5",
            download.state.status === "downloading" && "animate-spin motion-reduce:animate-none",
          )}
        />
        <span>{download.state.status === "downloading" ? common_action_cancel() : statusText ?? defaultLabel}</span>
      </Button>
      {transfer.canShare && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid={tid.attachmentPreviewShare}
          disabled={transfer.busyAction !== null}
          aria-busy={transfer.busyAction === "share"}
          onClick={() => { void transfer.share() }}
          className={
            "min-w-0 flex-1 disabled:cursor-not-allowed disabled:bg-muted "
            + "disabled:text-muted-foreground sm:flex-none"
          }
        >
          {transfer.busyAction === "share"
            ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
            : <Share2 className="size-3.5" />}
          <span>{common_action_share()}</span>
        </Button>
      )}
    </div>
  )
}

export async function readAttachmentText(
  response: Response,
  maxBytes = MAX_TEXT_ATTACHMENT_PREVIEW_BYTES,
  signal?: AbortSignal,
): Promise<string> {
  return new TextDecoder().decode(await readAttachmentBytes(response, maxBytes, signal))
}

const ATTACHMENT_CATEGORY_LABELS: Record<string, () => string> = {
  image: () => m.community_messages_share_image_short(),
  pdf: () => "PDF",
  document: () => m.community_messages_artifact_doc_desc(),
  spreadsheet: () => m.community_messages_media_kind_spreadsheet(),
  presentation: () => m.community_messages_media_kind_presentation(),
  text: () => m.community_pages_slides_text(),
  code: () => m.community_messages_block_code_title(),
  audio: () => m.community_messages_share_file_kind_audio(),
  video: () => m.community_messages_share_file_kind_video(),
  archive: () => m.community_messages_media_kind_archive(),
  unknown: () => m.community_messages_share_file_kind_file(),
}

export async function readAttachmentBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.ok) {
    if (response.status === 403) throw new Error("You don't have access to this file.")
    if (response.status === 404 || response.status === 410) {
      throw new Error("This file is no longer available.")
    }
    throw new Error("Couldn't open this file. Try again or download it instead.")
  }
  const declaredLength = Number(response.headers.get("content-length"))
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error("This file is too large to preview")
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    if (bytes.byteLength > maxBytes) throw new Error("This file is too large to preview")
    return bytes
  }

  const reader = response.body.getReader()
  let byteLength = 0
  const chunks: Uint8Array[] = []
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
      const { done, value } = await reader.read()
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
      if (done) break
      byteLength += value.byteLength
      if (byteLength > maxBytes) {
        await reader.cancel()
        throw new Error("This file is too large to preview")
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(byteLength)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  } finally {
    if (signal?.aborted) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export function AttachmentPreviewSheet({
  embedded = false,
  attachment,
  quoteSource,
  open,
  onOpenChange,
}: {
  embedded?: boolean
  attachment: FileAttachment | null
  quoteSource?: DesktopPaneQuoteSource
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const owner = useApplicationOwner()
  const registry = useOptionalCommunityDbRegistry()
  const paneItem = useDesktopPaneItem()
  const activeComposer = useActiveSlotComposer(useDesktopSlotId())
  const quoteTarget = useMemo(
    () => (embedded && paneItem?.active && activeComposer
      ? resolveSidepaneQuoteTarget({
          registry,
          quoteSource,
          activeChannelId: activeComposer.channelId,
        })
      : null),
    [activeComposer, embedded, paneItem?.active, quoteSource, registry],
  )
  const handleQuoteBlock = useCallback(
    (block: BlockQuotePayload) => {
      if (!quoteTarget || !activeComposer) return
      activeComposer.insertQuote(buildSidepaneBlockQuote(quoteTarget, block))
    },
    [activeComposer, quoteTarget],
  )
  const markdownBlockActions = useMemo<MessageBlockActionsContextValue>(() => {
    if (!quoteTarget || !activeComposer) return false
    return {
      enabled: true,
      messageId: quoteTarget.messageId,
      ...(quoteTarget.seq !== null ? { messageSeq: quoteTarget.seq } : {}),
      channelId: quoteTarget.channelId,
      ...(quoteTarget.authorId ? { authorId: quoteTarget.authorId } : {}),
      ...(quoteTarget.authorName ? { authorName: quoteTarget.authorName } : {}),
      onQuoteBlock: handleQuoteBlock,
    }
  }, [activeComposer, handleQuoteBlock, quoteTarget])
  const [retained, setRetained] = useState<FileAttachment | null>(null)
  const [retainedData, setRetainedData] = useState<PreviewState | null>(null)
  if (open && attachment && retained !== attachment) {
    setRetained(attachment)
    setRetainedData(null)
  }
  const selected = (open ? attachment : null) ?? retained
  const presentation = selected ? resolveAttachmentPresentation(selected.name, selected.contentType) : null
  const maxBytes = maxAttachmentPreviewBytes(presentation?.previewKind)
  const unavailable = !presentation?.previewKind
    ? m.community_messages_media_cannot_preview_type()
    : selected?.sizeBytes !== undefined && selected.sizeBytes > maxBytes
      ? m.community_messages_media_too_large_preview()
      : null
  const previewGcTime = presentation?.previewKind === "pdf" ? 60_000 : 5 * 60_000
  const previewQueryKey = useMemo(
    () => applicationKey(
      owner,
      "attachment-preview",
      selected?.url ?? null,
      presentation?.previewKind ?? null,
      maxBytes,
    ),
    [maxBytes, owner, presentation?.previewKind, selected?.url],
  )
  const previewEnabled = open && selected !== null && unavailable === null
  useCancelAttachmentPreviewOnClose(owner.queryClient, previewQueryKey, previewEnabled)
  const content = useQuery({
    queryKey: previewQueryKey,
    enabled: previewEnabled,
    gcTime: previewGcTime,
    staleTime: Infinity,
    retry: false,
    queryFn: async ({ signal }) => {
      const token = captureApplicationOwner(owner)
      const assert = () => assertApplicationOwner(token, signal)
      assert()
      if (!selected || !presentation?.previewKind) throw new Error("No attachment selected")
      try {
        const response = await fetchAttachmentResponse(selected.url, {
          signal,
          assertActive: assert,
          authenticationAccount: owner.userId,
          onUnauthorized: () => invalidateApplicationAuthentication(token, signal),
        })
        assert()
        const result = presentation.previewKind === "pdf"
          ? { status: "ready" as const, kind: "pdf" as const, content: await readAttachmentBytes(response, maxBytes, signal), error: null }
          : { status: "ready" as const, kind: "text" as const, content: await readAttachmentText(response, maxBytes, signal), error: null }
        assert()
        return result
      } catch (error) {
        if (error instanceof UnauthorizedError) throw error
        assert()
        throw error
      }
    },
  }, owner.queryClient)
  if (open && content.data && retainedData !== content.data) {
    setRetainedData(content.data)
  }
  const preview: PreviewState = !selected ? IDLE_STATE
    : unavailable ? { status: "error", content: null, error: unavailable }
    : !open ? (retainedData ?? IDLE_STATE)
    : content.isError && !content.isFetching
      ? {
          status: "error",
          content: null,
          error: content.error instanceof Error
            ? content.error.message
            : m.community_messages_media_load_error(),
        }
    : content.data ?? { status: "loading", content: null, error: null }
  const previewMatchId = selected ? (selected.id ?? selected.url) : undefined
  useAnalyticsOpenTimer("media_preview.open", open, true, previewMatchId)
  useFinishAnalyticsTimerOnPaint(
    "media_preview.open",
    Boolean(open && selected && (preview.status === "ready" || preview.status === "error")),
    previewMatchId,
    {
      matchId: previewMatchId,
      chunkReady: open && Boolean(selected),
      waiting: open && Boolean(selected) && preview.status === "loading",
      ...(preview.status === "error"
        ? { outcome: "error" as const, errorCode: unavailable ? "preview_unavailable" : "preview_load_failed" }
        : {}),
    },
  )
  const size = selected
    ? formatAttachmentSize(selected.sizeBytes) || selected.size
    : ""

  return (
    <CommunitySheet
      embedded={embedded}
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) {
          setRetained(null)
          setRetainedData(null)
        }
      }}
      title={selected?.name ?? community_messages_attachment_fallback_title()}
      description={[
        presentation?.category
          ? (ATTACHMENT_CATEGORY_LABELS[presentation.category] ?? ATTACHMENT_CATEGORY_LABELS.unknown)()
          : undefined,
        size,
      ].filter(Boolean).join(" · ")}
      footer={selected && (
        <AttachmentPreviewDownload attachment={selected} />
      )}
      resizable
      closeLabel={m.community_messages_media_close_preview()}
      contentTestId={tid.attachmentPreviewSheet}
      bodyTestId={tid.attachmentPreviewContent}
      bodyClassName={cn(
        "flex min-h-0 flex-col",
        presentation?.previewKind === "pdf" && "overflow-hidden",
        (
          presentation?.previewKind === "code"
          || presentation?.previewKind === "text"
          || presentation?.previewKind === "pdf"
        ) && "h-full p-0 sm:p-0",
      )}
      bodyViewportClassName={
        presentation?.previewKind === "code"
        || presentation?.previewKind === "text"
        || presentation?.previewKind === "pdf"
          ? "overflow-hidden"
          : undefined
      }
    >
      {preview.status === "loading" && (
        <div
          role="status"
          aria-label={community_messages_preview_loading()}
          aria-busy="true"
          className="flex min-h-40 flex-col p-4"
        >
          <span className="sr-only">{community_messages_preview_loading()}</span>
          {presentation?.previewKind === "pdf" ? (
            <div aria-hidden="true" className="mx-auto w-full max-w-2xl space-y-3 rounded-lg border border-border/60 bg-background p-6">
              <Skeleton className="h-5 w-1/3 rounded" />
              <Skeleton className="h-3.5 w-full rounded" />
              <Skeleton className="h-3.5 w-11/12 rounded" />
              <Skeleton className="h-3.5 w-4/5 rounded" />
              <Skeleton className="mt-4 h-32 w-full rounded-md" />
            </div>
          ) : (
            <div aria-hidden="true" className="space-y-2.5">
              {["w-2/5", "w-3/4", "w-3/5", "w-4/5", "w-1/2", "w-2/3"].map((width, index) => (
                <div key={index} className="flex items-center gap-3">
                  <Skeleton className="h-3.5 w-6 shrink-0 rounded" />
                  <Skeleton className={`h-3.5 ${width} rounded`} />
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {preview.status === "error" && (
        <div role="alert" className="flex flex-1 flex-col px-4">
          <EmptyState
            icon={FileWarning}
            label={community_messages_preview_unavailable()}
            description={preview.error}
          />
        </div>
      )}
      {preview.status === "ready" && preview.kind === "text" && presentation?.previewKind === "markdown" && (
        <div data-sidepane-quote-body="markdown">
          <MessageBlockActionsContext value={markdownBlockActions}>
            <MessageBody
              messageId={selected?.id ? `attachment:${selected.id}` : undefined}
              text={preview.content}
            />
          </MessageBlockActionsContext>
        </div>
      )}
      {preview.status === "ready" && preview.kind === "text" && presentation?.previewKind !== "markdown" && (
        <CodePreview loadControl={{ active: open }} content={preview.content} language={presentation?.shikiLanguage ?? null} />
      )}
      {preview.status === "ready" && preview.kind === "pdf" && (
        <PdfPreview loadControl={{ active: open }} data={preview.content} />
      )}
    </CommunitySheet>
  )
}
