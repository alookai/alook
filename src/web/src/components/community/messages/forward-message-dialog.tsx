"use client"

import * as i18n from "#paraglide/messages"
import { community_messages_action_forward } from "#paraglide/messages/community_messages_action_forward"
import { community_messages_forward_forwarding } from "#paraglide/messages/community_messages_forward_forwarding"
import { Forward } from "lucide-react"
import { toast } from "sonner"
import { useForwardMessages } from "@/hooks/community/mutations/forward"
import type { ForwardServerOption, ForwardTarget } from "@/hooks/community/use-forward-picker"
import { toastApiError } from "@/lib/api/client"
import type { FeatureErrorMap } from "@/lib/errors"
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
    ? i18n.community_messages_forward_selected_one()
    : i18n.community_messages_forward_selected_many({ count: String(messages.length) })
}

function buildForwardShellProps(
  props: Pick<ForwardMessageDialogProps, "open" | "onOpenChange" | "messages" | "previewData">,
): Omit<ConversationPickerDialogShellProps, "submitting" | "onSubmit"> {
  const titleText = props.messages.length > 1
    ? i18n.community_messages_forward_title_many()
    : i18n.community_messages_forward_title_one()
  return {
    open: props.open,
    onOpenChange: props.onOpenChange,
    title: titleText,
    subtitle: summarizeSourceMessages(props.messages),
    slotPrefix: "forward",
    dialogAttrs: { "data-testid": tid.forwardDialog },
    searchTestId: tid.forwardSearchInput,
    searchPlaceholder: i18n.community_messages_picker_search_placeholder(),
    searchAriaLabel: i18n.community_messages_forward_search_aria(),
    emptySearchText: i18n.community_messages_forward_empty_search(),
    emptyDmsText: i18n.community_messages_forward_empty_dms(),
    emptyChannelsText: (serverName) => serverName
      ? i18n.community_messages_forward_empty_channels({ server: serverName })
      : i18n.community_messages_forward_empty_channels_default(),
    noteAttrs: { "data-testid": tid.forwardNoteInput },
    submitAttrs: { "data-testid": tid.forwardSubmitButton },
    submitLabel: community_messages_action_forward(),
    submittingLabel: community_messages_forward_forwarding(),
    submitIcon: <Forward className="size-4" aria-hidden="true" />,
    submitBlocked: props.messages.length === 0,
    previewData: props.previewData,
  }
}

const FORWARD_ERROR_MAP: FeatureErrorMap = {
  rate_limited: () => i18n.community_shell_inbox_reply_rate_limited(),
  user_blocked: () => i18n.community_messages_toast_cannot_send_user(),
  system_message_forward_forbidden: () => i18n.community_messages_err_forward_cards_unsupported(),
  interactive_card_forward_forbidden: () => i18n.community_messages_err_forward_cards_unsupported(),
  forum_forward_forbidden: () => i18n.community_messages_err_forward_forum_unsupported(),
  forward_messages_not_found: () => i18n.community_messages_err_forward_missing(),
  private_page_share_forbidden: () => i18n.community_messages_err_forward_private_page(),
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
          toast.success(i18n.community_messages_forward_sent_toast({ target: formatPickerTargetLabel(target) }))
          props.onForwarded?.(target)
          close()
        } catch (error) {
          toastApiError(error, i18n.community_messages_forward_failed_toast(), { map: FORWARD_ERROR_MAP })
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
          toast.success(i18n.community_messages_forward_sent_toast({ target: formatPickerTargetLabel(target) }))
          props.onForwarded?.(target)
          close()
        }}
      />
    )
  }
  return <LiveForwardMessageDialog {...props} />
}
