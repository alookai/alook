"use client"

import { memo, useMemo } from "react"
import { desktopSlotId, type DesktopTabNavigationBridge } from "@/contexts/community/desktop-tabs"
import { useDesktopPaneToggle } from "@/contexts/community/desktop-pane-context"
import type { DesktopHistorySlot } from "@/lib/community/navigation/application-location"
import { useDesktopTabs } from "@/hooks/community/use-desktop-tabs"
import { useDesktopWindowChrome } from "@/hooks/use-desktop-window-chrome"
import {
  useAttentionScopes,
  useCanonicalChannelsById,
  useCanonicalServersById,
  useDmProjection,
} from "@/lib/community-db/projections"
import { normalizeTabRouteKey, type TabKind } from "@/lib/community/navigation/tab-route-key"
import { formatDirectThreadTitle, normalizeSidechatTopic } from "@/lib/community/channels/dm-cache"
import { DesktopTabBar } from "./desktop-tab-bar"
import type { DesktopTabViewItem } from "./desktop-tab-item"

export type DesktopTabsHostProps = {
  accountId: string
  frameHref: string
  frameTabId: string | null
  onNavigate: (href: string, slot: DesktopHistorySlot | null) => void
  onBridgeChange: (bridge: DesktopTabNavigationBridge | null) => void
}

const HOME_TITLES: Record<"root" | "friends" | "machines" | "bots" | "privacy" | "schedule", string> = {
  root: "Home",
  friends: "Friends",
  machines: "Machines",
  bots: "Bots",
  privacy: "Privacy",
  schedule: "Schedule",
}

export const DesktopTabsHost = memo(function DesktopTabsHost({
  accountId,
  frameHref,
  frameTabId,
  onNavigate,
  onBridgeChange,
}: DesktopTabsHostProps) {
  const { chrome, adapter } = useDesktopWindowChrome(undefined, { ownTabChrome: true })
  const enabled = chrome.chromeMode !== "none"

  const tabsController = useDesktopTabs({
    accountId,
    frameHref,
    frameTabId,
    enabled,
    adapter,
    onNavigate,
    onBridgeChange,
  })

  const activeSlot = enabled ? desktopSlotId(accountId, tabsController.state.activeTabId) : null
  const sidePaneToggle = useDesktopPaneToggle(activeSlot)

  const channelsById = useCanonicalChannelsById()
  const serversById = useCanonicalServersById()
  const dms = useDmProjection({ includePresence: false })
  const attentionScopes = useAttentionScopes()

  const dmMetaById = useMemo(() => {
    const map = new Map<string, {
      name: string
      dmKind: "dm" | "group_dm"
      avatarUrl: string | null
      avatarName: string | null
      avatarSeed: string | undefined
    }>()
    for (const dm of dms ?? []) {
      const dmKind = dm.kind === "group_dm" ? "group_dm" : "dm"
      map.set(dm.id, {
        name: dm.name || "",
        dmKind,
        avatarUrl: dmKind === "dm" ? (dm.avatar || null) : null,
        avatarName: dmKind === "dm" ? (dm.name || dm.avatar || null) : null,
        avatarSeed: dmKind === "dm" ? dm.userId : undefined,
      })
    }
    return map
  }, [dms])

  const attentionByScopeId = useMemo(() => {
    const map = new Map<string, (typeof attentionScopes)[number]>()
    for (const scope of attentionScopes) {
      map.set(scope.scopeId, scope)
    }
    return map
  }, [attentionScopes])

  const projectedTabs: DesktopTabViewItem[] = useMemo(() => {
    return tabsController.state.tabs.map((tab) => {
      const parsed = normalizeTabRouteKey(tab.routeKey)
      const active = tab.id === tabsController.state.activeTabId
      let kind: TabKind = tab.kind
      let title = tab.cachedTitle
      let subtitle: string | undefined
      let unread = false
      let mentionCount = 0
      let dmKind: "dm" | "group_dm" | undefined
      let avatarUrl: string | null | undefined
      let avatarName: string | null | undefined
      let avatarSeed: string | undefined
      let homeSection: DesktopTabViewItem["homeSection"]

      if (parsed?.entity.type === "server-channel") {
        const channel = channelsById.get(parsed.entity.channelId)
        const server = serversById.get(parsed.entity.serverId)
        if (channel) {
          title = channel.name || title
          if (channel.type === "forum") {
            kind = "forum"
          } else if (channel.type === "thread") {
            const parent = channel.parentChannelId ? channelsById.get(channel.parentChannelId) : undefined
            kind = parent?.type === "forum" ? "post" : "thread"
          } else {
            kind = "channel"
          }
        }
        if (server?.name) subtitle = server.name
        const scope = attentionByScopeId.get(parsed.entity.channelId)
        if (scope) {
          unread = scope.ordinaryUnread || (scope.unreadCount ?? 0) > 0
          mentionCount = scope.attentionCount
        }
      } else if (parsed?.entity.type === "server-root") {
        const server = serversById.get(parsed.entity.serverId)
        if (server?.name) title = server.name
      } else if (parsed?.entity.type === "dm") {
        const channel = channelsById.get(parsed.entity.dmId)
        const dmMeta = dmMetaById.get(parsed.entity.dmId)
        const parentMeta = channel?.type === "thread" && channel.parentChannelId ? dmMetaById.get(channel.parentChannelId) : undefined
        const parentChannel = channel?.parentChannelId ? channelsById.get(channel.parentChannelId) : undefined
        const isDmSidechat = channel?.type === "thread" && (parentMeta?.dmKind === "dm" || parentChannel?.type === "dm")
        if (channel?.type === "thread" && !isDmSidechat) {
          kind = "thread"
          title = channel.name || title
        } else {
          const meta = isDmSidechat ? parentMeta : dmMeta
          kind = "dm"
          const baseName = meta?.name || (!isDmSidechat ? channel?.name : undefined) || title
          title = isDmSidechat
            ? (meta?.name
              ? formatDirectThreadTitle(meta.name, channel?.name, true)
              : (normalizeSidechatTopic(channel?.name) || "Direct Message"))
            : baseName
          dmKind = isDmSidechat ? "dm" : (meta?.dmKind ?? (channel?.type === "group_dm" ? "group_dm" : "dm"))
          if (dmKind === "dm") {
            avatarUrl = meta?.avatarUrl ?? null
            avatarName = meta?.avatarName ?? baseName
            avatarSeed = meta?.avatarSeed
          }
        }
        const scope = attentionByScopeId.get(parsed.entity.dmId)
        if (scope) {
          unread = scope.ordinaryUnread || (scope.unreadCount ?? 0) > 0
          mentionCount = scope.attentionCount
        }
      } else if (parsed?.entity.type === "home") {
        kind = "home"
        homeSection = parsed.entity.section
        title = HOME_TITLES[parsed.entity.section]
      }

      return {
        id: tab.id,
        routeKey: tab.routeKey,
        kind,
        title,
        subtitle,
        pinned: tab.pinned,
        canPin: !tab.ephemeral,
        active,
        badge: { unread, mentionCount },
        dmKind,
        avatarUrl,
        avatarName,
        avatarSeed,
        homeSection,
      }
    })
  }, [
    attentionByScopeId,
    channelsById,
    dmMetaById,
    serversById,
    tabsController.state.activeTabId,
    tabsController.state.tabs,
  ])

  if (!enabled) return null

  return (
    <DesktopTabBar
      chrome={chrome}
      tabs={projectedTabs}
      canReopenClosed={tabsController.state.closedStack.length > 0}
      canOpenNewTab={tabsController.canOpenNewTab}
      windowActions={adapter.windowActions}
      newTabRef={tabsController.newTabRef}
      onSelectHome={tabsController.selectHome}
      onSelectTab={tabsController.selectTab}
      onCloseTab={tabsController.closeTab}
      onNewTab={tabsController.openNewTab}
      onTogglePin={tabsController.togglePin}
      onCloseOtherTabs={tabsController.closeOtherTabs}
      onCloseTabsToRight={tabsController.closeTabsToRight}
      onReopenClosedTab={tabsController.reopenClosedTab}
      sidePaneToggle={sidePaneToggle}
    />
  )
})
