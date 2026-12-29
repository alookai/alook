import { describe, expect, it } from "vitest"
import type { AttentionScopeRow } from "@/lib/community-db/schema"
import { projectHomeRailAttention, projectNativeUnreadBadge } from "./forum-sidebar"

function scope(overrides: Partial<AttentionScopeRow>): AttentionScopeRow {
  return {
    scopeId: "dm_1",
    channelId: "dm_1",
    serverId: null,
    parentChannelId: null,
    ordinaryUnread: true,
    passiveUnread: true,
    lastUnreadSeq: 5,
    unreadCount: 1,
    lastAttentionSeq: null,
    attentionCount: 0,
    ...overrides,
  }
}

describe("projectHomeRailAttention", () => {
  it("sums eligible 1:1 DM, group DM, and group DM thread unread counts without double-counting mentions", () => {
    const result = projectHomeRailAttention([
      scope({ scopeId: "dm_1", channelId: "dm_1", unreadCount: 4, attentionCount: 0 }),
      scope({ scopeId: "gdm_1", channelId: "gdm_1", unreadCount: 5, attentionCount: 2 }),
      scope({
        scopeId: "gdm_thread_1",
        channelId: "gdm_thread_1",
        parentChannelId: "gdm_1",
        unreadCount: 2,
        attentionCount: 1,
      }),
    ])
    expect(result).toEqual({ unread: true, count: 11 })
  })

  it("ignores server scopes and muted or passive-only DM scopes", () => {
    const result = projectHomeRailAttention([
      scope({ scopeId: "ch_srv", channelId: "ch_srv", serverId: "srv_1", unreadCount: 9, attentionCount: 3 }),
      scope({
        scopeId: "dm_muted",
        channelId: "dm_muted",
        ordinaryUnread: false,
        passiveUnread: true,
        unreadCount: undefined,
        attentionCount: 0,
      }),
    ])
    expect(result).toEqual({ unread: false, count: 0 })
  })

  it("counts mention-only fallback group DM scopes and prevents 0-flash during partial-read resync", () => {
    const result = projectHomeRailAttention([
      scope({
        scopeId: "gdm_mentions_only",
        channelId: "gdm_mentions_only",
        ordinaryUnread: false,
        passiveUnread: false,
        unreadCount: undefined,
        attentionCount: 3,
      }),
      scope({
        scopeId: "dm_partial_read",
        channelId: "dm_partial_read",
        ordinaryUnread: true,
        unreadCount: undefined,
        attentionCount: 0,
      }),
    ])
    expect(result).toEqual({ unread: true, count: 4 })
  })
})

describe("projectNativeUnreadBadge", () => {
  it("combines unmuted DM unread counts with server mention counts", () => {
    const result = projectNativeUnreadBadge([
      scope({ scopeId: "dm_1", channelId: "dm_1", unreadCount: 3, attentionCount: 0 }),
      scope({
        scopeId: "ch_mention",
        channelId: "ch_mention",
        serverId: "srv_1",
        ordinaryUnread: false,
        passiveUnread: true,
        unreadCount: undefined,
        attentionCount: 4,
      }),
    ])
    expect(result).toEqual({ count: 7, hasUnread: true })
  })

  it("emits dot-only unread when only unmuted server channels are unread", () => {
    const result = projectNativeUnreadBadge([
      scope({
        scopeId: "ch_unmuted",
        channelId: "ch_unmuted",
        serverId: "srv_1",
        ordinaryUnread: true,
        passiveUnread: false,
        unreadCount: undefined,
        attentionCount: 0,
      }),
    ])
    expect(result).toEqual({ count: 0, hasUnread: true })
  })

  it("excludes muted and passive-only channels and DMs", () => {
    const result = projectNativeUnreadBadge([
      scope({
        scopeId: "ch_muted",
        channelId: "ch_muted",
        serverId: "srv_1",
        ordinaryUnread: false,
        passiveUnread: true,
        unreadCount: undefined,
        attentionCount: 0,
      }),
      scope({
        scopeId: "dm_muted",
        channelId: "dm_muted",
        serverId: null,
        ordinaryUnread: false,
        passiveUnread: true,
        unreadCount: undefined,
        attentionCount: 0,
      }),
    ])
    expect(result).toEqual({ count: 0, hasUnread: false })
  })
})
