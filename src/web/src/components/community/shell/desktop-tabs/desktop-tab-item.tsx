"use client"

import type { TooltipRootActions } from "@base-ui/react/tooltip"
import { useRef } from "react"
import { common_label_pinned } from "#paraglide/messages/common_label_pinned"
import { community_shell_tabs_close } from "#paraglide/messages/community_shell_tabs_close"
import { community_shell_tabs_close_others } from "#paraglide/messages/community_shell_tabs_close_others"
import { community_shell_tabs_close_right } from "#paraglide/messages/community_shell_tabs_close_right"
import { community_shell_tabs_pin } from "#paraglide/messages/community_shell_tabs_pin"
import { community_shell_tabs_reopen_closed } from "#paraglide/messages/community_shell_tabs_reopen_closed"
import { community_shell_tabs_unpin } from "#paraglide/messages/community_shell_tabs_unpin"
import { community_shell_unread } from "#paraglide/messages/community_shell_unread"
import { seo_home_breadcrumb } from "#paraglide/messages/seo_home_breadcrumb"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Kbd } from "@/components/ui/kbd"
import { PinOff } from "lucide-react"
import {
  Bot,
  CalendarDays,
  FileText,
  Monitor,
  Pin,
  Shield,
  Users,
  X,
} from "@/components/icons/lucide"
import { AlookLogoMark } from "@/components/brand/alook-logo-mark"
import { Avatar } from "@/components/community/community-avatar"
import { EntityIcon } from "@/components/community/entity-icon"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { IconButton } from "@/components/ui/icon-button"
import type { TabKind } from "@/lib/community/navigation/tab-route-key"
import { cn } from "@/lib/utils"
import { isPrimaryUnmodifiedPointerDown, startPointerDownAnalyticsTimer } from "@/lib/analytics-foundation"
import styles from "./desktop-tab-bar.module.css"

type DesktopTabHomeSection = "root" | "friends" | "machines" | "bots" | "schedule" | "privacy"

type DesktopTabBadgeState = Readonly<{
  unread: boolean
  mentionCount: number
}>

export type DesktopTabViewItem = Readonly<{
  id: string
  routeKey: string
  kind: TabKind
  title: string
  subtitle?: string
  pinned: boolean
  canPin?: boolean
  active: boolean
  badge: DesktopTabBadgeState
  dmKind?: "dm" | "group_dm"
  avatarUrl?: string | null
  avatarName?: string | null
  avatarSeed?: string
  homeSection?: DesktopTabHomeSection
}>

function resolveHomeSection(routeKey: string, explicit?: DesktopTabHomeSection): DesktopTabHomeSection {
  if (explicit) return explicit
  if (routeKey === "/c/me/friends") return "friends"
  if (routeKey === "/c/me/machines") return "machines"
  if (routeKey === "/c/me/bots") return "bots"
  if (routeKey === "/c/me/schedule") return "schedule"
  if (routeKey === "/c/me/privacy") return "privacy"
  return "root"
}

function TabKindIcon({
  tab,
  className,
}: {
  tab: DesktopTabViewItem
  className?: string
}) {
  const iconClass = cn("size-3.5 shrink-0", className)
  switch (tab.kind) {
    case "channel":
      return <EntityIcon kind="text" className={iconClass} />
    case "forum":
      return <EntityIcon kind="forum" className={iconClass} />
    case "post":
    case "thread":
      return <EntityIcon kind="thread" className={iconClass} />
    case "dm":
      if (tab.dmKind === "group_dm") {
        return <Users className={iconClass} aria-hidden="true" />
      }
      return (
        <span
          data-slot="desktop-tab-dm-avatar"
          className="inline-flex size-4 shrink-0 items-center justify-center"
        >
          <Avatar
            label={tab.avatarName || tab.title}
            src={tab.avatarUrl}
            seed={tab.avatarSeed}
            size={16}
          />
        </span>
      )
    case "home": {
      const section = resolveHomeSection(tab.routeKey, tab.homeSection)
      switch (section) {
        case "friends":
          return <Users className={iconClass} aria-hidden="true" />
        case "machines":
          return <Monitor className={iconClass} aria-hidden="true" />
        case "bots":
          return <Bot className={iconClass} aria-hidden="true" />
        case "schedule":
          return <CalendarDays className={iconClass} aria-hidden="true" />
        case "privacy":
          return <Shield className={iconClass} aria-hidden="true" />
        default:
          return <AlookLogoMark characterOnly className="size-3.5 shrink-0" />
      }
    }
    default:
      return <FileText className={iconClass} aria-hidden="true" />
  }
}

function formatMentionCount(count: number): string {
  return count > 99 ? "99+" : String(count)
}

function TabStatusIndicator({
  badge,
  active,
}: {
  badge: DesktopTabBadgeState
  active: boolean
}) {
  if (badge.mentionCount > 0) {
    return (
      <span
        data-slot="desktop-tab-badge"
        data-badge-kind="mention"
        className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-destructive px-1 text-xs font-medium text-primary-foreground tabular-nums"
      >
        {formatMentionCount(badge.mentionCount)}
      </span>
    )
  }

  if (badge.unread && !active) {
    return (
      <span
        data-slot="desktop-tab-badge"
        data-badge-kind="unread"
        className="inline-flex shrink-0 items-center"
      >
        <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" />
        <span className="sr-only">{community_shell_unread()}</span>
      </span>
    )
  }

  return null
}

export function DesktopHomeTab({ active, hasLeftInset = false, windowUnfocused = false, onSelect }: {
  active: boolean; hasLeftInset?: boolean; windowUnfocused?: boolean; onSelect: () => void
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      data-testid="desktop-tab-home"
      data-active={active ? "true" : "false"}
      onClick={onSelect}
      className={cn(
        styles.tabSlot,
        "w-auto! min-w-0! flex-none! cursor-pointer items-center gap-1.5 px-2.5 text-xs font-medium outline-none",
        hasLeftInset ? "ms-0.5" : "ms-1.5",
        windowUnfocused && "opacity-76",
      )}
    >
      <AlookLogoMark characterOnly className="size-3.5 shrink-0" aria-hidden="true" />
      <span>{seo_home_breadcrumb()}</span>
    </button>
  )
}

export type DesktopTabItemProps = {
  shortcut?: string
  lastShortcut?: string
  tab: DesktopTabViewItem
  canClose: boolean
  hasOtherClosableTabs: boolean
  hasClosableTabsToRight: boolean
  canReopenClosed: boolean
  onSelect: (tabId: string) => void
  onClose: (tabId: string) => void
  onTogglePin: (tabId: string) => void
  onCloseOthers: (tabId: string) => void
  onCloseToRight: (tabId: string) => void
  onReopenClosed: () => void
}

export function DesktopTabItem({
  shortcut,
  lastShortcut,
  tab,
  canClose,
  hasOtherClosableTabs,
  hasClosableTabsToRight,
  canReopenClosed,
  onSelect,
  onClose,
  onTogglePin,
  onCloseOthers,
  onCloseToRight,
  onReopenClosed,
}: DesktopTabItemProps) {
  const hintActions = useRef<TooltipRootActions>(null)
  const hintTrigger = useRef<HTMLButtonElement>(null)
  const hintPopup = useRef<HTMLDivElement>(null)
  const showCloseButton = canClose && !tab.pinned

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <div
            role="presentation"
            data-slot="desktop-tab-item"
            data-testid={`desktop-tab-${tab.id}`}
            data-active={tab.active ? "true" : "false"}
            data-pinned={tab.pinned ? "true" : "false"}
            data-closable={showCloseButton ? "true" : "false"}
            data-unread={tab.badge.unread && !tab.active ? "true" : "false"}
            data-tab-kind={tab.kind}
            className={styles.tabSlot}
          />
        }
      >
        <Tooltip
          actionsRef={hintActions}
          onOpenChange={(open, details) => {
            if (open || hintPopup.current || !hintActions.current) return
            const trigger = hintTrigger.current
            if (details.reason === "none" && trigger && trigger.ownerDocument.activeElement === trigger) {
              details.cancel()
              return
            }
            details.preventUnmountOnClose()
            hintActions.current.unmount()
          }}
        >
          <TooltipTrigger ref={hintTrigger} render={<button type="button" />}
          aria-current={tab.active ? "page" : undefined}
          data-slot="desktop-tab-trigger"
          onPointerDown={(event) => {
            if (!tab.active && isPrimaryUnmodifiedPointerDown(event)) {
              startPointerDownAnalyticsTimer("nav", "channel.switch", { surface: "desktop_tab" })
            }
          }}
          onClick={() => onSelect(tab.id)}
          onMouseDown={(event) => {
            if (event.button === 1 && canClose) {
              event.preventDefault()
            }
          }}
          onAuxClick={(event) => {
            if (event.button === 1 && canClose && !tab.pinned) {
              event.preventDefault()
              onClose(tab.id)
            }
          }}
          className={cn(
            styles.tabTrigger,
            "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          )}
        >
          <TabKindIcon
            tab={tab}
            className={tab.active ? "text-foreground" : "text-muted-foreground"}
          />
          <span className={styles.tabLabel}>{tab.title}</span>
          {tab.subtitle && <span className="sr-only"> — {tab.subtitle}</span>}
          <TabStatusIndicator badge={tab.badge} active={tab.active} />
          {tab.pinned && (
            <span
              data-slot="desktop-tab-pinned-indicator"
              data-testid={`desktop-tab-pin-${tab.id}`}
              className="inline-flex shrink-0 items-center text-primary"
            >
              <Pin className="size-3 shrink-0" aria-hidden="true" />
              <span className="sr-only">{common_label_pinned()}</span>
            </span>
          )}
          </TooltipTrigger>
          <TooltipContent ref={hintPopup} positionMethod="fixed" side="bottom">
            {shortcut && <Kbd className="bg-background/15! text-inherit!">{shortcut}</Kbd>}
            {lastShortcut && <><span> / </span><Kbd className="bg-background/15! text-inherit!">{lastShortcut}</Kbd></>}
          </TooltipContent>
        </Tooltip>

        {showCloseButton && (
          <span className={styles.tabCloseWrap}>
            <IconButton
              type="button"
              variant="ghost"
              tooltip={community_shell_tabs_close()}
              tooltipSide="bottom"
              data-testid={`desktop-tab-close-${tab.id}`}
              onClick={(event) => {
                event.stopPropagation()
                onClose(tab.id)
              }}
              className={cn(
                styles.tabCloseButton,
                "size-5 rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              )}
            >
              <X className="size-3" aria-hidden="true" />
            </IconButton>
          </span>
        )}
      </ContextMenuTrigger>

      <ContextMenuContent>
        <ContextMenuItem disabled={tab.canPin === false} onClick={() => onTogglePin(tab.id)}>
          {tab.pinned
            ? <PinOff className="size-3.5" aria-hidden="true" />
            : <Pin className="size-3.5" aria-hidden="true" />}
          <span>{tab.pinned ? community_shell_tabs_unpin() : community_shell_tabs_pin()}</span>
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={!canClose || tab.pinned} onClick={() => onClose(tab.id)}>
          {community_shell_tabs_close()}
        </ContextMenuItem>
        <ContextMenuItem disabled={!hasOtherClosableTabs} onClick={() => onCloseOthers(tab.id)}>
          {community_shell_tabs_close_others()}
        </ContextMenuItem>
        <ContextMenuItem disabled={!hasClosableTabsToRight} onClick={() => onCloseToRight(tab.id)}>
          {community_shell_tabs_close_right()}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={!canReopenClosed} onClick={onReopenClosed}>
          {community_shell_tabs_reopen_closed()}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
