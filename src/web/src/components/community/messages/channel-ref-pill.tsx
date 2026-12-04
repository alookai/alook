"use client"

import type React from "react"
import { ChannelPill } from "./inline-marks"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { useChannelRefTarget, type ChannelRefTargetState } from "@/hooks/community/use-channel-ref-target"
import { useCommunityStore, useUiHandlers } from "@/stores/community"
import { tid } from "@/lib/community/testids"
import { useMessagePaneNavigation } from "./message-pane-navigation"

const STATUS_LABELS: Record<Exclude<ChannelRefTargetState, "ready">, string> = {
  loading: "Loading link…",
  missing: "Link unavailable",
  forbidden: "No access to this channel",
  error: "Couldn’t load link. Click to retry",
}

export function ChannelRefPill({ children }: { children?: React.ReactNode }) {
  const ref = String(children ?? "")
  const currentServerId = useCommunityStore((s) => s.currentServerId)
  const ui = useUiHandlers()
  const paneNav = useMessagePaneNavigation()
  const shareMode = useIsShareImage()
  const resolution = useChannelRefTarget(ref)
  const { target, state, messageSeq } = resolution
  if (!target || state !== "ready") return (
    <ChannelPill muted showIcon={false} state={state} statusLabel={STATUS_LABELS[state === "ready" ? "loading" : state]}
      onClick={!shareMode && state === "error" ? () => { void resolution.retry() } : undefined}>
      {ref}
    </ChannelPill>
  )
  return (
    <ChannelPill
      state="ready"
      icon={target.server ? "channel" : "group"}
      serverPrefix={target.server && target.server.id !== currentServerId ? target.server.name : undefined}
      onClick={shareMode ? undefined : () => {
        const current = resolution.currentTarget()
        if (!current) return
        if (messageSeq !== undefined && paneNav && paneNav.channelId === current.channel.id) {
          paneNav.jumpToSeq(messageSeq)
          return
        }
        if (current.server) {
          if (messageSeq !== undefined) ui.navigate?.(current.server.id, current.channel.id, { seq: messageSeq })
          else ui.navigate?.(current.server.id, current.channel.id)
        } else {
          const seqQuery = messageSeq !== undefined ? `?seq=${messageSeq}` : ""
          ui.navigatePath?.(`/c/me/${current.channel.id}${seqQuery}`)
        }
      }}
      seqSuffix={messageSeq}
      testId={tid.channelRefPill(target.channel.id)}
    >
      {target.channel.name}
    </ChannelPill>
  )
}
