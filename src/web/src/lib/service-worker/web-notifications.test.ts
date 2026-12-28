import { describe, expect, it, vi } from "vitest"
import {
  WEB_NOTIFICATION_ACTIVATE,
  createWebNotificationDeduper,
  deriveWebNotificationId,
  handleWebNotificationClearViewer,
  handleWebNotificationClick,
  handleWebNotificationDismissConversation,
  handleWebNotificationShow,
  parseWebNotificationData,
  parseWebNotificationShowPayload,
  validateCommunityNotificationHref,
  webNotificationConversationTag,
  webNotificationViewerTagPrefix,
  type WebNotificationDataV1,
} from "./web-notifications"

const ORIGIN = "https://alook.test"

function sampleData(overrides: Partial<WebNotificationDataV1> = {}): WebNotificationDataV1 {
  return {
    version: 1,
    notificationId: deriveWebNotificationId("viewer_1", "msg_1"),
    viewerUserId: "viewer_1",
    targetId: "channel_1",
    serverId: "server_1",
    messageId: "msg_1",
    seq: 7,
    href: "/c/channels/server_1/channel_1?seq=7",
    pathname: "/c/channels/server_1/channel_1",
    ...overrides,
  }
}

describe("web notification schema and helpers", () => {
  it("formats deterministic tags, prefixes, and IDs", () => {
    expect(webNotificationConversationTag("viewer_1", "channel_1")).toBe("alook:conv:viewer_1:channel_1")
    expect(webNotificationViewerTagPrefix("viewer_1")).toBe("alook:conv:viewer_1:")
    expect(deriveWebNotificationId("viewer_1", "msg_1")).toBe("v1:viewer_1:msg_1")
  })

  it("validates only same-origin community routes", () => {
    expect(validateCommunityNotificationHref("/c/channels/s1/c1?seq=5", ORIGIN)).toEqual({
      href: "/c/channels/s1/c1?seq=5",
      pathname: "/c/channels/s1/c1",
    })
    expect(validateCommunityNotificationHref("/c/me/dm_1", ORIGIN)).toEqual({
      href: "/c/me/dm_1",
      pathname: "/c/me/dm_1",
    })
    expect(validateCommunityNotificationHref("https://evil.test/c/me", ORIGIN)).toBeNull()
    expect(validateCommunityNotificationHref("//evil.test/c/me", ORIGIN)).toBeNull()
    expect(validateCommunityNotificationHref("/sign-in", ORIGIN)).toBeNull()
    expect(validateCommunityNotificationHref("/c/channels/s1/c1", "not a url")).toBeNull()
  })

  it("parses valid payloads and rejects malformed or mismatched fields", () => {
    const valid = sampleData()
    expect(parseWebNotificationData(valid, ORIGIN)).toEqual(valid)

    const dmValid = sampleData({
      serverId: undefined,
      seq: undefined,
      href: "/c/me/dm_1",
      pathname: "/c/me/dm_1",
    })
    expect(parseWebNotificationData(dmValid, ORIGIN)).toEqual(dmValid)

    expect(parseWebNotificationData(null, ORIGIN)).toBeNull()
    expect(parseWebNotificationData({ ...valid, version: 2 }, ORIGIN)).toBeNull()
    expect(parseWebNotificationData({ ...valid, notificationId: "bad id!" }, ORIGIN)).toBeNull()
    expect(parseWebNotificationData({ ...valid, viewerUserId: "../bad" }, ORIGIN)).toBeNull()
    expect(parseWebNotificationData({ ...valid, serverId: "../bad" }, ORIGIN)).toBeNull()
    expect(parseWebNotificationData({ ...valid, seq: 0 }, ORIGIN)).toBeNull()
    expect(
      parseWebNotificationData({ ...valid, pathname: "/c/channels/server_1/other" }, ORIGIN),
    ).toBeNull()

    expect(parseWebNotificationShowPayload({ title: "Alook", body: "Hello", data: valid }, ORIGIN)).toEqual({
      title: "Alook",
      body: "Hello",
      data: valid,
    })
    expect(parseWebNotificationShowPayload(null, ORIGIN)).toBeNull()
    expect(parseWebNotificationShowPayload({ title: 1, body: "Hello", data: valid }, ORIGIN)).toBeNull()
    expect(parseWebNotificationShowPayload({ title: "  ", body: "Hello", data: valid }, ORIGIN)).toBeNull()
    expect(parseWebNotificationShowPayload({ title: "Hi", body: "Hello", data: {} }, ORIGIN)).toBeNull()
  })

  it("deduplicates IDs within TTL and evicts oldest entries past capacity", () => {
    const deduper = createWebNotificationDeduper(2, 1_000)
    expect(deduper.isDuplicate("a", 0)).toBe(false)
    expect(deduper.isDuplicate("a", 500)).toBe(true)
    expect(deduper.isDuplicate("b", 600)).toBe(false)
    expect(deduper.isDuplicate("c", 700)).toBe(false)
    expect(deduper.isDuplicate("a", 800)).toBe(false)
    expect(deduper.isDuplicate("c", 2_000)).toBe(false)
  })
})

describe("service worker web notification handlers", () => {
  it("shows valid notifications, deduplicates across tabs, and suppresses focused target tabs", async () => {
    const showNotification = vi.fn(async () => undefined)
    let windowClients: Array<{
      url: string
      focused: boolean
      visibilityState: DocumentVisibilityState
      focus: () => Promise<unknown>
      navigate: (url: string) => Promise<unknown>
      postMessage: (message: unknown, transfer: Transferable[]) => void
    }> = [
      {
        url: `${ORIGIN}/c/me/friends`,
        focused: true,
        visibilityState: "visible",
        focus: vi.fn(async () => undefined),
        navigate: vi.fn(async () => null),
        postMessage: vi.fn(),
      },
      {
        url: "invalid-url",
        focused: true,
        visibilityState: "visible",
        focus: vi.fn(async () => undefined),
        navigate: vi.fn(async () => null),
        postMessage: vi.fn(),
      },
    ]
    const sw = {
      location: { origin: ORIGIN },
      registration: { showNotification, getNotifications: vi.fn(async () => []) },
      clients: {
        matchAll: vi.fn(async () => windowClients),
        openWindow: vi.fn(async () => null),
      },
    }
    const deduper = createWebNotificationDeduper()
    const payload = { title: "Server · #general", body: "Alice: Hello", data: sampleData() }

    expect(await handleWebNotificationShow(sw, {}, deduper, 100)).toBe(false)
    expect(await handleWebNotificationShow(sw, payload, deduper, 100)).toBe(true)
    expect(showNotification).toHaveBeenCalledExactlyOnceWith("Server · #general", {
      body: "Alice: Hello",
      icon: "/icon-192.png",
      tag: "alook:conv:viewer_1:channel_1",
      renotify: true,
      data: payload.data,
    })

    // Duplicate delivery from a second tab is dropped.
    expect(await handleWebNotificationShow(sw, payload, deduper, 200)).toBe(false)
    expect(showNotification).toHaveBeenCalledTimes(1)

    // Focused visible tab already viewing target suppresses delivery.
    windowClients = [
      {
        url: `${ORIGIN}/c/channels/server_1/channel_1?seq=2`,
        focused: true,
        visibilityState: "visible",
        focus: vi.fn(async () => undefined),
        navigate: vi.fn(async () => null),
        postMessage: vi.fn(),
      },
    ]
    const nextPayload = {
      ...payload,
      data: sampleData({ messageId: "msg_2", notificationId: deriveWebNotificationId("viewer_1", "msg_2") }),
    }
    expect(await handleWebNotificationShow(sw, nextPayload, deduper, 300)).toBe(false)
    expect(showNotification).toHaveBeenCalledTimes(1)
  })

  it("dismisses by exact conversation tag and clears all notifications for one viewer", async () => {
    const closeA = vi.fn()
    const closeB = vi.fn()
    const closeOther = vi.fn()
    const registration = {
      getNotifications: vi.fn(async (filter?: { tag?: string }) => {
        if (filter?.tag === "alook:conv:viewer_1:channel_1") {
          return [{ tag: filter.tag, data: sampleData(), close: closeA }]
        }
        return [
          { tag: "alook:conv:viewer_1:channel_1", data: sampleData(), close: closeA },
          { tag: "alook:conv:viewer_1:dm_2", data: undefined, close: closeB },
          {
            tag: "alook:conv:viewer_2:channel_1",
            data: sampleData({ viewerUserId: "viewer_2" }),
            close: closeOther,
          },
        ]
      }),
    }

    expect(await handleWebNotificationDismissConversation(registration, "../bad", "channel_1")).toBe(0)
    expect(await handleWebNotificationDismissConversation(registration, "viewer_1", "channel_1")).toBe(1)
    expect(closeA).toHaveBeenCalledOnce()

    closeA.mockClear()
    expect(await handleWebNotificationClearViewer(registration, "../bad")).toBe(0)
    expect(await handleWebNotificationClearViewer(registration, "viewer_1")).toBe(2)
    expect(closeA).toHaveBeenCalledOnce()
    expect(closeB).toHaveBeenCalledOnce()
    expect(closeOther).not.toHaveBeenCalled()
  })

  it(
    "focuses the best tab for SPA activation, respects viewer-mismatch, and falls back to navigate/openWindow",
    async () => {
    const data = sampleData()
    const makeClient = (
      url: string,
      opts: {
        focused?: boolean
        visibilityState?: DocumentVisibilityState
        reply?: unknown
        throwOnPost?: boolean
        navigateResult?: unknown
        rejectNavigate?: boolean
      } = {},
    ) => ({
      url,
      focused: opts.focused ?? false,
      visibilityState: opts.visibilityState ?? "hidden",
      focus: vi.fn(async () => undefined),
      navigate: opts.rejectNavigate
        ? vi.fn(async () => { throw new Error("navigate rejected") })
        : vi.fn(async () => (opts.navigateResult === undefined ? { id: "nav" } : opts.navigateResult)),
      postMessage: vi.fn((message: unknown, transfer?: Transferable[]) => {
        if (opts.throwOnPost) throw new Error("port closed")
        const port = transfer?.[0] as MessagePort | undefined
        if (opts.reply !== undefined && port) {
          port.postMessage(opts.reply)
        }
        return message
      }),
    })

    // 1) Invalid notification data closes and ignores.
    const invalidClose = vi.fn()
    const openWindow = vi.fn(async () => null)
    const emptySw = {
      location: { origin: ORIGIN },
      registration: { showNotification: vi.fn(), getNotifications: vi.fn(async () => []) },
      clients: { matchAll: vi.fn(async () => []), openWindow },
    }
    expect(
      await handleWebNotificationClick(emptySw, { notification: { data: { bad: true }, close: invalidClose } }),
    ).toBe("ignored")
    expect(invalidClose).toHaveBeenCalledOnce()
    expect(openWindow).not.toHaveBeenCalled()

    // 2) No open /c window opens a new window.
    const closeOpen = vi.fn()
    expect(
      await handleWebNotificationClick(emptySw, { notification: { data, close: closeOpen } }),
    ).toBe("opened")
    expect(openWindow).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/c/channels/server_1/channel_1?seq=7`)

    // 3) Prefers matching visible focused /c tab and activates SPA via MessageChannel.
    const otherTab = makeClient(`${ORIGIN}/c/me/friends`, { visibilityState: "hidden" })
    const pricingTab = makeClient(`${ORIGIN}/pricing`, { focused: true, visibilityState: "visible" })
    const targetTab = makeClient(`${ORIGIN}/c/channels/server_1/channel_1`, {
      focused: true,
      visibilityState: "visible",
      reply: { accepted: true },
    })
    const activeSw = {
      location: { origin: ORIGIN },
      registration: { showNotification: vi.fn(), getNotifications: vi.fn(async () => []) },
      clients: { matchAll: vi.fn(async () => [pricingTab, otherTab, targetTab]), openWindow: vi.fn() },
    }
    expect(
      await handleWebNotificationClick(activeSw, { notification: { data, close: vi.fn() } }),
    ).toBe("activated")
    expect(targetTab.focus).toHaveBeenCalledOnce()
    expect(targetTab.postMessage).toHaveBeenCalledWith(
      { type: WEB_NOTIFICATION_ACTIVATE, data },
      [expect.anything()],
    )
    expect(targetTab.navigate).not.toHaveBeenCalled()

    // 4) Viewer mismatch stops without navigating or opening a window.
    const mismatchTab = makeClient(`${ORIGIN}/c/me/friends`, {
      reply: { accepted: false, reason: "viewer-mismatch" },
    })
    const mismatchSw = {
      location: { origin: ORIGIN },
      registration: { showNotification: vi.fn(), getNotifications: vi.fn(async () => []) },
      clients: { matchAll: vi.fn(async () => [mismatchTab]), openWindow: vi.fn() },
    }
    expect(
      await handleWebNotificationClick(mismatchSw, { notification: { data, close: vi.fn() } }),
    ).toBe("viewer-mismatch")
    expect(mismatchTab.navigate).not.toHaveBeenCalled()
    expect(mismatchSw.clients.openWindow).not.toHaveBeenCalled()

    // 5) Timeout / unavailable falls back to client.navigate.
    const slowTab = makeClient(`${ORIGIN}/c/me/friends`)
    const slowSw = {
      location: { origin: ORIGIN },
      registration: { showNotification: vi.fn(), getNotifications: vi.fn(async () => []) },
      clients: { matchAll: vi.fn(async () => [slowTab]), openWindow: vi.fn() },
    }
    expect(
      await handleWebNotificationClick(slowSw, { notification: { data, close: vi.fn() } }, 10),
    ).toBe("navigated")
    expect(slowTab.navigate).toHaveBeenCalledExactlyOnceWith(
      `${ORIGIN}/c/channels/server_1/channel_1?seq=7`,
    )

    // 6) Unavailable reply + rejected navigate falls back to openWindow.
    const brokenTab = makeClient(`${ORIGIN}/c/me/friends`, {
      reply: { accepted: false, reason: "unavailable" },
      rejectNavigate: true,
    })
    const fallbackOpen = vi.fn(async () => null)
    const brokenSw = {
      location: { origin: ORIGIN },
      registration: { showNotification: vi.fn(), getNotifications: vi.fn(async () => []) },
      clients: { matchAll: vi.fn(async () => [brokenTab]), openWindow: fallbackOpen },
    }
    expect(
      await handleWebNotificationClick(brokenSw, { notification: { data, close: vi.fn() } }),
    ).toBe("opened")
    expect(fallbackOpen).toHaveBeenCalledExactlyOnceWith(
      `${ORIGIN}/c/channels/server_1/channel_1?seq=7`,
    )

    // 7) postMessage throw + null navigate falls back to openWindow.
    const nullNavTab = makeClient(`${ORIGIN}/c/me/friends`, {
      throwOnPost: true,
      navigateResult: null,
    })
    const openOnNull = vi.fn(async () => null)
    const nullNavSw = {
      location: { origin: ORIGIN },
      registration: { showNotification: vi.fn(), getNotifications: vi.fn(async () => []) },
      clients: { matchAll: vi.fn(async () => [nullNavTab]), openWindow: openOnNull },
    }
    expect(
      await handleWebNotificationClick(nullNavSw, { notification: { data, close: vi.fn() } }),
    ).toBe("opened")
    expect(openOnNull).toHaveBeenCalledOnce()
  })
})
