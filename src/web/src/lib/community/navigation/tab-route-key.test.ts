import { afterEach, describe, expect, it } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import {
  createTabKindRegistry,
  normalizeTabRouteKey,
  resolveTabKind,
} from "./tab-route-key"

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("tab-route-key", () => {
  it("normalizes all live /c routes and strips transient params while preserving per-route allowlisted view params", () => {
    expect(normalizeTabRouteKey("/c")).toBeNull()
    expect(normalizeTabRouteKey("/c/invite/abc123")).toBeNull()
    expect(normalizeTabRouteKey("/c/messages/m_1")).toBeNull()
    expect(normalizeTabRouteKey("/pricing")).toBeNull()

    const channel = normalizeTabRouteKey("/c/channels/srv_1/ch_1", "?seq=42&settings=1&tag=bugs&view=full#message-42")
    expect(channel).toEqual({
      routeKey: "/c/channels/srv_1/ch_1",
      href: "/c/channels/srv_1/ch_1?tag=bugs&view=full",
      kind: "channel",
      ephemeral: false,
      supportsAnchorSeq: true,
      defaultTitle: "Channel",
      entity: { type: "server-channel", serverId: "srv_1", channelId: "ch_1" },
    })

    const channel2 = normalizeTabRouteKey("/c/channels/srv_1/ch_1?seq=99&invite=1")
    expect(channel2?.routeKey).toBe(channel?.routeKey)
    expect(channel2?.href).toBe("/c/channels/srv_1/ch_1")

    const forum = normalizeTabRouteKey("/c/channels/srv_1/forum_1", "?tag=release", { channelType: "forum" })
    expect(forum?.kind).toBe("forum")
    expect(forum?.supportsAnchorSeq).toBe(false)
    expect(forum?.href).toBe("/c/channels/srv_1/forum_1?tag=release")

    const post = normalizeTabRouteKey("/c/channels/srv_1/post_1", "?seq=12", {
      channelType: "thread",
      parentChannelType: "forum",
    })
    expect(post?.kind).toBe("post")
    expect(post?.supportsAnchorSeq).toBe(true)

    const sideThread = normalizeTabRouteKey("/c/channels/srv_1/th_1", "?view=full&opener=abc", {
      channelType: "thread",
      parentChannelType: "text",
    })
    expect(sideThread?.kind).toBe("thread")
    expect(sideThread?.href).toBe("/c/channels/srv_1/th_1?view=full")

    const serverRoot = normalizeTabRouteKey("/c/channels/srv_1/settings?notifications=1")
    expect(serverRoot?.routeKey).toBe("/c/channels/srv_1")
    expect(serverRoot?.supportsAnchorSeq).toBe(false)

    const dm = normalizeTabRouteKey("/c/me/dm_1", "?seq=7&view=full&billing=ok")
    expect(dm?.routeKey).toBe("/c/me/dm_1")
    expect(dm?.href).toBe("/c/me/dm_1?view=full")
    expect(dm?.kind).toBe("dm")
    expect(dm?.supportsAnchorSeq).toBe(true)

    const dmThread = normalizeTabRouteKey("/c/me/dm_th_1", "", { channelType: "thread" })
    expect(dmThread?.kind).toBe("thread")
    expect(dmThread?.supportsAnchorSeq).toBe(true)

    expect(normalizeTabRouteKey("/c/me/threads")).toBeNull()
    expect(normalizeTabRouteKey("/c/me/threads/wt_1?seq=5")).toBeNull()
    expect(normalizeTabRouteKey("/c/me/threads/new")).toBeNull()
    expect(normalizeTabRouteKey("/c/work")).toBeNull()
    expect(normalizeTabRouteKey("/c/work/wt_2")).toBeNull()

    expect(normalizeTabRouteKey("/c/me")?.routeKey).toBe("/c/me")
    expect(normalizeTabRouteKey("/c/me/friends?tab=new&settings=1")?.href).toBe("/c/me/friends?tab=new")
    expect(normalizeTabRouteKey("/c/me/machines?reconnect=m1")?.href).toBe("/c/me/machines")
    expect(normalizeTabRouteKey("/c/me/bots?machineId=m1&audit=b1")?.href).toBe("/c/me/bots?machineId=m1")
    expect(normalizeTabRouteKey("/c/me/privacy?bot=b1&filter=f1&settings=1")?.href).toBe("/c/me/privacy?bot=b1&filter=f1")
    expect(normalizeTabRouteKey("/c/me/schedule")?.routeKey).toBe("/c/me/schedule")
  })

  it("canonicalizes percent-encoded and raw path segments to the same routeKey", () => {
    const raw = normalizeTabRouteKey("/c/channels/srv 1/ch 2")
    const encoded = normalizeTabRouteKey("/c/channels/srv%201/ch%202")
    expect(raw?.routeKey).toBe("/c/channels/srv%201/ch%202")
    expect(encoded?.routeKey).toBe("/c/channels/srv%201/ch%202")
  })

  it("supports registering Phase 2 custom tab kinds without touching core store", () => {
    const registry = createTabKindRegistry()
    const unregister = registry.register({
      kind: "doc",
      priority: 10,
      defaultTitle: "Doc",
      supportsAnchorSeq: false,
      match(pathname) {
        if (!pathname.startsWith("/c/docs/")) return null
        const id = decodeURIComponent(pathname.slice("/c/docs/".length))
        if (!id) return null
        const routeKey = `/c/docs/${encodeURIComponent(id)}`
        return {
          routeKey,
          href: routeKey,
          kind: "doc",
          ephemeral: false,
          supportsAnchorSeq: false,
          defaultTitle: "Doc",
          entity: { type: "custom", id },
        }
      },
    })

    const matched = normalizeTabRouteKey("/c/docs/spec-1", "", undefined, registry)
    expect(matched?.kind).toBe("doc")
    expect(matched?.routeKey).toBe("/c/docs/spec-1")
    expect(resolveTabKind("/c/docs/spec-1", undefined, registry)).toBe("doc")

    unregister()
    expect(normalizeTabRouteKey("/c/docs/spec-1", "", undefined, registry)).toBeNull()
  })

  it("evaluates built-in descriptor defaultTitle dynamically across locales", () => {
    const registry = createTabKindRegistry()
    const kinds = ["channel", "forum", "post", "thread", "dm", "home"] as const
    expect(kinds.map((kind) => registry.getDescriptor(kind)?.defaultTitle)).toEqual([
      "Channel",
      "Forum",
      "Post",
      "Thread",
      "Direct Message",
      "Home",
    ])

    setLocale("zh-CN", { reload: false })
    expect(kinds.map((kind) => registry.getDescriptor(kind)?.defaultTitle)).toEqual([
      m.community_onboarding_privacy_channel_label(),
      m.community_settings_channel_type_forum(),
      m.community_shell_inbox_post_fallback(),
      m.home_demo_thread_title(),
      m.community_shell_tabs_direct_message(),
      m.seo_home_breadcrumb(),
    ])
  })
})
