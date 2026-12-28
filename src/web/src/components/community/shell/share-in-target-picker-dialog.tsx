"use client"

import { useMemo, useState } from "react"
import { FileText, Link2, Loader2, MessageSquare } from "@/components/icons/lucide"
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
  initialSelectedIds?: readonly string[]
  initialNote?: string
  sending?: boolean
  onSend?: (
    targets: readonly ForwardTarget[],
    optionalMessage: string,
  ) => Promise<{ readonly failedIds: readonly string[] }> | void
}>

export type ShareInTargetPickerDialogProps = Readonly<{
  open: boolean
  batch: ShareInBatch
  author: ShareInAuthor
  onComplete: (batchId: string) => Promise<void>
  onDiscard: (batchId: string) => Promise<void>
  preview?: ShareInPreviewProps
}>

function ShareInPreviewStrip({
  batch,
  items,
}: {
  batch: ShareInBatch
  items: readonly PreparedShareInItem[]
}) {
  const snippet = composeShareInDraftText(batch).replace(/\s+/g, " ").trim()
  const isLinkOnly = Boolean(batch.url) && !batch.text
  if (items.length === 0 && !snippet) return null

  return (
    <div
      data-testid={tid.shareInPayloadSummary}
      className="flex items-center gap-2 overflow-x-auto pb-0.5 scrollbar-none"
    >
      {items.map((item) => {
        if (item.preparing) {
          return (
            <div
              key={item.meta.fileId}
              className="flex size-14 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/40 text-muted-foreground"
            >
              <Loader2 className="size-4 animate-spin" aria-hidden />
            </div>
          )
        }
        if (item.thumbnailUrl) {
          return (
            <div
              key={item.meta.fileId}
              className="relative size-14 shrink-0 overflow-hidden rounded-lg border border-border/60 bg-muted/40"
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
        return (
          <div
            key={item.meta.fileId}
            className="flex h-11 max-w-52 shrink-0 items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-2.5 text-xs"
          >
            <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-foreground">{item.meta.name}</span>
              <span className="block truncate text-muted-foreground">
                {formatShareInFileSize(item.meta.bytes)}
              </span>
            </span>
          </div>
        )
      })}

      {snippet && (
        <div className="flex h-11 min-w-0 max-w-full shrink-0 items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-2.5 text-xs text-foreground">
          {isLinkOnly ? (
            <Link2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          ) : (
            <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          )}
          <span className="max-w-56 truncate">{snippet}</span>
        </div>
      )}
    </div>
  )
}

function toggleTargetSelection(
  current: ReadonlyMap<string, ForwardTarget>,
  target: ForwardTarget,
): ReadonlyMap<string, ForwardTarget> {
  if (!target.canWrite) return current
  const next = new Map(current)
  if (next.has(target.id)) next.delete(target.id)
  else next.set(target.id, target)
  return next
}

function ShareInTargetPickerView({
  open,
  batch,
  picker,
  activeScope,
  onActiveScopeChange,
  query,
  onQueryChange,
  selectedTargets,
  onToggleTarget,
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
  selectedTargets: ReadonlyMap<string, ForwardTarget>
  onToggleTarget: (target: ForwardTarget) => void
  items: readonly PreparedShareInItem[]
  preparing: boolean
  preparationError: string | null
  note: string
  onNoteChange: (value: string) => void
  sending: boolean
  onSend: () => void
  onCancel: () => void
}) {
  const selectedList = useMemo(() => [...selectedTargets.values()], [selectedTargets])
  const sendDisabled = sending || preparing || Boolean(preparationError) || selectedList.length === 0
  const onlyTarget = selectedList.length === 1 ? selectedList[0] : undefined
  const summary = onlyTarget
    ? (onlyTarget.kind === "channel" ? `/${onlyTarget.label}` : onlyTarget.label)
    : selectedList.length > 1
      ? `${selectedList.length} selected`
      : ""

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
          isSelected={(id) => selectedTargets.has(id)}
          onSelect={onToggleTarget}
          multiSelect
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
              {summary ? <span className="font-medium text-foreground">{summary}</span> : null}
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
  const [selectedTargets, setSelectedTargets] = useState<ReadonlyMap<string, ForwardTarget>>(() => {
    const byId = new Map<string, ForwardTarget>()
    for (const target of [
      ...preview.quickPickTargets,
      ...preview.dmTargets,
      ...Object.values(preview.channelsByServer).flat(),
    ]) {
      byId.set(target.id, target)
    }
    const initial = new Map<string, ForwardTarget>()
    for (const id of preview.initialSelectedIds ?? []) {
      const target = byId.get(id)
      if (target?.canWrite) initial.set(target.id, target)
    }
    return initial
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
      selectedTargets={selectedTargets}
      onToggleTarget={(t) => setSelectedTargets((cur) => toggleTargetSelection(cur, t))}
      items={previewItems}
      preparing={false}
      preparationError={null}
      note={note}
      onNoteChange={setNote}
      sending={Boolean(preview.sending)}
      onSend={() => { void preview.onSend?.([...selectedTargets.values()], note) }}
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
  const [selectedTargets, setSelectedTargets] = useState<ReadonlyMap<string, ForwardTarget>>(
    () => new Map(),
  )
  const picker = useForwardPicker({ open, query, activeScope })
  const session = useMobileShareInSession({ batch, author, onComplete, onDiscard })

  const handleSend = () => {
    void session.sendToTargets([...selectedTargets.values()], note).then(({ failedIds }) => {
      const failedSet = new Set(failedIds)
      setSelectedTargets((current) => new Map([...current].filter(([id]) => failedSet.has(id))))
    })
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
      selectedTargets={selectedTargets}
      onToggleTarget={(t) => setSelectedTargets((cur) => toggleTargetSelection(cur, t))}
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
