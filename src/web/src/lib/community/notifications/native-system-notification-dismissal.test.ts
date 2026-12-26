import { describe, expect, it, vi } from "vitest"
import {
  createNativeSystemNotificationConversationDismissalQueue,
  createNativeSystemNotificationDismissalQueue,
  dismissInboxConversationIfCleared,
  type NativeSystemNotificationDismissalDeps,
} from "./native-system-notification-dismissal"

function deps(
  values: Map<string, string>,
  overrides: Partial<NativeSystemNotificationDismissalDeps> = {},
): NativeSystemNotificationDismissalDeps {
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => { values.delete(key) },
    now: () => 1_000,
    ...overrides,
  }
}

describe("native notification dismissal handoff", () => {
  const notificationId = "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"

  it("completes an exact platform and destination match once", () => {
    const values = new Map<string, string>()
    const queue = createNativeSystemNotificationDismissalQueue(deps(values))
    expect(queue.queue("mobile", "viewer_1", notificationId, "/c/me/channel_1")).toBe(true)
    expect(queue.peek("desktop", "viewer_1", "/c/me/channel_1")).toBeNull()
    expect(queue.peek("mobile", "viewer_1", "/c/me/channel_2")).toBeNull()
    expect(queue.peek("mobile", "viewer_1", "/c/me/channel_1")).toBe(notificationId)
    expect(queue.complete("mobile", "viewer_1", "/c/me/channel_2", notificationId)).toBe(false)
    expect(queue.complete("mobile", "viewer_1", "/c/me/channel_1", notificationId)).toBe(true)
    expect(queue.peek("mobile", "viewer_1", "/c/me/channel_1")).toBeNull()
  })

  it("rejects unsafe values and removes corrupt or expired handoffs", () => {
    const values = new Map<string, string>()
    const queue = createNativeSystemNotificationDismissalQueue(deps(values))
    expect(queue.queue("desktop", "viewer_1", "bad", "/c/me/channel_1")).toBe(false)
    expect(queue.queue("desktop", "viewer_1", notificationId, "https://evil.test/c/me/channel_1")).toBe(false)

    values.set("alook:native-system-notification:pending-dismissal", "corrupt")
    expect(queue.peek("desktop", "viewer_1", "/c/me/channel_1")).toBeNull()
    expect(values.size).toBe(0)

    values.set("alook:native-system-notification:pending-dismissal", JSON.stringify({
      version: 1,
      platform: "desktop",
      notificationId,
      pathname: "/c/me/channel_1",
      expiresAt: 1_000,
    }))
    expect(queue.peek("desktop", "viewer_1", "/c/me/channel_1")).toBeNull()
    expect(values.size).toBe(0)
  })

  it("keeps navigation best-effort when session storage is unavailable", () => {
    const queue = createNativeSystemNotificationDismissalQueue(deps(new Map(), {
      getItem: () => { throw new Error("blocked") },
      setItem: () => { throw new Error("blocked") },
      removeItem: vi.fn(),
    }))
    expect(queue.queue("mobile", "viewer_1", notificationId, "/c/me/channel_1")).toBe(false)
    expect(queue.peek("mobile", "viewer_1", "/c/me/channel_1")).toBeNull()
  })

  it("drops an invalid handoff even when storage removal is blocked", () => {
    const values = new Map([
      ["alook:native-system-notification:pending-dismissal", "corrupt"],
    ])
    const removeItem = vi.fn(() => { throw new Error("blocked") })
    const queue = createNativeSystemNotificationDismissalQueue(deps(values, { removeItem }))

    expect(queue.peek("mobile", "viewer_1", "/c/me/channel_1")).toBeNull()
    expect(removeItem).toHaveBeenCalledOnce()
  })

  it("matches targetId across message-door redirects and keeps multiple queued notifications bounded", () => {
    const values = new Map<string, string>()
    const queue = createNativeSystemNotificationDismissalQueue(deps(values))
    const secondId = "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"
    expect(queue.queue("mobile", "viewer_1", notificationId, "/c/messages/msg_1", "channel_1")).toBe(true)
    expect(queue.queue("mobile", "viewer_1", secondId, "/c/messages/msg_2", "dm_2")).toBe(true)

    expect(queue.peek("mobile", "viewer_1", "/c/messages/other_msg")).toBeNull()
    expect(queue.peek("mobile", "viewer_1", "/c/channels/server_1/channel_1")).toBe(notificationId)
    expect(queue.complete("mobile", "viewer_1", "/c/channels/server_1/channel_1", notificationId)).toBe(true)
    expect(queue.peek("mobile", "viewer_1", "/c/channels/server_1/channel_1")).toBeNull()

    expect(queue.peek("mobile", "viewer_1", "/c/me/dm_2")).toBe(secondId)
    expect(queue.complete("mobile", "viewer_1", "/c/me/dm_2", secondId)).toBe(true)
    expect(values.size).toBe(0)
  })
})

describe("native notification conversation dismissal revisions", () => {
  const target = { kind: "server" as const, serverId: "server_1", channelId: "channel_1" }
  const key = "alook:native-system-notification:conversation-dismissals"
  it("keeps a newer demand when an older dismissal completes, including remove/recreate ABA", () => {
    const values = new Map<string, string>()
    const queue = createNativeSystemNotificationConversationDismissalQueue(deps(values))
    queue.queue("desktop", "viewer_1", target)
    const first = queue.pending("desktop", "viewer_1")[0]!
    queue.queue("desktop", "viewer_1", target)
    const second = queue.pending("desktop", "viewer_1")[0]!
    expect(second.revision).not.toBe(first.revision)
    expect(queue.complete("desktop", "viewer_1", target, first.revision)).toBe(false)
    expect(queue.complete("desktop", "viewer_2", target, second.revision)).toBe(false)
    expect(queue.complete("mobile", "viewer_1", target, second.revision)).toBe(false)
    expect(queue.complete("desktop", "viewer_1", target, second.revision)).toBe(true)
    queue.queue("desktop", "viewer_1", target)
    expect(queue.complete("desktop", "viewer_1", target, second.revision)).toBe(false)
    expect(queue.pending("desktop", "viewer_1")).toHaveLength(1)
  })
  it("rejects and removes unversioned-old demand without conversion", () => {
    const values = new Map([[key, JSON.stringify([{ version: 1, platform: "mobile", viewerUserId: "viewer_1", target }])]])
    const queue = createNativeSystemNotificationConversationDismissalQueue(deps(values))
    expect(queue.pending("mobile", "viewer_1")).toEqual([])
    expect(values.has(key)).toBe(false)
    expect(createNativeSystemNotificationConversationDismissalQueue(deps(values)).pending("mobile", "viewer_1")).toEqual([])
  })
  it("bounds scopes and rejects corrupt storage, unsafe identities, and failed writes", () => {
    const values = new Map<string, string>()
    const queue = createNativeSystemNotificationConversationDismissalQueue(deps(values))
    for (let i=0; i<65; i++) queue.queue("desktop", "viewer_1", { kind:"dm", channelId:`dm_${i}` })
    expect(queue.pending("desktop", "viewer_1")).toHaveLength(64)
    expect(queue.pending("desktop", "viewer_1")[0]!.target.channelId).toBe("dm_1")
    expect(queue.queue("desktop", "../viewer", target)).toBe(false)
    values.set(key, "broken")
    expect(queue.pending("desktop", "viewer_1")).toEqual([])
    expect(values.size).toBe(0)
    const blocked = createNativeSystemNotificationConversationDismissalQueue(deps(values,{setItem:()=>{throw new Error("blocked")}}))
    expect(blocked.queue("mobile", "viewer_1", target)).toBe(false)
  })
})

describe("dismissInboxConversationIfCleared", () => {
  function makeRegistry(options: {
    accountId?: string | null
    channels?: Array<[string, { type?: string | null; serverId?: string | null }]>
    scopes?: Array<[string, { lastUnreadSeq?: number | null; lastAttentionSeq?: number | null }]>
  } = {}) {
    return {
      accountId: options.accountId === undefined ? "viewer_1" : options.accountId,
      collections: {
        channels: new Map(options.channels ?? []),
        attentionScopes: new Map(options.scopes ?? []),
      },
    }
  }

  it("dismisses server, dm, group_dm, and direct side-thread targets when cleared through throughSeq", () => {
    const dismiss = vi.fn()
    const registry = makeRegistry({
      channels: [
        ["ch_srv", { type: "text", serverId: "s_1" }],
        ["ch_dm", { type: "dm", serverId: null }],
        ["ch_gdm", { type: "group_dm", serverId: null }],
        ["ch_gdm_thread", { type: "thread", serverId: null }],
      ],
      scopes: [
        ["ch_srv", { lastUnreadSeq: 5, lastAttentionSeq: 5 }],
        ["ch_dm", { lastUnreadSeq: 4, lastAttentionSeq: null }],
        ["ch_gdm", { lastUnreadSeq: 3, lastAttentionSeq: 3 }],
        ["ch_gdm_thread", { lastUnreadSeq: 2, lastAttentionSeq: 2 }],
      ],
    })
    expect(dismissInboxConversationIfCleared(registry, "ch_srv", 5, dismiss)).toBe(true)
    expect(dismissInboxConversationIfCleared(registry, "ch_dm", 4, dismiss)).toBe(true)
    expect(dismissInboxConversationIfCleared(registry, "ch_gdm", 3, dismiss)).toBe(true)
    expect(dismissInboxConversationIfCleared(registry, "ch_gdm_thread", 2, dismiss)).toBe(true)
    expect(dismiss.mock.calls).toEqual([
      ["viewer_1", { kind: "server", serverId: "s_1", channelId: "ch_srv" }],
      ["viewer_1", { kind: "dm", channelId: "ch_dm" }],
      ["viewer_1", { kind: "dm", channelId: "ch_gdm" }],
      ["viewer_1", { kind: "dm", channelId: "ch_gdm_thread" }],
    ])
  })

  it("guards invalid inputs, missing account/channel, newer unreads, and minUnreadSeqExclusive", () => {
    const dismiss = vi.fn()
    const registry = makeRegistry({
      channels: [["ch_1", { type: "text", serverId: "s_1" }]],
      scopes: [["ch_1", { lastUnreadSeq: 6, lastAttentionSeq: 7 }]],
    })
    expect(dismissInboxConversationIfCleared(registry, "ch_1", 0, dismiss)).toBe(false)
    expect(dismissInboxConversationIfCleared(registry, "ch_1", Number.NaN, dismiss)).toBe(false)
    expect(dismissInboxConversationIfCleared(registry, "ch_missing", 10, dismiss)).toBe(false)
    expect(dismissInboxConversationIfCleared(makeRegistry({ accountId: null, channels: [["ch_1", { type: "text", serverId: "s_1" }]] }), "ch_1", 10, dismiss)).toBe(false)
    expect(dismissInboxConversationIfCleared(registry, "ch_1", 6, dismiss)).toBe(false)
    expect(dismissInboxConversationIfCleared(registry, "ch_1", 8, dismiss, { minUnreadSeqExclusive: 7 })).toBe(false)
    expect(dismiss).not.toHaveBeenCalled()
    expect(dismissInboxConversationIfCleared(registry, "ch_1", 8, dismiss, { minUnreadSeqExclusive: 6 })).toBe(true)
    expect(dismiss).toHaveBeenCalledExactlyOnceWith("viewer_1", { kind: "server", serverId: "s_1", channelId: "ch_1" })
  })
})
