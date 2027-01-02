"use client"

import { useCallback, useMemo, useSyncExternalStore, type ComponentType } from "react"
import { isDesktop, isTauri } from "@alook/shared/mode"
import type { Msg } from "@/lib/community/models/message"
import { privacyHref } from "@/lib/community/navigation/community-route"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import {
  emitOwnerAuthRequired,
  getDesktopRole,
  subscribeAccountProtection,
} from "@/lib/owner-auth/egress-stub"
import {
  findOwnerSecurityBlockForMessage,
  resolveChannelSecurityBlockRefs,
  useOwnerSecurityMessageIndex,
  type OwnerSecurityBlockEvent,
} from "@/lib/owner-auth/security-blocks"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"

export type OwnerMessageBlockedNoticeProps = {
  item: OwnerSecurityBlockEvent
  onRetry?: () => void
  onApproveDevice?: () => void
  onViewLog?: () => void
}

const LazyOwnerMessageBlockedNotice = createPreloadableLazy(
  () => import("../shell/shell-overlays-bundle").then((m) => m.OwnerMessageBlockedNotice),
  undefined,
  { stage: "security block notice", silent: true },
).Component

/** Narrow message-list hook: subscribes only to message-indexed blocks (0 re-renders on non-message blocks). */
export function useMessageListSecurityBlockAlerts({
  channelId,
  viewerId,
  registry,
  onResendMessageText,
  NoticeComponent,
}: {
  channelId: string | undefined
  viewerId: string | null
  registry: CommunityDbRegistry | null
  onResendMessageText?: (text: string) => void
  NoticeComponent?: ComponentType<OwnerMessageBlockedNoticeProps>
}) {
  const messageIndex = useOwnerSecurityMessageIndex()
  const desktopRole = useSyncExternalStore(
    subscribeAccountProtection,
    () => getDesktopRole(viewerId),
    () => undefined,
  )
  const canApprove = !(isTauri() && isDesktop()) || desktopRole === "secondary_desktop"
  const channelRefs = useMemo(
    () => (messageIndex.size > 0 ? resolveChannelSecurityBlockRefs(registry, channelId, viewerId) : []),
    [channelId, messageIndex.size, registry, viewerId],
  )
  const triggerReapproval = useCallback(() => {
    emitOwnerAuthRequired({
      kind: "message",
      scope: "message.send",
      pathname: channelId ? `/api/community/channels/${channelId}/messages` : "/api/community/messages",
    })
  }, [channelId])
  const openPrivacyDevices = useCallback(() => {
    registry?.runtime.ui.get().uiHandlers.navigatePath?.(privacyHref(undefined, undefined, { tab: "devices" }))
  }, [registry])

  return useMemo(() => {
    if (channelRefs.length === 0 || !viewerId) return undefined
    function renderSecurityBlockNotice(message: Msg) {
      if (message.authorId !== viewerId || typeof message.seq !== "number") return undefined
      const block = findOwnerSecurityBlockForMessage(messageIndex, channelRefs, message.seq)
      if (!block) return undefined
      const retryText = message.content?.trim() ? message.content : null
      const onRetry = retryText && onResendMessageText ? () => onResendMessageText(retryText) : undefined
      const onApproveDevice = canApprove ? triggerReapproval : undefined
      if (NoticeComponent) {
        return (
          <NoticeComponent
            item={block}
            onRetry={onRetry}
            onApproveDevice={onApproveDevice}
            onViewLog={openPrivacyDevices}
          />
        )
      }
      return (
        <LazyOwnerMessageBlockedNotice
          loadControl={{ active: true }}
          item={block}
          onRetry={onRetry}
          onApproveDevice={onApproveDevice}
          onViewLog={openPrivacyDevices}
        />
      )
    }
    return renderSecurityBlockNotice
  }, [
    NoticeComponent,
    canApprove,
    channelRefs,
    messageIndex,
    onResendMessageText,
    openPrivacyDevices,
    triggerReapproval,
    viewerId,
  ])
}
