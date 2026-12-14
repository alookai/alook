import { describe, expect, it } from "vitest"
import type { AttentionScopeRow } from "@/lib/community-db/schema"
import { projectHomeRailAttention } from "./forum-sidebar"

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
