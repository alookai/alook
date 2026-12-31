"use client"

import { common_label_message } from "#paraglide/messages/common_label_message"
import { community_messages_seq_title } from "#paraglide/messages/community_messages_seq_title"
import type { ComponentProps } from "react"
import { overlayLoad } from "@/lib/overlay-load"
import { useDesktopPaneItem, useDesktopPaneRequest, useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import { useFocusedMessageNavigation } from "@/contexts/community/desktop-tabs"
import { dmHref } from "@/lib/community/navigation/community-route"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useCurrentChannelId, useUiHandlers } from "@/stores/community"
import { useCommunityRuntime } from "@/stores/community/runtime"
import type { MessageContextSheet } from "./message-context-sheet"

const messageContextSheetLazy = createPreloadableLazy(
  () => import("../shell/shell-overlays-bundle").then((m) => m.MessageContextSheet),
)

export function preloadMessageContextSheet(): Promise<void> {
  return messageContextSheetLazy.preload().then(() => undefined, () => undefined)
}

type ContextProps = ComponentProps<typeof MessageContextSheet>

function MessageContextPaneBody({ snapshot, close }: { snapshot: ContextProps; close: () => void }) {
  const active = Boolean(useDesktopPaneItem()?.active)
  const liveChannelId = useCurrentChannelId()
  const communityRuntime = useCommunityRuntime()
  const uiHandlers = useUiHandlers()
  const openFocused = useFocusedMessageNavigation()
  const { channelId, serverId } = snapshot
  const sameChannel = liveChannelId === channelId
  return (
    <messageContextSheetLazy.Component
      {...snapshot}
      open
      embedded
      onOpenPinned={sameChannel ? snapshot.onOpenPinned : undefined}
      onReply={active && snapshot.onReply ? (target) => {
        if (sameChannel) {
          snapshot.onReply?.(target, { channelId, serverId })
        } else {
          communityRuntime.ui.actions.setPendingReply({ channelId, target })
          if (openFocused) openFocused(serverId ?? null, channelId)
          else if (serverId) uiHandlers.navigate?.(serverId, channelId)
          else uiHandlers.navigatePath?.(dmHref(channelId))
        }
        close()
      } : undefined}
      onOpenChange={(next) => { if (!next) close() }}
      loadControl={overlayLoad(close, active)}
    />
  )
}

export function LazyMessageContextSheet(props: ContextProps) {
  const openPane = useOpenDesktopPane()
  const requestKey = props.open ? JSON.stringify([props.channelId, props.serverId, props.type, props.isGroupDm, props.targetSeq, props.targetMessageId]) : null
  useDesktopPaneRequest(
    openPane,
    requestKey,
    () => ({
      key: `message:${requestKey}`,
      title: props.targetSeq == null
        ? common_label_message()
        : community_messages_seq_title({ seq: props.targetSeq }),
      icon: "message",
      scope: { serverId: props.serverId ?? null, channelId: props.channelId },
      body: (close) => <MessageContextPaneBody snapshot={props} close={close} />,
    }),
    () => props.onOpenChange(false),
  )
  if (openPane) return null
  return <messageContextSheetLazy.Component {...props} loadControl={overlayLoad(() => props.onOpenChange(false), props.open)} />
}
