"use client"

import * as m from "#paraglide/messages"
import { useFocusedMessageNavigation } from "@/contexts/community/desktop-tabs"
import type React from "react"
import { ChannelPill } from "./inline-marks"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { useChannelRefTarget, type ChannelRefTargetState } from "@/hooks/community/use-channel-ref-target"
import { navigateToChannelRefTarget } from "@/lib/community/messages/channel-ref"
import { useCommunityStore, useUiHandlers } from "@/stores/community"
import { tid } from "@/lib/community/testids"
import { useMessagePaneNavigation } from "../message-pane-navigation"

const STATUS_LABELS: Record<Exclude<ChannelRefTargetState, "ready">, () => string> = {
  loading: () => m.community_messages_markdown_ref_loading(),
  missing: () => m.community_messages_markdown_ref_missing(),
  forbidden: () => m.community_messages_markdown_ref_forbidden(),
  error: () => m.community_messages_markdown_ref_error(),
}

export function ChannelRefPill({ children }: { children?: React.ReactNode }) {
  const ref = String(children ?? "")
  const currentServerId = useCommunityStore((s) => s.currentServerId)
  const currentChannelId = useCommunityStore((s) => s.currentChannelId)
  const ui = useUiHandlers()
  const openFocused = useFocusedMessageNavigation()
  const paneNav = useMessagePaneNavigation()
  const shareMode = useIsShareImage()
  const resolution = useChannelRefTarget(ref)
  const { target, state, messageSeq } = resolution
  if (!target || state !== "ready") return (
    <ChannelPill
      muted
      showIcon={false}
      state={state}
      statusLabel={STATUS_LABELS[state === "ready" ? "loading" : state]()}
      canonicalText={ref}
      onClick={!shareMode && state === "error" ? () => { void resolution.retry() } : undefined}>
      {ref}
    </ChannelPill>
  )
  return (
    <ChannelPill
      state="ready"
      icon={target.server ? "channel" : "group"}
      serverPrefix={target.server && target.server.id !== currentServerId ? target.server.name : undefined}
      canonicalText={ref}
      onClick={shareMode ? undefined : () => {
        const current = resolution.currentTarget()
        if (!current) return
        if (messageSeq !== undefined && paneNav && paneNav.channelId === current.channel.id) {
          paneNav.jumpToSeq(messageSeq)
          return
        }
        navigateToChannelRefTarget(current, messageSeq, ui, currentChannelId, openFocused)
      }}
      seqSuffix={messageSeq}
      testId={tid.channelRefPill(target.channel.id)}
    >
      {target.channel.name}
    </ChannelPill>
  )
}
