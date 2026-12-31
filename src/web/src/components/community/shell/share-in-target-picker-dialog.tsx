"use client"

import { useMemo, useState } from "react"
import { auth_state_sending } from "#paraglide/messages/auth_state_sending"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_optional_note_aria } from "#paraglide/messages/common_optional_note_aria"
import { common_optional_note_placeholder } from "#paraglide/messages/common_optional_note_placeholder"
import { community_shell_feedback_send } from "#paraglide/messages/community_shell_feedback_send"
import { community_shell_share_load_failed } from "#paraglide/messages/community_shell_share_load_failed"
import { community_shell_share_title } from "#paraglide/messages/community_shell_share_title"
import { isImeConfirming } from "@/lib/ime"
import {
  FileIcon,
  FileSpreadsheet,
  FileText,
  Link2,
  MessageSquare,
  TriangleAlertIcon,
} from "@/components/icons/lucide"
import {
  buildPreviewConversationPickerData,
  ConversationPickerBody,
  PickerTargetFooterSummary,
  selectSinglePickerTarget,
  type ConversationPickerPreviewSource,
  type ConversationPickerViewData,
} from "@/components/community/messages/conversation-picker-body"
import { PeoplePickerHeader } from "@/components/community/people-picker"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { useForwardPicker, type ForwardTarget } from "@/hooks/community/use-forward-picker"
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

type ShareInScope = "dms" | string

type ShareInPreviewProps = ConversationPickerPreviewSource & Readonly<{
  items?: readonly PreparedShareInItem[]
  initialScope?: ShareInScope
  initialSelectedId?: string
  initialNote?: string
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
              <img
                src={item.thumbnailUrl}
                alt={item.meta.name}
                className="size-full object-cover"
              />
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
              <span className="mt-0.5 block truncate text-2xs text-muted-foreground">
                {urlMeta.path}
              </span>
            </span>
          ) : (
            <span className="line-clamp-2 min-w-0 flex-1 leading-snug text-foreground">
              {snippet}
            </span>
          )}
        </div>
      )}
    </div>
  )
}

function ShareInTargetPickerView({
  open,
  batch,
  picker,
  activeScope,
  onActiveScopeChange,
  query,
  onQueryChange,
  selectedTarget,
  onSelectTarget,
  items,
  preparing,
  preparationError,
  note,
  onNoteChange,
  sending,
  onSend,
  onCancel,
}: {
  open: boolean
  batch: ShareInBatch
  picker: ConversationPickerViewData
  activeScope: ShareInScope
  onActiveScopeChange: (scope: ShareInScope) => void
  query: string
  onQueryChange: (value: string) => void
  selectedTarget: ForwardTarget | null
  onSelectTarget: (target: ForwardTarget) => void
  items: readonly PreparedShareInItem[]
  preparing: boolean
  preparationError: string | null
  note: string
  onNoteChange: (value: string) => void
  sending: boolean
  onSend: () => void
  onCancel: () => void
}) {
  const sendDisabled = sending || preparing || Boolean(preparationError) || !selectedTarget?.canWrite

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen && !sending) onCancel() }}>
      <DialogContent
        data-testid={tid.shareInDialog}
        data-own-padding=""
        className="flex h-[calc(var(--app-overlay-safe-height,100dvh)*0.9)] max-h-[calc(var(--app-overlay-safe-height,100dvh)-2rem)] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-132"
      >
        <PeoplePickerHeader title={community_shell_share_title()} />

        <ConversationPickerBody
          open={open}
          picker={picker}
          query={query}
          onQueryChange={onQueryChange}
          activeScope={activeScope}
          onActiveScopeChange={onActiveScopeChange}
          isSelected={(id) => selectedTarget?.id === id}
          onSelect={onSelectTarget}
          disabled={sending}
          slotPrefix="share-in"
          searchTestId={tid.shareInSearchInput}
          searchPlaceholder="Search"
          searchAriaLabel="Search"
          targetTestId={tid.shareInTarget}
          quickPickTestId={(id) => `share-in-quick-pick-${id}`}
          railDmsTestId="share-in-rail-dms"
          railServerTestId={(id) => `share-in-rail-server-${id}`}
          emptySearchText="No matching chats"
          emptyDmsText="No direct messages"
          emptyChannelsText="No channels"
        />

        <div className="shrink-0 space-y-2.5 px-5 pt-3 pb-4">
          <ShareInPreviewStrip batch={batch} items={items} />
          {preparationError && (
            <div className="text-xs text-destructive">
              <span>{preparationError}</span>
            </div>
          )}

          <Input
            data-testid={tid.shareInMessageInput}
            value={note}
            onChange={(event) => onNoteChange(event.target.value)}
            placeholder={common_optional_note_placeholder()}
            maxLength={500}
            aria-label={common_optional_note_aria()}
            disabled={sending}
            className="h-9 rounded-xl text-sm"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !isImeConfirming(event) && !sendDisabled) {
                event.preventDefault()
                onSend()
              }
            }}
          />

          <DialogFooter className="flex-row items-center justify-between gap-2 p-0 sm:justify-between">
            <PickerTargetFooterSummary target={selectedTarget} />
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" variant="outline" onClick={onCancel} disabled={sending}>
                {common_action_cancel()}
              </Button>
              <Button
                type="button"
                data-testid={tid.shareInSend}
                loading={sending}
                loadingText={auth_state_sending()}
                disabled={sendDisabled}
                onClick={onSend}
                className="gap-1.5"
              >
                <span>{community_shell_feedback_send()}</span>
              </Button>
            </div>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function PreviewShareInTargetPickerDialog({
  open,
  batch,
  onDiscard,
  preview,
}: ShareInTargetPickerDialogProps & { preview: ShareInPreviewProps }) {
  const [query, setQuery] = useState("")
  const [activeScope, setActiveScope] = useState<ShareInScope>(preview.initialScope ?? "dms")
  const [note, setNote] = useState(preview.initialNote ?? "")
  const [selectedTarget, setSelectedTarget] = useState<ForwardTarget | null>(() => {
    if (!preview.initialSelectedId) return null
    const allTargets = [
      ...preview.quickPickTargets,
      ...preview.dmTargets,
      ...Object.values(preview.channelsByServer).flat(),
    ]
    const match = allTargets.find((target) => target.id === preview.initialSelectedId)
    return match?.canWrite ? match : null
  })

  const picker = useMemo(
    () => buildPreviewConversationPickerData(preview, query, activeScope),
    [activeScope, preview, query],
  )
  const previewItems = useMemo<readonly PreparedShareInItem[]>(
    () => preview.items ?? batch.files.map((meta) => ({
      meta, file: null, thumbnailUrl: null, thumbnailBlob: null, preparing: false, failed: false,
    })),
    [batch.files, preview.items],
  )

  return (
    <ShareInTargetPickerView
      open={open}
      batch={batch}
      picker={picker}
      activeScope={activeScope}
      onActiveScopeChange={setActiveScope}
      query={query}
      onQueryChange={setQuery}
      selectedTarget={selectedTarget}
      onSelectTarget={(t) => setSelectedTarget((cur) => selectSinglePickerTarget(cur, t))}
      items={previewItems}
      preparing={false}
      preparationError={null}
      note={note}
      onNoteChange={setNote}
      sending={Boolean(preview.sending)}
      onSend={() => {
        if (selectedTarget) void preview.onSend?.(selectedTarget, note)
      }}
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
  const [query, setQuery] = useState("")
  const [activeScope, setActiveScope] = useState<ShareInScope>("dms")
  const [note, setNote] = useState("")
  const [selectedTarget, setSelectedTarget] = useState<ForwardTarget | null>(null)
  const picker = useForwardPicker({ open, query, activeScope })
  const session = useMobileShareInSession({ batch, author, onComplete, onDiscard })

  const handleSend = () => {
    if (!selectedTarget) return
    void session.sendToTarget(selectedTarget, note)
  }

  return (
    <ShareInTargetPickerView
      open={open}
      batch={batch}
      picker={picker}
      activeScope={activeScope}
      onActiveScopeChange={setActiveScope}
      query={query}
      onQueryChange={setQuery}
      selectedTarget={selectedTarget}
      onSelectTarget={(t) => setSelectedTarget((cur) => selectSinglePickerTarget(cur, t))}
      items={session.items}
      preparing={session.preparing}
      preparationError={session.preparationError}
      note={note}
      onNoteChange={setNote}
      sending={session.sending}
      onSend={handleSend}
      onCancel={session.cancel}
    />
  )
}

export function ShareInTargetPickerDialog(props: ShareInTargetPickerDialogProps) {
  if (props.preview) {
    return <PreviewShareInTargetPickerDialog {...props} preview={props.preview} />
  }
  return <LiveShareInTargetPickerDialog {...props} />
}
