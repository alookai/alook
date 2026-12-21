"use client"

import { noop, type QueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { forumTagFromUrl, readForumTagSelection } from "../channels/forum-tag-selection"
import { conversationEntryOptions } from "./conversation-entry"

export type ConversationNavigationTarget = {
  href: string
  viewerId: string
  channelId: string
  serverId?: string
  scopeKind: "channel" | "dm"
  expectedSurfaceKind?: "channel" | "forum" | "thread" | "dm" | "work_thread"
  anchorMessageId?: string
  anchorSeq?: number
}

export function startConversationNavigationWarmup(client: QueryClient, target: ConversationNavigationTarget) {
  const channel = getCommunityDbRegistry(client)?.collections.channels.get(target.channelId)
  const isForum = target.expectedSurfaceKind === "forum" || channel?.type === "forum"
  let tag: string | null = null
  if (isForum) {
    const search = new URL(target.href, "https://alook.test").searchParams
    let stored = "All"
    try { if (typeof window !== "undefined") stored = readForumTagSelection(window.localStorage, target.channelId) } catch {}
    const selected = forumTagFromUrl(search.get("tag")) ?? stored
    tag = selected === "All" ? null : selected
  }
  const options = conversationEntryOptions(client, {
    channelId: target.channelId,
    serverId: target.serverId ?? null,
    anchorMessageId: target.anchorMessageId,
    anchorSeq: target.anchorSeq,
    tag,
  })
  return client.query({ ...options, select: undefined }).catch(noop)
}
