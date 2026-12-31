"use client"

import * as m from "#paraglide/messages"
import { useFocusedMessageNavigation } from "@/contexts/community/desktop-tabs"
import type { ForwardedMessageEmbed } from "@alook/shared"
import { useChannelRefTarget } from "@/hooks/community/use-channel-ref-target"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  navigateToChannelRefTarget,
  parseChannelRefDestination,
} from "@/lib/community/messages/channel-ref"
import { useCommunityStore, useUiHandlers } from "@/stores/community"
import { useMessagePaneNavigation } from "./message-pane-navigation"

function sourceContextLabel(card: ForwardedMessageEmbed): string {
  if (card.sourceLabel) return card.sourceLabel
  if (card.sourceKind === "dm") return m.community_shell_tabs_direct_message()
  if (card.sourceKind === "group_dm") return m.community_shell_inbox_group_chat()
  if (card.sourceKind === "thread") return m.home_demo_thread_title()
  return m.community_onboarding_privacy_channel_label()
}

function ConnectedForwardedSourceLink({
  sourceRef,
  label,
  onNavigate,
}: {
  sourceRef: string
  label: string
  onNavigate?: () => void
}) {
  const currentChannelId = useCommunityStore((s) => s.currentChannelId)
  const ui = useUiHandlers()
  const openFocused = useFocusedMessageNavigation()
  const paneNav = useMessagePaneNavigation()
  const resolution = useChannelRefTarget(sourceRef)
  const { target, state, messageSeq } = resolution
  const canJump = state === "ready" && target !== null

  if (!canJump) {
    return <span className="min-w-0 truncate">{label}</span>
  }

  return (
    <button
      type="button"
      onClick={() => {
        const current = resolution.currentTarget()
        if (!current) return
        if (messageSeq !== undefined && paneNav && paneNav.channelId === current.channel.id) {
          paneNav.jumpToSeq(messageSeq)
          onNavigate?.()
          return
        }
        if (navigateToChannelRefTarget(current, messageSeq, ui, currentChannelId, openFocused)) onNavigate?.()
      }}
      className="min-w-0 cursor-pointer truncate font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {label}
    </button>
  )
}

export function ForwardedSourceLink({
  card,
  readOnly = false,
  onOpenSourceRef,
  onNavigate,
}: {
  card: ForwardedMessageEmbed
  readOnly?: boolean
  onOpenSourceRef?: (ref: string) => void
  onNavigate?: () => void
}) {
  const hasCommunityDb = useOptionalCommunityDbRegistry() !== null
  const label = sourceContextLabel(card)
  const canOpenViaCallback = Boolean(!readOnly && card.sourceRef && onOpenSourceRef)
  const canOpenViaRouter = Boolean(
    !readOnly
      && !onOpenSourceRef
      && hasCommunityDb
      && card.sourceRef
      && parseChannelRefDestination(card.sourceRef) !== null,
  )

  if (canOpenViaCallback) {
    return (
      <button
        type="button"
        onClick={() => {
          onNavigate?.()
          onOpenSourceRef?.(card.sourceRef!)
        }}
        className="min-w-0 cursor-pointer truncate font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {label}
      </button>
    )
  }

  if (canOpenViaRouter && card.sourceRef) {
    return (
      <ConnectedForwardedSourceLink
        sourceRef={card.sourceRef}
        label={label}
        onNavigate={onNavigate}
      />
    )
  }

  return <span className="min-w-0 truncate">{label}</span>
}
