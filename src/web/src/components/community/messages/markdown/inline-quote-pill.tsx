"use client"

import * as m from "#paraglide/messages"
import type React from "react"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { useChannelRefTarget } from "@/hooks/community/use-channel-ref-target"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  navigateToChannelRefTarget,
  parseChannelRefDestination,
} from "@/lib/community/messages/channel-ref"
import { useCommunityStore, useUiHandlers } from "@/stores/community"
import { useMessagePaneNavigation } from "../message-pane-navigation"
import { InlineQuotePill } from "./inline-marks"

const DM_SOURCE_SEQ_REF_RE = /^#([1-9]\d*)$/

function ChannelRefInlineQuotePill({
  sourceRef,
  canonicalText,
  children,
}: {
  sourceRef: string
  canonicalText?: string
  children?: React.ReactNode
}) {
  const currentChannelId = useCommunityStore((s) => s.currentChannelId)
  const ui = useUiHandlers()
  const paneNav = useMessagePaneNavigation()
  const resolution = useChannelRefTarget(sourceRef)
  const { target, state, messageSeq } = resolution
  const canJump = state === "ready" && target !== null && messageSeq !== undefined

  const onClick = canJump
    ? () => {
        const current = resolution.currentTarget()
        if (!current) return
        if (paneNav && paneNav.channelId === current.channel.id) {
          paneNav.jumpToSeq(messageSeq)
          return
        }
        navigateToChannelRefTarget(current, messageSeq, ui, currentChannelId)
      }
    : undefined

  return (
    <InlineQuotePill
      sourceRef={sourceRef}
      canonicalText={canonicalText}
      jumpLabel={
        canJump
          ? m.community_messages_markdown_jump_channel_msg({ channel: target.channel.name, seq: String(messageSeq) })
          : undefined
      }
      onClick={onClick}
    >
      {children}
    </InlineQuotePill>
  )
}

export function InlineQuoteRefPill({
  children,
  ...rest
}: Record<string, unknown> & { children?: React.ReactNode }) {
  const shareMode = useIsShareImage()
  const paneNav = useMessagePaneNavigation()
  const hasCommunityDb = useOptionalCommunityDbRegistry() !== null

  const sourceRef = typeof rest["data-source-ref"] === "string" && rest["data-source-ref"].length > 0
    ? rest["data-source-ref"]
    : undefined
  const canonicalText = typeof rest["data-canonical-text"] === "string" && rest["data-canonical-text"].length > 0
    ? rest["data-canonical-text"]
    : undefined

  if (
    sourceRef &&
    !shareMode &&
    hasCommunityDb &&
    parseChannelRefDestination(sourceRef)?.messageSeq !== undefined
  ) {
    return (
      <ChannelRefInlineQuotePill sourceRef={sourceRef} canonicalText={canonicalText}>
        {children}
      </ChannelRefInlineQuotePill>
    )
  }

  const dmMatch = sourceRef ? DM_SOURCE_SEQ_REF_RE.exec(sourceRef) : null
  const dmSeq = dmMatch ? Number(dmMatch[1]) : null
  const validDmSeq = dmSeq !== null && Number.isSafeInteger(dmSeq) && dmSeq >= 1 ? dmSeq : null
  const dmJump = !shareMode && validDmSeq !== null && paneNav
    ? () => paneNav.jumpToSeq(validDmSeq)
    : undefined

  return (
    <InlineQuotePill
      sourceRef={sourceRef}
      canonicalText={canonicalText}
      jumpLabel={
        dmJump && validDmSeq !== null
          ? m.community_messages_markdown_jump_msg({ seq: String(validDmSeq) })
          : undefined
      }
      onClick={dmJump}
      disableTooltip={shareMode}
    >
      {children}
    </InlineQuotePill>
  )
}
