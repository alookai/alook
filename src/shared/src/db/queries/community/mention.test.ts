import { describe, expect, it, vi } from "vitest"
import { buildUnreadMentionScopesAnchorScopedQuery } from "./mention"

describe("buildUnreadMentionScopesAnchorScopedQuery", () => {
  it("builds a grouped unread mention scope query over anchor channel ids", async () => {
    const rows = [{
      channelId: "channel_1",
      serverId: "server_1",
      parentChannelId: null,
      attentionCount: 2,
      lastAttentionSeq: 8,
    }]
    const chain: Record<string, ReturnType<typeof vi.fn>> = {}
    chain.from = vi.fn(() => chain)
    chain.innerJoin = vi.fn(() => chain)
    chain.leftJoin = vi.fn(() => chain)
    chain.crossJoin = vi.fn(() => chain)
    chain.where = vi.fn(() => chain)
    chain.groupBy = vi.fn().mockResolvedValue(rows)
    const db = { select: vi.fn(() => chain) }

    await expect(buildUnreadMentionScopesAnchorScopedQuery(db as never, "user_1", ["channel_1"])).resolves.toEqual(rows)
    expect(db.select).toHaveBeenCalledTimes(2)
    expect(chain.groupBy).toHaveBeenCalledOnce()
  })
})
