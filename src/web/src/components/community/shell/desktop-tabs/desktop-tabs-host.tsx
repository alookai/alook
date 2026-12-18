"use client"

import { useMemo } from "react"
import { desktopSlotId, type DesktopTabNavigationBridge } from "@/contexts/community/desktop-tabs"
import { useDesktopPaneToggle } from "@/contexts/community/desktop-pane-context"
import type { DesktopHistorySlot } from "@/lib/community/navigation/application-location"
import { useDesktopTabs } from "@/hooks/community/use-desktop-tabs"
import { useWorkThreads } from "@/hooks/community/use-work-threads"
import { useDesktopWindowChrome } from "@/hooks/use-desktop-window-chrome"
import {
  useAttentionScopes,
  useCanonicalChannelsById,
  useCanonicalServersById,
  useDmProjection,
} from "@/lib/community-db/projections"
import { normalizeTabRouteKey, type TabKind } from "@/lib/community/navigation/tab-route-key"
import { DesktopTabBar } from "./desktop-tab-bar"
import type { DesktopTabBadgeState, DesktopTabViewItem } from "./desktop-tab-item"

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

export function DesktopTabsHost({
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
  const workThreadsQuery = useWorkThreads({ enabled })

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

  const workThreadByChannelId = useMemo(() => {
    const map = new Map<string, {
      title: string
      status: "idle" | "running" | "waiting_input" | "failed"
      runtime?: string
    }>()
    for (const thread of workThreadsQuery.data?.threads ?? []) {
      map.set(thread.channelId, {
        title: thread.title,
        status: thread.status,
        runtime: thread.runtime,
      })
    }
    return map
  }, [workThreadsQuery.data?.threads])

  const projectedTabs: DesktopTabViewItem[] = useMemo(() => {
    return tabsController.state.tabs.map((tab) => {
      const parsed = normalizeTabRouteKey(tab.routeKey)
      const active = tab.id === tabsController.state.activeTabId
      let kind: TabKind = tab.kind
      let title = tab.cachedTitle
      let subtitle: string | undefined
      let unread = false
      let mentionCount = 0
      let workStatus: DesktopTabBadgeState["workStatus"]
      let dmKind: "dm" | "group_dm" | undefined
      let avatarUrl: string | null | undefined
      let avatarName: string | null | undefined
      let avatarSeed: string | undefined
      let workRuntime: string | undefined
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
        if (channel?.type === "thread") {
          kind = "thread"
          title = channel.name || title
        } else {
          kind = "dm"
          title = dmMeta?.name || channel?.name || title
          dmKind = dmMeta?.dmKind ?? (channel?.type === "group_dm" ? "group_dm" : "dm")
          if (dmKind === "dm") {
            avatarUrl = dmMeta?.avatarUrl ?? null
            avatarName = dmMeta?.avatarName ?? title
            avatarSeed = dmMeta?.avatarSeed
          }
        }
        const scope = attentionByScopeId.get(parsed.entity.dmId)
        if (scope) {
          unread = scope.ordinaryUnread || (scope.unreadCount ?? 0) > 0
          mentionCount = scope.attentionCount
        }
      } else if (parsed?.entity.type === "work-thread") {
        kind = "work"
        const liveThread = workThreadByChannelId.get(parsed.entity.channelId)
        if (liveThread) {
          title = liveThread.title.trim() || "New thread"
          workStatus = liveThread.status
          workRuntime = liveThread.runtime
        }
        const scope = attentionByScopeId.get(parsed.entity.channelId)
        if (scope) {
          unread = scope.ordinaryUnread || (scope.unreadCount ?? 0) > 0
          mentionCount = scope.attentionCount
          if (scope.needsInput) workStatus = "waiting_input"
        }
      } else if (parsed?.entity.type === "work-home") {
        kind = "work"
        title = "Work Threads"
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
        badge: { unread, mentionCount, workStatus },
        dmKind,
        avatarUrl,
        avatarName,
        avatarSeed,
        workRuntime,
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
    workThreadByChannelId,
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
}
