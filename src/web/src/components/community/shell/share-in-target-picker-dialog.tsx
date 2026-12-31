"use client"

import { community_shell_share_load_failed } from "#paraglide/messages/community_shell_share_load_failed"
import { community_shell_share_title } from "#paraglide/messages/community_shell_share_title"
import { useMemo } from "react"
import {
  FileIcon,
  FileSpreadsheet,
  FileText,
  Link2,
  MessageSquare,
  TriangleAlertIcon,
} from "@/components/icons/lucide"
import {
  ConversationPickerDialogShell,
  type ConversationPickerDialogPreview,
} from "@/components/community/messages/conversation-picker-dialog-shell"
import { Spinner } from "@/components/ui/spinner"
import type { ForwardTarget } from "@/hooks/community/use-forward-picker"
import {
  formatShareInFileSize,
  useMobileShareInSession,
  type PreparedShareInItem,
  type ShareInAuthor,
} from "@/hooks/community/use-mobile-share-in"
import {
  resolveAttachmentPresentation,
  type AttachmentCategory,
} from "@/lib/community/media/attachment-presentation"
import { composeShareInDraftText, type ShareInBatch } from "@/lib/community/share-in/mobile-share-in"
import { tid } from "@/lib/community/testids"

type ShareInPreviewProps = ConversationPickerDialogPreview & Readonly<{
  items?: readonly PreparedShareInItem[]
  sending?: boolean
  onSend?: (target: ForwardTarget, optionalMessage: string) => Promise<boolean> | void
}>

export type ShareInTargetPickerDialogProps = Readonly<{
  open: boolean
  batch: ShareInBatch
  author: ShareInAuthor
  onComplete: (batchId: string) => Promise<void>
  onDiscard: (batchId: string) => Promise<void>
  preview?: ShareInPreviewProps
}>

const SHARE_IN_CATEGORY_LABELS: Readonly<Partial<Record<AttachmentCategory, string>>> = {
  pdf: "PDF", document: "DOC", spreadsheet: "SHEET", presentation: "SLIDES",
  text: "TEXT", code: "CODE", audio: "AUDIO", video: "VIDEO", archive: "ARCHIVE",
}

function ShareInCategoryIcon({ category }: { category: AttachmentCategory }) {
  const Icon = category === "spreadsheet"
    ? FileSpreadsheet
    : category === "pdf" || category === "document" || category === "text"
      ? FileText
      : FileIcon
  return <Icon className="size-4 text-muted-foreground" aria-hidden />
}

function formatShareInUrlMeta(rawUrl: string): { host: string; path: string } {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.replace(/^www\./i, "")
    const path = `${parsed.pathname}${parsed.search}`.replace(/\/$/, "")
    return { host, path: path && path !== "/" ? path : rawUrl }
  } catch {
    return { host: "Link", path: rawUrl }
  }
}

function ShareInPreviewStrip({
  batch,
  items,
}: {
  batch: ShareInBatch
  items: readonly PreparedShareInItem[]
}) {
  const snippet = composeShareInDraftText(batch).replace(/\s+/g, " ").trim()
  const isLinkOnly = Boolean(batch.url) && !batch.text
  const urlMeta = isLinkOnly && batch.url ? formatShareInUrlMeta(batch.url) : null
  if (items.length === 0 && !snippet) return null

  return (
    <div
      data-testid={tid.shareInPayloadSummary}
      className="flex items-center gap-2 overflow-x-auto overscroll-x-contain py-0.5 scrollbar-none"
    >
      {items.map((item) => {
        if (item.preparing) {
          return (
            <div
              key={item.meta.fileId}
              className={
                "flex size-12 shrink-0 items-center justify-center rounded-xl "
                + "bg-muted/60 text-muted-foreground dark:bg-white/10"
              }
            >
              <Spinner />
            </div>
          )
        }
        if (item.failed) {
          return (
            <div
              key={item.meta.fileId}
              className="flex h-12 max-w-52 shrink-0 items-center gap-2.5 rounded-xl bg-destructive/10 px-2.5 text-xs"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-destructive/15 text-destructive">
                <TriangleAlertIcon className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-foreground">{item.meta.name}</span>
                <span className="mt-0.5 block truncate text-2xs text-destructive">
                  {community_shell_share_load_failed()}
                </span>
              </span>
            </div>
          )
        }
        if (item.thumbnailUrl) {
          return (
            <div
              key={item.meta.fileId}
              className="relative size-12 shrink-0 overflow-hidden rounded-xl bg-muted/60 ring-1 ring-foreground/10"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={item.thumbnailUrl} alt={item.meta.name} className="size-full object-cover" />
            </div>
          )
        }
        const { category } = resolveAttachmentPresentation(item.meta.name, item.meta.mime)
        const categoryLabel = SHARE_IN_CATEGORY_LABELS[category]
        const sizeText = formatShareInFileSize(item.meta.bytes)
        return (
          <div
            key={item.meta.fileId}
            className={
              "flex h-12 max-w-52 shrink-0 items-center gap-2.5 rounded-xl "
              + "bg-muted/60 px-2.5 text-xs dark:bg-white/10"
            }
          >
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-background/80 dark:bg-white/5">
              <ShareInCategoryIcon category={category} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-foreground">{item.meta.name}</span>
              <span className="mt-0.5 block truncate text-2xs tabular-nums text-muted-foreground">
                {categoryLabel ? `${categoryLabel} · ${sizeText}` : sizeText}
              </span>
            </span>
          </div>
        )
      })}

      {snippet && (
        <div
          className={
            "flex h-12 min-w-0 max-w-64 shrink-0 items-center gap-2.5 rounded-xl "
            + "bg-muted/60 px-2.5 text-xs dark:bg-white/10"
          }
        >
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-background/80 dark:bg-white/5">
            {isLinkOnly ? (
              <Link2 className="size-4 text-primary" aria-hidden />
            ) : (
              <MessageSquare className="size-4 text-muted-foreground" aria-hidden />
            )}
          </span>
          {urlMeta ? (
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-foreground">{urlMeta.host}</span>
              <span className="mt-0.5 block truncate text-2xs text-muted-foreground">{urlMeta.path}</span>
            </span>
          ) : (
            <span className="line-clamp-2 min-w-0 flex-1 leading-snug text-foreground">{snippet}</span>
          )}
        </div>
      )}
    </div>
  )
}

function ShareInDialogShell(opts: {
  open: boolean
  batch: ShareInBatch
  items: readonly PreparedShareInItem[]
  preparing: boolean
  preparationError: string | null
  sending: boolean
  previewData?: ConversationPickerDialogPreview
  onSend: (target: ForwardTarget, note: string) => void
  onCancel: () => void
}) {
  return (
    <ConversationPickerDialogShell
      open={opts.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) opts.onCancel()
      }}
      title={community_shell_share_title()}
      slotPrefix="share-in"
      dialogAttrs={{ "data-testid": tid.shareInDialog }}
      searchTestId={tid.shareInSearchInput}
      searchPlaceholder="Search"
      searchAriaLabel="Search"
      targetTestId={tid.shareInTarget}
      emptySearchText="No matching chats"
      emptyDmsText="No direct messages"
      emptyChannelsText="No channels"
      footerTop={(
        <>
          <ShareInPreviewStrip batch={opts.batch} items={opts.items} />
          {opts.preparationError && (
            <div className="text-xs text-destructive">
              <span>{opts.preparationError}</span>
            </div>
          )}
        </>
      )}
      noteAttrs={{ "data-testid": tid.shareInMessageInput }}
      submitAttrs={{ "data-testid": tid.shareInSend }}
      submitting={opts.sending}
      submitBlocked={opts.preparing || Boolean(opts.preparationError)}
      onSubmit={opts.onSend}
      previewData={opts.previewData}
    />
  )
}

function PreviewShareInTargetPickerDialog({
  open,
  batch,
  onDiscard,
  preview,
}: ShareInTargetPickerDialogProps & { preview: ShareInPreviewProps }) {
  const previewItems = useMemo<readonly PreparedShareInItem[]>(
    () => preview.items ?? batch.files.map((meta) => ({
      meta, file: null, thumbnailUrl: null, thumbnailBlob: null, preparing: false, failed: false,
    })),
    [batch.files, preview.items],
  )
  return (
    <ShareInDialogShell
      open={open}
      batch={batch}
      items={previewItems}
      preparing={false}
      preparationError={null}
      sending={Boolean(preview.sending)}
      previewData={preview}
      onSend={(target, note) => { void preview.onSend?.(target, note) }}
      onCancel={() => { void onDiscard(batch.batchId) }}
    />
  )
}

function LiveShareInTargetPickerDialog({
  open,
  batch,
  author,
  onComplete,
  onDiscard,
}: ShareInTargetPickerDialogProps) {
  const session = useMobileShareInSession({ batch, author, onComplete, onDiscard })
  return (
    <ShareInDialogShell
      open={open}
      batch={batch}
      items={session.items}
      preparing={session.preparing}
      preparationError={session.preparationError}
      sending={session.sending}
      onSend={(target, note) => { void session.sendToTarget(target, note) }}
      onCancel={session.cancel}
    />
  )
}

export function ShareInTargetPickerDialog(props: ShareInTargetPickerDialogProps) {
  return props.preview
    ? <PreviewShareInTargetPickerDialog {...props} preview={props.preview} />
    : <LiveShareInTargetPickerDialog {...props} />
}
