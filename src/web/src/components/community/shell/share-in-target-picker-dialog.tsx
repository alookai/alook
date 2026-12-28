"use client"

import { useMemo, useState } from "react"
import {
  FileIcon,
  FileSpreadsheet,
  FileText,
  Link2,
  Loader2,
  MessageSquare,
  TriangleAlertIcon,
} from "@/components/icons/lucide"
import {
  buildPreviewConversationPickerData,
  ConversationPickerBody,
  type ConversationPickerPreviewSource,
  type ConversationPickerViewData,
} from "@/components/community/messages/conversation-picker-body"
import { PeoplePickerHeader } from "@/components/community/people-picker"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useForwardPicker, type ForwardTarget } from "@/hooks/community/use-forward-picker"
import {
  formatShareInFileSize,
  useMobileShareInSession,
  type PreparedShareInItem,
  type ShareInAuthor,
} from "@/hooks/community/use-mobile-share-in"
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

function shareInFileExtension(name: string): string | null {
  const dot = name.lastIndexOf(".")
  if (dot <= 0 || dot >= name.length - 1) return null
  const ext = name.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, "").toUpperCase()
  return ext.length >= 1 && ext.length <= 5 ? ext : null
}

function ShareInFileGlyph({ name, mime }: { name: string; mime: string }) {
  const ext = shareInFileExtension(name)
  const lowerMime = mime.toLowerCase()
  if (ext === "CSV" || ext === "XLS" || ext === "XLSX" || lowerMime.includes("spreadsheet")) {
    return <FileSpreadsheet className="size-4 text-muted-foreground" aria-hidden />
  }
  if (
    ext === "PDF"
    || ext === "MD"
    || ext === "TXT"
    || ext === "DOC"
    || ext === "DOCX"
    || lowerMime.startsWith("text/")
    || lowerMime === "application/pdf"
  ) {
    return <FileText className="size-4 text-muted-foreground" aria-hidden />
  }
  return <FileIcon className="size-4 text-muted-foreground" aria-hidden />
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
              className="flex size-13 shrink-0 items-center justify-center rounded-xl bg-muted/65 text-muted-foreground dark:bg-white/7"
            >
              <Loader2 className="size-4 animate-spin" aria-hidden />
            </div>
          )
        }
        if (item.failed) {
          return (
            <div
              key={item.meta.fileId}
              className="flex h-13 max-w-52 shrink-0 items-center gap-2.5 rounded-xl bg-destructive/10 px-2.5 text-xs"
            >
              <span className="grid size-8.5 shrink-0 place-items-center rounded-lg bg-destructive/15 text-destructive">
                <TriangleAlertIcon className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-foreground">{item.meta.name}</span>
                <span className="mt-0.5 block truncate text-2xs text-destructive">
                  Couldn’t load
                </span>
              </span>
            </div>
          )
        }
        if (item.thumbnailUrl) {
          return (
            <div
              key={item.meta.fileId}
              className="relative size-13 shrink-0 overflow-hidden rounded-xl bg-muted/60 ring-1 ring-foreground/10 dark:ring-white/12"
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
        const ext = shareInFileExtension(item.meta.name)
        const sizeText = formatShareInFileSize(item.meta.bytes)
        return (
          <div
            key={item.meta.fileId}
            className="flex h-13 max-w-52 shrink-0 items-center gap-2.5 rounded-xl bg-muted/65 px-2.5 text-xs dark:bg-white/7"
          >
            <span className="grid size-8.5 shrink-0 place-items-center rounded-lg bg-background/85 dark:bg-white/8">
              <ShareInFileGlyph name={item.meta.name} mime={item.meta.mime} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-foreground">{item.meta.name}</span>
              <span className="mt-0.5 block truncate text-2xs tabular-nums text-muted-foreground">
                {ext ? `${ext} · ${sizeText}` : sizeText}
              </span>
            </span>
          </div>
        )
      })}

      {snippet && (
        <div className="flex h-13 min-w-0 max-w-64 shrink-0 items-center gap-2.5 rounded-xl bg-muted/65 px-2.5 text-xs dark:bg-white/7">
          <span className="grid size-8.5 shrink-0 place-items-center rounded-lg bg-background/85 dark:bg-white/8">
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

function targetLabel(target: ForwardTarget): string {
  return target.kind === "channel" ? `/${target.label}` : target.label
}

function selectSingleTarget(
  current: ForwardTarget | null,
  target: ForwardTarget,
): ForwardTarget | null {
  if (!target.canWrite) return current
  return current?.id === target.id ? null : target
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
        <PeoplePickerHeader title="Share to" />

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
            placeholder="Add a note (optional)"
            maxLength={500}
            aria-label="Optional note"
            disabled={sending}
            className="h-9 rounded-xl text-sm"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !sendDisabled) {
                event.preventDefault()
                onSend()
              }
            }}
          />

          <DialogFooter className="flex-row items-center justify-between gap-2 p-0 sm:justify-between">
            <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {selectedTarget ? (
                <span>
                  To{" "}
                  <span className="font-semibold text-foreground">
                    {targetLabel(selectedTarget)}
                  </span>
                  {selectedTarget.kind === "thread" && selectedTarget.subtitle
                    ? ` · ${selectedTarget.subtitle}`
                    : selectedTarget.serverName
                      ? ` · ${selectedTarget.serverName}`
                      : ""}
                </span>
              ) : (
                <span>Select a DM or channel</span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" variant="outline" onClick={onCancel} disabled={sending}>
                Cancel
              </Button>
              <Button
                type="button"
                data-testid={tid.shareInSend}
                disabled={sendDisabled}
                onClick={onSend}
                className="gap-1.5"
              >
                {sending ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
                <span>{sending ? "Sending" : "Send"}</span>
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
      onSelectTarget={(t) => setSelectedTarget((cur) => selectSingleTarget(cur, t))}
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
      onSelectTarget={(t) => setSelectedTarget((cur) => selectSingleTarget(cur, t))}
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
