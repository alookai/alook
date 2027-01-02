"use client"

import { useCallback, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from "react"
import * as m from "#paraglide/messages"
import { isDesktop, isTauri } from "@alook/shared/mode"
import { ShieldAlert } from "@/components/icons/lucide"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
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
  type OwnerSecurityBlockCategory,
  type OwnerSecurityBlockEvent,
} from "@/lib/owner-auth/security-blocks"
import { cn } from "@/lib/utils"

export type OwnerSecurityBlockItem = OwnerSecurityBlockEvent
type ItemHandler = (item: OwnerSecurityBlockItem) => void
type BlockActionName =
  | "owner_security.block_notice_view_log" | "owner_security.block_notice_copy_log"
  | "owner_security.block_notice_retry" | "owner_security.block_notice_approve_device"
  | "owner_security.block_notice_clear"

const INLINE_BTN = [
  "relative inline-flex items-center rounded-sm text-xs font-medium",
  "transition-colors motion-reduce:transition-none",
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
  "before:absolute before:-inset-y-3.5 before:-inset-x-1.5 before:content-[''] sm:before:hidden",
].join(" ")

export const trackOwnerSecurityBlockAction = (
  name: BlockActionName,
  surface: "chat" | "privacy",
  target?: OwnerSecurityBlockCategory,
) => trackAnalyticsEvent({ kind: "interaction", name, surface, ...(target ? { target } : {}) })

export function formatOwnerSecurityBlockReason(
  item: Pick<OwnerSecurityBlockItem, "category" | "hint">,
): string {
  if (item.hint === "unexpected") return m.community_machines_security_block_reason_unexpected()
  if (item.hint === "clock_or_sync") return m.community_machines_security_block_reason_clock()
  return item.category === "message"
    ? m.community_machines_security_block_reason_reapproval_chat()
    : m.community_machines_security_block_reason_reapproval_other()
}

function renderHighlightedMachineLabel(template: string, entity: string): ReactNode {
  const [before, after = ""] = template.split("\u0000")
  return (
    <>
      {before}
      <span className="font-medium text-foreground">{entity}</span>
      {after}
    </>
  )
}

export type OwnerMessageBlockedNoticeProps = {
  item: OwnerSecurityBlockItem
  onRetry?: ItemHandler
  onApproveDevice?: ItemHandler
  onViewLog?: ItemHandler
  className?: string
}

/** Surface A: Owner-only inline notice inside a Message footer slot. */
export function OwnerMessageBlockedNotice({
  item,
  onRetry,
  onApproveDevice,
  onViewLog,
  className,
}: OwnerMessageBlockedNoticeProps) {
  const isApprove = item.hint === "device_reapproval" && Boolean(onApproveDevice)
  const primary = isApprove
    ? {
        label: m.community_machines_security_block_action_approve(),
        onClick: () => {
          trackOwnerSecurityBlockAction("owner_security.block_notice_approve_device", "chat", item.category)
          onApproveDevice?.(item)
        },
      }
    : onRetry
      ? {
          label: m.common_action_retry(),
          onClick: () => {
            trackOwnerSecurityBlockAction("owner_security.block_notice_retry", "chat", item.category)
            onRetry(item)
          },
        }
      : null

  return (
    <div
      role="status" data-slot="owner-message-blocked-notice"
      className={cn(
        "mt-1.5 w-full max-w-116 rounded-xl bg-warning/10 px-3 py-2 text-left dark:bg-warning/12",
        className,
      )}
    >
      <p className="text-xs leading-snug text-muted-foreground">
        <ShieldAlert aria-hidden="true" className="mr-1.5 inline-block size-3.5 shrink-0 align-[-2px] text-warning" />
        <span className="font-medium text-foreground">{m.community_machines_security_block_not_delivered()}</span>
        <span aria-hidden="true">{" · "}</span>
        {renderHighlightedMachineLabel(
          m.community_machines_security_block_blocked_by({ computer: "\u0000" }),
          item.machineLabel,
        )}
      </p>
      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{formatOwnerSecurityBlockReason(item)}</p>
      <div className="mt-2 flex flex-wrap items-center gap-4 sm:gap-3">
        {primary ? (
          <button type="button" onClick={primary.onClick} className={cn(INLINE_BTN, "text-foreground hover:underline")}>
            {primary.label}
          </button>
        ) : null}
        {onViewLog ? (
          <button
            type="button"
            onClick={() => {
              trackOwnerSecurityBlockAction("owner_security.block_notice_view_log", "chat", item.category)
              onViewLog(item)
            }}
            className={cn(INLINE_BTN, "text-muted-foreground hover:text-foreground")}
          >
            {m.community_machines_security_block_action_view_log()}
          </button>
        ) : null}
      </div>
    </div>
  )
}

/** Narrow message-list hook: subscribes only to message-indexed blocks (0 re-renders on non-message blocks). */
export function useMessageListSecurityBlockAlerts({
  channelId,
  viewerId,
  registry,
  onResendMessageText,
  NoticeComponent = OwnerMessageBlockedNotice,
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
      return (
        <NoticeComponent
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
