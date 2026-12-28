"use client"

import { useMemo, useState } from "react"
import { Forward } from "lucide-react"
import { Loader2 } from "@/components/icons/lucide"
import { PeoplePickerHeader } from "@/components/community/people-picker"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useForwardMessages } from "@/hooks/community/mutations/forward"
import {
  useForwardPicker,
  type ForwardServerOption,
  type ForwardTarget,
} from "@/hooks/community/use-forward-picker"
import { toastApiError } from "@/lib/api/client"
import type { RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { toast } from "sonner"
import {
  buildPreviewConversationPickerData,
  ConversationPickerBody,
  type ConversationPickerViewData,
} from "./conversation-picker-body"

export interface ForwardMessageDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sourceChannelId: string
  messages: readonly RenderMsg[]
  onForwarded?: (target: ForwardTarget) => void
  previewData?: {
    quickPickTargets: ForwardTarget[]
    dmTargets: ForwardTarget[]
    servers: ForwardServerOption[]
    channelsByServer: Record<string, ForwardTarget[]>
  }
}

type ForwardScope = "dms" | string

function targetToastLabel(target: ForwardTarget): string {
  if (target.kind === "channel") return `/${target.label}`
  return target.label
}

function summarizeSourceMessages(messages: readonly RenderMsg[]): string {
  if (messages.length === 0) return ""
  return messages.length === 1
    ? "1 message selected"
    : `${messages.length} messages selected`
}

export function ForwardMessageDialog(props: ForwardMessageDialogProps) {
  if (props.previewData) {
    return <PreviewForwardMessageDialog {...props} previewData={props.previewData} />
  }
  return <LiveForwardMessageDialog {...props} />
}

function PreviewForwardMessageDialog({
  open,
  onOpenChange,
  messages,
  onForwarded,
  previewData,
}: ForwardMessageDialogProps & {
  previewData: NonNullable<ForwardMessageDialogProps["previewData"]>
}) {
  const [query, setQuery] = useState("")
  const [activeScope, setActiveScope] = useState<ForwardScope>("dms")

  const picker = useMemo(
    () => buildPreviewConversationPickerData(previewData, query, activeScope),
    [activeScope, previewData, query],
  )

  return (
    <ForwardMessageDialogView
      open={open}
      onOpenChange={onOpenChange}
      messages={messages}
      picker={picker}
      query={query}
      onQueryChange={setQuery}
      activeScope={activeScope}
      onActiveScopeChange={setActiveScope}
      submitting={false}
      onSubmitTarget={async (target) => {
        toast.success(`Forwarded to ${targetToastLabel(target)}`)
        onForwarded?.(target)
        return true
      }}
    />
  )
}

function LiveForwardMessageDialog({
  open,
  onOpenChange,
  sourceChannelId,
  messages,
  onForwarded,
}: ForwardMessageDialogProps) {
  const [query, setQuery] = useState("")
  const [activeScope, setActiveScope] = useState<ForwardScope>("dms")
  const forwardMutation = useForwardMessages()
  const picker = useForwardPicker({
    open,
    query,
    activeScope,
  })

  return (
    <ForwardMessageDialogView
      open={open}
      onOpenChange={onOpenChange}
      messages={messages}
      picker={picker}
      query={query}
      onQueryChange={setQuery}
      activeScope={activeScope}
      onActiveScopeChange={setActiveScope}
      submitting={forwardMutation.isPending}
      onSubmitTarget={async (target, comment) => {
        try {
          await forwardMutation.mutateAsync({
            sourceChannelId,
            targetChannelId: target.id,
            messageIds: messages.map((m) => m.id),
            comment,
          })
          toast.success(`Forwarded to ${targetToastLabel(target)}`)
          onForwarded?.(target)
          return true
        } catch (error) {
          toastApiError(error, "Failed to forward message")
          return false
        }
      }}
    />
  )
}

function ForwardMessageDialogView({
  open,
  onOpenChange,
  messages,
  picker,
  query,
  onQueryChange,
  activeScope,
  onActiveScopeChange,
  submitting,
  onSubmitTarget,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  messages: readonly RenderMsg[]
  picker: ConversationPickerViewData
  query: string
  onQueryChange: (value: string) => void
  activeScope: ForwardScope
  onActiveScopeChange: (scope: ForwardScope) => void
  submitting: boolean
  onSubmitTarget: (target: ForwardTarget, comment?: string) => Promise<boolean>
}) {
  const [selectedTarget, setSelectedTarget] = useState<ForwardTarget | null>(null)
  const [note, setNote] = useState("")

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (submitting) return
      onQueryChange("")
      setNote("")
      setSelectedTarget(null)
      onActiveScopeChange("dms")
    }
    onOpenChange(nextOpen)
  }

  const titleText = messages.length > 1
    ? "Forward messages"
    : "Forward message"
  const summaryText = summarizeSourceMessages(messages)

  const handleSubmit = async () => {
    if (!selectedTarget || !selectedTarget.canWrite || messages.length === 0 || submitting) return
    const ok = await onSubmitTarget(selectedTarget, note.trim() || undefined)
    if (ok) {
      handleOpenChange(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-testid={tid.forwardDialog}
        data-own-padding=""
        className="flex h-[calc(var(--app-overlay-safe-height,100dvh)*0.9)] max-h-[calc(var(--app-overlay-safe-height,100dvh)-2rem)] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-132"
      >
        <PeoplePickerHeader title={titleText} subtitle={summaryText} />

        <ConversationPickerBody
          open={open}
          picker={picker}
          query={query}
          onQueryChange={onQueryChange}
          activeScope={activeScope}
          onActiveScopeChange={onActiveScopeChange}
          isSelected={(id) => selectedTarget?.id === id}
          onSelect={setSelectedTarget}
          slotPrefix="forward"
          searchTestId={tid.forwardSearchInput}
          searchPlaceholder="Search DMs, groups, or channels"
          searchAriaLabel="Search destinations"
          targetTestId={(id) => `forward-target-${id}`}
          quickPickTestId={(id) => `forward-quick-pick-${id}`}
          railDmsTestId="forward-rail-dms"
          railServerTestId={(id) => `forward-rail-server-${id}`}
          emptySearchText="No matching DMs or channels."
          emptyDmsText="No direct messages yet."
          emptyChannelsText={`No channels available in ${picker.activeServer?.name ?? "this server"}.`}
        />

        <div className="shrink-0 space-y-2.5 px-5 pt-3 pb-4">
          <Input
            data-testid={tid.forwardNoteInput}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Add a note (optional)"
            maxLength={500}
            aria-label="Optional note"
            className="h-9 rounded-xl text-sm"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && selectedTarget?.canWrite) {
                event.preventDefault()
                void handleSubmit()
              }
            }}
          />

          <DialogFooter className="flex-row items-center justify-between gap-2 p-0 sm:justify-between">
            <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {selectedTarget ? (
                <span>
                  To{" "}
                  <span className="font-semibold text-foreground">
                    {targetToastLabel(selectedTarget)}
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
              <Button
                type="button"
                variant="outline"
                onClick={() => handleOpenChange(false)}
                disabled={submitting}
              >
                Cancel
              </Button>
              <Button
                type="button"
                data-testid={tid.forwardSubmitButton}
                disabled={!selectedTarget || !selectedTarget.canWrite || submitting}
                onClick={() => { void handleSubmit() }}
                className="gap-1.5"
              >
                {submitting ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Forward className="size-4" />
                )}
                <span>Forward</span>
              </Button>
            </div>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  )
}
