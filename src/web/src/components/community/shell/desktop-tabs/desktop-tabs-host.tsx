"use client"

import { memo, useMemo } from "react"
import * as m from "#paraglide/messages"
import { desktopSlotId, type DesktopTabNavigationBridge } from "@/contexts/community/desktop-tabs"
import { useDesktopPaneToggle } from "@/contexts/community/desktop-pane-context"
import type { DesktopHistorySlot } from "@/lib/community/navigation/application-location"
import { useDesktopTabs } from "@/hooks/community/use-desktop-tabs"
import { useDesktopWindowChrome } from "@/hooks/use-desktop-window-chrome"
import {
  useAttentionScopesByIds,
  useChannelsByIds,
  useDmProjection,
  useServersByIds,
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

function getHomeTabTitle(
  section: "root" | "friends" | "machines" | "bots" | "privacy" | "schedule",
): string {
  switch (section) {
    case "root": return m.seo_home_breadcrumb()
    case "friends": return m.community_social_friends_tab()
    case "machines": return m.home_preview_machines_heading()
    case "bots": return m.community_shell_rail_bots()
    case "privacy": return m.community_bots_privacy_heading()
    case "schedule": return m.community_schedule_heading()
  }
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

  const tabScopes = useMemo(() => {
    const parsedTabs = tabsController.state.tabs.map((tab) => ({
      tab,
      parsed: normalizeTabRouteKey(tab.routeKey),
    }))
    const channelIds: string[] = []
    const serverIds: string[] = []
    const dmIds: string[] = []
    const scopeIds: string[] = []
    for (const { parsed } of parsedTabs) {
      if (parsed?.entity.type === "server-channel") {
        channelIds.push(parsed.entity.channelId)
        serverIds.push(parsed.entity.serverId)
        scopeIds.push(parsed.entity.channelId)
      } else if (parsed?.entity.type === "server-root") {
        serverIds.push(parsed.entity.serverId)
      } else if (parsed?.entity.type === "dm") {
        channelIds.push(parsed.entity.dmId)
        dmIds.push(parsed.entity.dmId)
        scopeIds.push(parsed.entity.dmId)
      }
    }
    return { parsedTabs, channelIds, serverIds, dmIds, scopeIds }
  }, [tabsController.state.tabs])

  const directChannelsById = useChannelsByIds(tabScopes.channelIds, enabled)
  const parentChannelIds = useMemo(() => {
    const ids: string[] = []
    for (const channel of directChannelsById.values()) {
      if (channel.parentChannelId && !directChannelsById.has(channel.parentChannelId)) {
        ids.push(channel.parentChannelId)
      }
    }
    return ids
  }, [directChannelsById])
  const parentChannelsById = useChannelsByIds(parentChannelIds, enabled)
  const channelsById = useMemo(() => {
    if (parentChannelsById.size === 0) return directChannelsById
    const merged = new Map(directChannelsById)
    for (const [id, channel] of parentChannelsById) merged.set(id, channel)
    return merged
  }, [directChannelsById, parentChannelsById])

  const serversById = useServersByIds(tabScopes.serverIds, enabled)
  const dmScopeIds = useMemo(() => {
    if (tabScopes.dmIds.length === 0) return tabScopes.dmIds
    const ids = [...tabScopes.dmIds]
    for (const dmId of tabScopes.dmIds) {
      const parentId = directChannelsById.get(dmId)?.parentChannelId
      if (parentId) ids.push(parentId)
    }
    return ids
  }, [directChannelsById, tabScopes.dmIds])
  const dms = useDmProjection({
    includePresence: false,
    includeAttention: false,
    channelIds: dmScopeIds,
    enabled: enabled && dmScopeIds.length > 0,
  })
  const attentionByScopeId = useAttentionScopesByIds(tabScopes.scopeIds, enabled)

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

  const projectedTabs: DesktopTabViewItem[] = useMemo(() => {
    return tabScopes.parsedTabs.map(({ tab, parsed }) => {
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
        const parentMeta = channel?.type === "thread" && channel.parentChannelId
          ? dmMetaById.get(channel.parentChannelId)
          : undefined
        const parentChannel = channel?.parentChannelId ? channelsById.get(channel.parentChannelId) : undefined
        const isDmSidechat = channel?.type === "thread"
          && (parentMeta?.dmKind === "dm" || parentChannel?.type === "dm")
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
              : (normalizeSidechatTopic(channel?.name) || m.community_shell_tabs_direct_message()))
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
        title = getHomeTabTitle(parsed.entity.section)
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
    tabScopes.parsedTabs,
    tabsController.state.activeTabId,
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
