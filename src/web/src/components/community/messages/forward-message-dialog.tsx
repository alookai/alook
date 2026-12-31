"use client"

import { community_messages_action_forward } from "#paraglide/messages/community_messages_action_forward"
import { community_messages_forward_forwarding } from "#paraglide/messages/community_messages_forward_forwarding"
import { Forward } from "lucide-react"
import { toast } from "sonner"
import { useForwardMessages } from "@/hooks/community/mutations/forward"
import type { ForwardServerOption, ForwardTarget } from "@/hooks/community/use-forward-picker"
import { toastApiError } from "@/lib/api/client"
import type { RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { formatPickerTargetLabel } from "./conversation-picker-body"
import {
  ConversationPickerDialogShell,
  type ConversationPickerDialogShellProps,
} from "./conversation-picker-dialog-shell"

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

function summarizeSourceMessages(messages: readonly RenderMsg[]): string {
  if (messages.length === 0) return ""
  return messages.length === 1
    ? "1 message selected"
    : `${messages.length} messages selected`
}

function buildForwardShellProps(
  props: Pick<ForwardMessageDialogProps, "open" | "onOpenChange" | "messages" | "previewData">,
): Omit<ConversationPickerDialogShellProps, "submitting" | "onSubmit"> {
  const titleText = props.messages.length > 1 ? "Forward messages" : "Forward message"
  return {
    open: props.open,
    onOpenChange: props.onOpenChange,
    title: titleText,
    subtitle: summarizeSourceMessages(props.messages),
    slotPrefix: "forward",
    dialogAttrs: { "data-testid": tid.forwardDialog },
    searchTestId: tid.forwardSearchInput,
    searchPlaceholder: "Search DMs, groups, or channels",
    searchAriaLabel: "Search destinations",
    emptySearchText: "No matching DMs or channels.",
    emptyDmsText: "No direct messages yet.",
    emptyChannelsText: (serverName) => `No channels available in ${serverName ?? "this server"}.`,
    noteAttrs: { "data-testid": tid.forwardNoteInput },
    submitAttrs: { "data-testid": tid.forwardSubmitButton },
    submitLabel: community_messages_action_forward(),
    submittingLabel: community_messages_forward_forwarding(),
    submitIcon: <Forward className="size-4" aria-hidden="true" />,
    submitBlocked: props.messages.length === 0,
    previewData: props.previewData,
  }
}

function LiveForwardMessageDialog(props: ForwardMessageDialogProps) {
  const forwardMutation = useForwardMessages()

  return (
    <ConversationPickerDialogShell
      {...buildForwardShellProps(props)}
      submitting={forwardMutation.isPending}
      onSubmit={async (target, note, close) => {
        try {
          await forwardMutation.mutateAsync({
            sourceChannelId: props.sourceChannelId,
            targetChannelId: target.id,
            messageIds: props.messages.map((m) => m.id),
            comment: note.trim() || undefined,
          })
          toast.success(`Forwarded to ${formatPickerTargetLabel(target)}`)
          props.onForwarded?.(target)
          close()
        } catch (error) {
          toastApiError(error, "Failed to forward message")
        }
      }}
    />
  )
}

export function ForwardMessageDialog(props: ForwardMessageDialogProps) {
  if (props.previewData) {
    return (
      <ConversationPickerDialogShell
        {...buildForwardShellProps(props)}
        submitting={false}
        onSubmit={(target, _note, close) => {
          toast.success(`Forwarded to ${formatPickerTargetLabel(target)}`)
          props.onForwarded?.(target)
          close()
        }}
      />
    )
  }
  return <LiveForwardMessageDialog {...props} />
}
