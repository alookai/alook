import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import {
  bindAccountLocalStorageOwner,
  clearAccountLocalStorage,
  LOCAL_STORAGE_OWNER_KEY,
} from "./account-local-storage"
import { forumTagSelectionKey } from "./channels/forum-tag-selection"
import { draftStorageKey, readComposerDraft, scheduleComposerDraftWrite } from "./messages/composer-draft"
import { getLastChannel, lastChannelKey, setLastChannel } from "./navigation/last-channel"
import { commitLastCommunityRoute, lastCommunityRouteKey } from "./navigation/last-community-route"
import { getLastMeLeaf, setLastMeLocation } from "./navigation/last-me-location"
import { desktopTabsStorageKey } from "./navigation/desktop-tabs-store"
import { gentleReminderDismissStorageKey } from "./rail/gentle-reminders"
import { dmMentionGroupMutedKey } from "@/components/community/channels/dm/dm-mention-group"
import { daemonUpdateCollapseStorageKey } from "@/components/community/shell/user-bar/use-shell-daemon-update-controller"
import { MESSAGE_BLOCK_EXPANDED_STORAGE_KEY } from "@/hooks/community/use-message-block-actions"

describe("account-local-storage", () => {
  let backing: Map<string, string>
  let sessionBacking: Map<string, string>

  afterEach(() => {
    vi.useRealTimers()
  })

  beforeEach(() => {
    vi.useFakeTimers()
    backing = new Map()
    sessionBacking = new Map()
    vi.unstubAllGlobals()
    vi.stubGlobal("window", new EventTarget())
    vi.stubGlobal("localStorage", {
      get length() {
        return backing.size
      },
      key: vi.fn((index: number) => Array.from(backing.keys())[index] ?? null),
      getItem: vi.fn((key: string) => backing.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        backing.set(key, value)
      }),
      removeItem: vi.fn((key: string) => {
        backing.delete(key)
      }),
    })
    vi.stubGlobal("sessionStorage", {
      get length() {
        return sessionBacking.size
      },
      key: vi.fn((index: number) => Array.from(sessionBacking.keys())[index] ?? null),
      getItem: vi.fn((key: string) => sessionBacking.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        sessionBacking.set(key, value)
      }),
      removeItem: vi.fn((key: string) => {
        sessionBacking.delete(key)
      }),
    })
  })

  it("clears last-channel, last-me, composer drafts, and pending draft timers on retirement", () => {
    bindAccountLocalStorageOwner("user-a")
    setLastChannel("srv_1", "ch_1")
    setLastMeLocation("/c/me/dm_1")
    backing.set("alook:work-threads:lastThreadId", "wt_thread_b")
    commitLastCommunityRoute("user-a", "/c/channels/srv_1/ch_1")
    backing.set(draftStorageKey("ch_1"), JSON.stringify({ type: "doc", content: [] }))
    backing.set("community:collapsedCategories:server%3Asrv_1", JSON.stringify(["cat_1"]))
    backing.set("alook:work-threads:collapsed:user-a", JSON.stringify(["proj_1"]))
    backing.set("alook:work-threads:unread:user-a", JSON.stringify({ unread: { ch_wt_1: true }, seenAt: {} }))
    backing.set("alook:work-threads:order:user-a", JSON.stringify({ projects: ["proj_1"], threads: {} }))
    backing.set(desktopTabsStorageKey("user-a"), JSON.stringify({ version: 1, accountId: "user-a", tabs: [], activeTabId: "t1", closedStack: [] }))
    backing.set(gentleReminderDismissStorageKey("user-a"), JSON.stringify({ "k1": 123 }))
    backing.set("community:inboxTriageMuted:user-a", "1")
    backing.set(dmMentionGroupMutedKey("user-a"), "1")
    backing.set(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY, JSON.stringify(["msg_secret_1"]))
    backing.set(forumTagSelectionKey("ch_forum_1"), "bugs")
    backing.set("alook:daemon-update-check:user-a", "0.1.99")
    backing.set(daemonUpdateCollapseStorageKey("user-a", "0.1.99"), "1")
    backing.set("alook-server-theme-mode-overrides", JSON.stringify({ srv_1: "dark" }))
    backing.set("alook-server-theme-opt-outs", JSON.stringify({ srv_1: true }))
    backing.set("alook:native-system-notification:conversation-dismissals", JSON.stringify([{ viewerUserId: "user-a" }]))
    backing.set("alook:first-touch-v1", JSON.stringify({ firstLandingPage: "/pricing" }))
    backing.set("alook:wae-dau:user-a:web", "2026-12-21")
    backing.set("alook:first-human-message-pending", JSON.stringify({ accountId: "user-a", armedAt: 1 }))
    backing.set("alook-theme", "dark")
    scheduleComposerDraftWrite("ch_2", { type: "doc", content: [{ type: "paragraph" }] }, 500)
    const onReset = vi.fn()
    const unsubscribe = registerAccountStorageResetListener(onReset)

    clearAccountLocalStorage("user-a")
    vi.advanceTimersByTime(1000)

    expect(onReset).toHaveBeenCalledTimes(1)
    unsubscribe()
    clearAccountLocalStorage("user-a")
    expect(onReset).toHaveBeenCalledTimes(1)

    expect(getLastChannel("srv_1")).toBeNull()
    expect(getLastMeLeaf()).toBeNull()
    expect(backing.has("alook:work-threads:lastThreadId")).toBe(false)
    expect(backing.has(lastChannelKey("srv_1"))).toBe(false)
    expect(backing.has(lastCommunityRouteKey("user-a"))).toBe(false)
    expect(backing.has(draftStorageKey("ch_1"))).toBe(false)
    expect(backing.has(draftStorageKey("ch_2"))).toBe(false)
    expect(backing.has("community:collapsedCategories:server%3Asrv_1")).toBe(false)
    expect(backing.has("alook:work-threads:collapsed:user-a")).toBe(false)
    expect(backing.has("alook:work-threads:unread:user-a")).toBe(false)
    expect(backing.has("alook:work-threads:order:user-a")).toBe(false)
    expect(backing.has(desktopTabsStorageKey("user-a"))).toBe(false)
    expect(backing.has(gentleReminderDismissStorageKey("user-a"))).toBe(false)
    expect(backing.has("community:inboxTriageMuted:user-a")).toBe(false)
    expect(backing.has(dmMentionGroupMutedKey("user-a"))).toBe(false)
    expect(backing.has(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)).toBe(false)
    expect(backing.has(forumTagSelectionKey("ch_forum_1"))).toBe(false)
    expect(backing.has("alook:daemon-update-check:user-a")).toBe(false)
    expect(backing.has(daemonUpdateCollapseStorageKey("user-a", "0.1.99"))).toBe(false)
    expect(backing.has("alook-server-theme-mode-overrides")).toBe(false)
    expect(backing.has("alook-server-theme-opt-outs")).toBe(false)
    expect(backing.has("alook:native-system-notification:conversation-dismissals")).toBe(false)
    expect(backing.has("alook:first-touch-v1")).toBe(false)
    expect(backing.has("alook:wae-dau:user-a:web")).toBe(false)
    expect(backing.has("alook:first-human-message-pending")).toBe(false)
    expect(readComposerDraft("ch_2")).toBeNull()
    expect(backing.has(LOCAL_STORAGE_OWNER_KEY)).toBe(false)
    expect(backing.get("alook-theme")).toBe("dark")
  })

  it("purges previous account localStorage when a different account binds on startup", () => {
    bindAccountLocalStorageOwner("user-a")
    setLastChannel("srv_1", "ch_secret")
    backing.set("alook:work-threads:lastThreadId", "wt_secret")
    backing.set(draftStorageKey("dm_secret"), JSON.stringify({ type: "doc", content: [] }))
    backing.set("alook:work-threads:order:user-a", JSON.stringify({ projects: ["proj_secret"], threads: {} }))
    backing.set(desktopTabsStorageKey("user-a"), JSON.stringify({ version: 1, accountId: "user-a", tabs: [], activeTabId: "t1", closedStack: [] }))
    backing.set(gentleReminderDismissStorageKey("user-a"), JSON.stringify({ "k1": 123 }))
    backing.set("community:inboxTriageMuted:user-a", "1")
    backing.set(dmMentionGroupMutedKey("user-a"), "1")
    backing.set(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY, JSON.stringify(["msg_secret_2"]))
    backing.set(forumTagSelectionKey("ch_forum_secret"), "private-tag")
    backing.set("alook:daemon-update-check:user-a", "0.1.99")
    backing.set(daemonUpdateCollapseStorageKey("user-a", "0.1.99"), "1")
    backing.set("alook-server-theme-mode-overrides", JSON.stringify({ srv_secret: "light" }))
    backing.set("alook-server-theme-opt-outs", JSON.stringify({ srv_secret: true }))
    backing.set("alook:native-system-notification:conversation-dismissals", JSON.stringify([{ viewerUserId: "user-a" }]))
    backing.set("alook:first-touch-v1", JSON.stringify({ firstLandingPage: "/pricing" }))
    backing.set("alook:wae-dau:user-a:web", "2026-12-21")
    backing.set("alook:first-human-message-pending", JSON.stringify({ accountId: "user-a", armedAt: 1 }))

    bindAccountLocalStorageOwner("user-a")
    expect(getLastChannel("srv_1")).toBe("ch_secret")
    expect(backing.get("alook:work-threads:lastThreadId")).toBe("wt_secret")

    bindAccountLocalStorageOwner("user-b")
    expect(getLastChannel("srv_1")).toBeNull()
    expect(backing.has("alook:work-threads:lastThreadId")).toBe(false)
    expect(backing.has(draftStorageKey("dm_secret"))).toBe(false)
    expect(backing.has("alook:work-threads:order:user-a")).toBe(false)
    expect(backing.has(desktopTabsStorageKey("user-a"))).toBe(false)
    expect(backing.has(gentleReminderDismissStorageKey("user-a"))).toBe(false)
    expect(backing.has("community:inboxTriageMuted:user-a")).toBe(false)
    expect(backing.has(dmMentionGroupMutedKey("user-a"))).toBe(false)
    expect(backing.has(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)).toBe(false)
    expect(backing.has(forumTagSelectionKey("ch_forum_secret"))).toBe(false)
    expect(backing.has("alook:daemon-update-check:user-a")).toBe(false)
    expect(backing.has(daemonUpdateCollapseStorageKey("user-a", "0.1.99"))).toBe(false)
    expect(backing.has("alook-server-theme-mode-overrides")).toBe(false)
    expect(backing.has("alook-server-theme-opt-outs")).toBe(false)
    expect(backing.has("alook:native-system-notification:conversation-dismissals")).toBe(false)
    expect(backing.has("alook:first-touch-v1")).toBe(false)
    expect(backing.has("alook:wae-dau:user-a:web")).toBe(false)
    expect(backing.has("alook:first-human-message-pending")).toBe(false)
    expect(backing.get(LOCAL_STORAGE_OWNER_KEY)).toBe("user-b")
  })

  it("preserves pre-auth first-human-message activation (accountId: null) while clearing bound or malformed entries", () => {
    const preAuth = JSON.stringify({ accountId: null, entrySource: "landing", armedAt: 1 })
    backing.set("alook:first-human-message-pending", preAuth)
    clearAccountLocalStorage("user-a")
    expect(backing.get("alook:first-human-message-pending")).toBe(preAuth)

    backing.set("alook:first-human-message-pending", JSON.stringify({ accountId: "user-a", armedAt: 1 }))
    clearAccountLocalStorage("user-a")
    expect(backing.has("alook:first-human-message-pending")).toBe(false)

    backing.set("alook:first-human-message-pending", "{not-json")
    clearAccountLocalStorage("user-a")
    expect(backing.has("alook:first-human-message-pending")).toBe(false)
  })

  it("clears account-scoped sessionStorage keys without disturbing unrelated keys", () => {
    sessionBacking.set("c-forum-title:ch_1", "Secret Draft Title")
    sessionBacking.set("alook:community:scroll:ch_1", "420")
    sessionBacking.set("alook:native-system-notification:last", "msg_1")
    sessionBacking.set("unrelated-tab-key", "keep")

    clearAccountLocalStorage("user-a")

    expect(sessionBacking.has("c-forum-title:ch_1")).toBe(false)
    expect(sessionBacking.has("alook:community:scroll:ch_1")).toBe(false)
    expect(sessionBacking.has("alook:native-system-notification:last")).toBe(false)
    expect(sessionBacking.get("unrelated-tab-key")).toBe("keep")
  })

  it("synchronously expires the __Host-alook_ft cookie on clearAccountLocalStorage", () => {
    const cookieWrites: string[] = []
    vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { protocol: "https:" } }))
    vi.stubGlobal("document", {
      get cookie() { return cookieWrites.at(-1) ?? "__Host-alook_ft=existing" },
      set cookie(value: string) { cookieWrites.push(value) },
    })

    clearAccountLocalStorage("user-a")

    expect(cookieWrites).toContain("__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure")
  })
})
