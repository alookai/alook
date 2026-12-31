import { describe, expect, it } from "vitest"
import {
  advanceCommunityCommittedFrame,
  channelHref,
  dmHref,
  isPublishedNonStructuralCommit,
  isStructuralFrameCommit,
  normalizeCommunityHref,
  privacyHref,
  communityServerId,
  removeCommunityParam,
  resolveCommunityModulePlan,
  resolveCommunityCheckpointPlan,
  resolveCommunityRoute,
  serverModalMarkerCleanupHref,
  serverRootHref,
} from "./community-route"

const removedNestedChannelPath = (...segments: string[]) => (
  ["", "c", "channels", ...segments].join("/")
)

describe("community route", () => {
  it("formats the same direct-message href for preview and activation", () => {
    expect(dmHref("dm_1")).toBe("/c/me/dm_1")
    expect(dmHref("dm/id")).toBe("/c/me/dm%2Fid")
  })

  it.each([
    ["/c", "community-root-redirect", "neutral", "none", "route-resolution"],
    ["/c/me", "me-root", "list", "me", "me-root"],
    ["/c/me/friends", "me-friends", "detail", "me", "friends"],
    ["/c/me/machines", "me-machines", "detail", "me", "machines"],
    ["/c/me/bots", "me-bots", "detail", "me", "bots"],
    ["/c/me/privacy", "me-privacy", "detail", "me", "privacy"],
    ["/c/me/schedule", "me-schedule", "detail", "me", "schedule"],
    ["/c/me/threads", "legacy-work-redirect", "neutral", "me", "legacy-work-redirect"],
    ["/c/me/threads/wt_1", "legacy-work-redirect", "neutral", "me", "legacy-work-redirect"],
    ["/c/work", "legacy-work-redirect", "neutral", "me", "legacy-work-redirect"],
    ["/c/work/wt_2", "legacy-work-redirect", "neutral", "me", "legacy-work-redirect"],
    ["/c/me/dm_1", "dm-detail", "detail", "me", "dm"],
    ["/c/channels/s1", "server-root", "list", "server", "server-landing"],
    ["/c/channels/s1/c1", "server-detail", "detail", "server", "server-conversation"],
    ["/c/channels/s1/settings", "server-settings-redirect", "list", "server", "server-landing"],
    ["/c/invite/token", "public-invite", "neutral", "none", "none"],
  ])("plans route-owned modules for %s", (href, route, surface, sidebar, main) => {
    const plan = resolveCommunityModulePlan(href)
    expect(plan).toMatchObject({
      route,
      surface,
      sidebar: { kind: sidebar },
      main: { kind: main },
    })
  })

  it.each([
    "/",
    "/c/channels",
    removedNestedChannelPath("s1", "c1", "extra"),
    "/c/me/dm_1/extra",
    "/c//me",
    "/c/me/%E0%A4%A",
    "/c/me/dm%2Fescape",
    "/outside/c/me",
  ])("keeps malformed or unknown route %s neutral", (href) => {
    expect(resolveCommunityModulePlan(href)).toEqual({
      route: "unknown",
      surface: "neutral",
      rail: "none",
      sidebar: { kind: "none" },
      main: { kind: "route-resolution" },
    })
  })

  it("keeps the account-scoped community root neutral until its destination resolves", () => {
    expect(resolveCommunityModulePlan("/c")).toEqual({
      route: "community-root-redirect",
      surface: "neutral",
      rail: "none",
      sidebar: { kind: "none" },
      main: { kind: "route-resolution" },
    })
  })

  it("ignores query and hash when selecting modules", () => {
    expect(resolveCommunityModulePlan("/c/channels/s1/c1?settings=1#message"))
      .toEqual(resolveCommunityModulePlan("/c/channels/s1/c1"))
  })

  it("publishes explicit canonical destinations only for redirect routes", () => {
    expect(resolveCommunityModulePlan("/c").canonicalHref).toBeUndefined()
    expect(resolveCommunityModulePlan("/c/channels/s1/settings").canonicalHref)
      .toBe("/c/channels/s1")
    expect(resolveCommunityModulePlan("/c/me/threads").canonicalHref).toBe("/c/me/bots")
    expect(resolveCommunityModulePlan("/c/me/threads/wt_1").canonicalHref).toBe("/c/me/bots")
    expect(resolveCommunityModulePlan("/c/work").canonicalHref).toBe("/c/me/bots")
    expect(resolveCommunityModulePlan("/c/work/wt_1").canonicalHref).toBe("/c/me/bots")
    expect(resolveCommunityModulePlan("/c/me/machines").canonicalHref).toBeUndefined()
  })

  it.each([
    ["/c/me", "list", null],
    ["/c/me/friends", "detail", "/c/me"],
    ["/c/me/machines", "detail", "/c/me"],
    ["/c/me/schedule", "detail", "/c/me"],
    ["/c/me/threads", "detail", null],
    ["/c/me/threads/wt_1", "detail", null],
    ["/c/work", "detail", null],
    ["/c/work/wt_1", "detail", null],
    ["/c/me/dm_1", "detail", "/c/me"],
    ["/c/channels/server_1", "list", null],
    ["/c/channels/server_1/channel_1", "detail", "/c/channels/server_1"],
    ["/outside", "detail", null],
  ])("classifies %s", (pathname, surface, parentPath) => {
    expect(resolveCommunityRoute(pathname)).toEqual({ surface, parentPath })
  })

  it("builds top-level and child hrefs through the same flat channel builder", () => {
    expect(serverRootHref("server_1")).toBe("/c/channels/server_1")
    expect(channelHref("server_1", "channel_1")).toBe("/c/channels/server_1/channel_1")
    expect(channelHref("server_1", "child_1")).toBe("/c/channels/server_1/child_1")
  })

  it.each([
    ["/c/channels/server_1", "server_1"],
    ["/c/channels/server_1/channel_1?keep=1#message", "server_1"],
    [removedNestedChannelPath("server_1", "channel_1", "extra"), null],
    ["/c/channels/server%2Fescape/channel_1", null],
    ["/c/me", null],
    ["/not-community/channels/server_1", null],
  ])("extracts the community server identity from %s", (href, serverId) => {
    expect(communityServerId(href)).toBe(serverId)
  })

  it("accepts a pathname but rejects an absolute URL at the parser boundary", () => {
    expect(communityServerId("/c/channels/server_1/channel_1")).toBe("server_1")
    expect(communityServerId("https://alook.local/c/channels/server_1/channel_1"))
      .toBeNull()
  })

  it("normalizes query order and keeps structural scope independent from hash", () => {
    expect(normalizeCommunityHref("/c/channels/server_1/channel_1?z=2&a=1#message"))
      .toEqual({
        href: "/c/channels/server_1/channel_1?a=1&z=2",
        pathname: "/c/channels/server_1/channel_1",
        search: "a=1&z=2",
        scope: { kind: "server", serverId: "server_1" },
        surface: "detail",
        leafKey: "/c/channels/server_1/channel_1",
      })
  })

  it("keeps an unknown pending href on the committed frame", () => {
    const committedFrame = {
      ...normalizeCommunityHref("/c/channels/s1/c1"),
      revision: 4,
    }
    expect(resolveCommunityCheckpointPlan({
      committedFrame,
      targetHref: "/malformed",
      pending: true,
      targetReady: false,
    })).toEqual({
      mode: "committed",
      surface: "detail",
      targetHref: "/malformed",
      rail: { kind: "keep" },
      sidebar: { kind: "keep" },
      main: { kind: "server-route", href: "/c/channels/s1/c1" },
    })
  })

  it.each([
    ["/c/channels/s1/c1", "/c/channels/s1/c2", false, "same-scope-leaf"],
    ["/c/me/friends", "/c/me/machines", false, "same-scope-leaf"],
    ["/c/channels/s1/c1", "/c/channels/s2/c2", false, "cold-scope"],
    ["/c/channels/s1/c1", "/c/channels/s2/c2", true, "warm-scope"],
    ["/c/channels/s1/c1", "/c/me/friends", false, "cold-scope"],
    ["/c/me/friends", "/c/channels/s2", false, "cold-scope"],
  ])("resolves %s -> %s with targetReady=%s as %s", (
    source,
    target,
    targetReady,
    mode,
  ) => {
    const committedFrame = { ...normalizeCommunityHref(source), revision: 4 }
    expect(resolveCommunityCheckpointPlan({
      committedFrame,
      targetHref: target,
      pending: true,
      targetReady,
    }).mode).toBe(mode)
  })

  it("uses the real cross-server consumer and target-scoped canonical sidebar", () => {
    expect(resolveCommunityCheckpointPlan({
      committedFrame: { ...normalizeCommunityHref("/c/channels/s1/c1"), revision: 2 },
      targetHref: "/c/channels/s2/c2?msg=m2", pending: true, targetReady: true,
    })).toMatchObject({ mode: "warm-scope", rail: {kind: "target", view: "server", activeServerId: "s2"},
      sidebar: {kind: "keep"}, main: {kind: "server-route", href: "/c/channels/s2/c2?msg=m2"} })
  })

  it.each(["friends", "bots", "machines"] as const)("selects the %s consumer with target parameters before and after commit", module => {
    const href = `/c/me/${module}?target=one`
    const pending = resolveCommunityCheckpointPlan({committedFrame: {...normalizeCommunityHref("/c/channels/s1/c1"), revision: 1}, targetHref: href, pending: true, targetReady: true})
    const committed = resolveCommunityCheckpointPlan({committedFrame: {...normalizeCommunityHref(href.split("?")[0]!), revision: 2}, targetHref: href, pending: false, targetReady: true})
    expect(pending.main).toEqual({kind: "module-route", module, href})
    expect(committed.main).toEqual(pending.main)
  })

  it("keeps the committed surface and child alive during same-scope navigation", () => {
    const committedFrame = {
      ...normalizeCommunityHref("/c/channels/s1"),
      revision: 4,
    }
    expect(resolveCommunityCheckpointPlan({
      committedFrame,
      targetHref: "/c/channels/s1/c1",
      pending: true,
      targetReady: true,
    })).toEqual({
      mode: "same-scope-leaf",
      surface: "detail",
      targetHref: "/c/channels/s1/c1",
      rail: { kind: "keep" },
      sidebar: { kind: "keep" },
      main: { kind: "server-route", href: "/c/channels/s1/c1" },
    })
  })

  it("delegates the whole same-server target to its route host instead of a shell skeleton", () => {
    const committedFrame = {
      ...normalizeCommunityHref("/c/channels/s1/c1"),
      revision: 4,
    }
    expect(resolveCommunityCheckpointPlan({
      committedFrame,
      targetHref: "/c/channels/s1/c2?msg=m2&threadView=full",
      pending: true,
      targetReady: true,
    }).main).toEqual({
      kind: "server-route",
      href: "/c/channels/s1/c2?msg=m2&threadView=full",
    })
  })

  it("selects the DM route host before publication inside the same me scope", () => {
    expect(resolveCommunityCheckpointPlan({
      committedFrame: { ...normalizeCommunityHref("/c/me/dm1"), revision: 2 },
      targetHref: "/c/me/dm2", pending: true, targetReady: true,
    }).main).toEqual({ kind: "dm-route", href: "/c/me/dm2", dmId: "dm2" })
  })

  it("keeps the Home ServerRail view across Home and legacy work redirects", () => {
    expect(resolveCommunityCheckpointPlan({
      committedFrame: { ...normalizeCommunityHref("/c/me/friends"), revision: 2 },
      targetHref: "/c/me/threads", pending: true, targetReady: true,
    }).rail).toEqual({ kind: "keep" })

    expect(resolveCommunityCheckpointPlan({
      committedFrame: { ...normalizeCommunityHref("/c/channels/s1/c1"), revision: 2 },
      targetHref: "/c/me/threads", pending: true, targetReady: false,
    }).rail).toEqual({ kind: "target", view: "dm" })

    expect(resolveCommunityCheckpointPlan({
      committedFrame: { ...normalizeCommunityHref("/c/channels/s1/c1"), revision: 2 },
      targetHref: "/c/work/wt_1", pending: true, targetReady: false,
    }).rail).toEqual({ kind: "target", view: "dm" })
  })

  it("keeps a public invite outside the authenticated target consumers", () => {
    expect(resolveCommunityCheckpointPlan({
      committedFrame: { ...normalizeCommunityHref("/c/me/friends"), revision: 2 },
      targetHref: "/c/invite/token?from=server", pending: true, targetReady: false,
    })).toEqual({
      mode: "cold-scope", surface: "detail", targetHref: "/c/invite/token?from=server",
      rail: { kind: "keep" }, sidebar: { kind: "keep" },
      main: { kind: "target-skeleton", href: "/c/invite/token?from=server" },
    })
  })

  it("keeps committed A as the source after the router publishes B", () => {
    const committedFrame = {
      ...normalizeCommunityHref("/c/channels/s1/c1"),
      revision: 7,
    }
    expect(resolveCommunityCheckpointPlan({
      committedFrame,
      targetHref: "/c/channels/s2/c2",
      pending: true,
      targetReady: false,
    })).toEqual({
      mode: "cold-scope",
      surface: "detail",
      targetHref: "/c/channels/s2/c2",
      rail: { kind: "target", view: "server", activeServerId: "s2" },
      sidebar: { kind: "keep" },
      main: { kind: "server-route", href: "/c/channels/s2/c2" },
    })
  })

  it("settles non-structural publication but requires newer exact frame evidence structurally", () => {
    const c1 = { ...normalizeCommunityHref("/c/channels/s1/c1"), revision: 10 }
    expect(isPublishedNonStructuralCommit(
      c1,
      "/c/channels/s1/c1?b=2&a=1",
      "/c/channels/s1/c1?a=1&b=2#message",
    )).toBe(true)
    expect(isStructuralFrameCommit({
      committedFrame: c1,
      targetHref: "/c/channels/s1",
      baselineRevision: 10,
    })).toBe(false)
    expect(isStructuralFrameCommit({
      committedFrame: { ...normalizeCommunityHref("/c/channels/s1"), revision: 11 },
      targetHref: "/c/channels/s1",
      baselineRevision: 10,
    })).toBe(true)
    expect(isStructuralFrameCommit({
      committedFrame: { ...normalizeCommunityHref("/c/channels/s1/c1"), revision: 11 },
      targetHref: "/c/channels/s1",
      baselineRevision: 10,
    })).toBe(false)
  })

  it("advances frame revision only from a different structural commit marker", () => {
    const c1 = { ...normalizeCommunityHref("/c/channels/s1/c1"), revision: 4 }
    expect(advanceCommunityCommittedFrame(c1, "/c/channels/s1/c1")).toBe(c1)

    const withSeq = advanceCommunityCommittedFrame(c1, "/c/channels/s1/c1?seq=42")
    expect(withSeq).toEqual({
      ...normalizeCommunityHref("/c/channels/s1/c1?seq=42"),
      revision: 4,
    })
    expect(isStructuralFrameCommit({
      committedFrame: withSeq,
      targetHref: "/c/channels/s1/c1?seq=42",
      baselineRevision: 4,
    })).toBe(false)

    const stripped = advanceCommunityCommittedFrame(withSeq, "/c/channels/s1/c1")
    expect(stripped).toEqual({
      ...normalizeCommunityHref("/c/channels/s1/c1"),
      revision: 4,
    })

    expect(advanceCommunityCommittedFrame(c1, "/c/channels/s1/c2")).toEqual({
      ...normalizeCommunityHref("/c/channels/s1/c2"),
      revision: 5,
    })
  })

  it("removes one query key while preserving the rest and the hash", () => {
    expect(removeCommunityParam("/c/me/dm_1?seq=4&keep=1#x", "seq")).toBe(
      "/c/me/dm_1?keep=1#x",
    )
  })

  it.each(["settings", "invite", "notifications"])(
    "consumes a mobile server-root %s marker without waiting for a channel redirect",
    (marker) => {
      expect(
        serverModalMarkerCleanupHref(
          `/c/channels/server_1?${marker}=1&keep=1`,
          {
            breakpoint: "mobile",
            hasChannel: false,
            hasServerChannels: true,
          },
        ),
      ).toBe("/c/channels/server_1?keep=1")
    },
  )

  it("defers desktop server-root marker cleanup until the channel redirect wins", () => {
    expect(
      serverModalMarkerCleanupHref("/c/channels/server_1?settings=1", {
        breakpoint: "desktop",
        hasChannel: false,
        hasServerChannels: true,
      }),
    ).toBeNull()
  })

  it("cleans desktop modal markers after reaching a channel route", () => {
    expect(
      serverModalMarkerCleanupHref(
        "/c/channels/server_1/channel_1?settings=1&section=appearance&invite=1&notifications=1",
        {
          breakpoint: "desktop",
          hasChannel: true,
          hasServerChannels: true,
        },
      ),
    ).toBe("/c/channels/server_1/channel_1")
  })
})


describe("ordinary message resolution route", () => {
  it("recognizes only one safe message ID", () => {
    expect(resolveCommunityModulePlan("/c/messages/message_1")).toMatchObject({route:"message-resolution",sidebar:{kind:"none"},main:{kind:"route-resolution"}})
    for (const href of ["/c/messages", "/c/messages/a/b", "/c/messages/%2F", "/c/messages/."]) expect(resolveCommunityModulePlan(href).route).toBe("unknown")
  })
  it("publishes a target checkpoint before a message leaf commits", () => {
    const committedFrame={...normalizeCommunityHref("/c/me/friends"),revision:1}
    expect(resolveCommunityCheckpointPlan({committedFrame,targetHref:"/c/messages/message_1",pending:true,targetReady:false})).toMatchObject({main:{kind:"module-route",module:"route-resolution",href:"/c/messages/message_1"}})
    expect(resolveCommunityCheckpointPlan({committedFrame,targetHref:"/c/unknown",pending:true,targetReady:false}).main).toEqual({kind:"module-route",module:"friends",href:"/c/me/friends"})
  })
})


describe("complete authenticated route consumer selection", () => {
  it.each([
    ["/c", "module-route", "route-resolution"],
    ["/c/me", "module-route", "me-root"],
    ["/c/me/friends?tab=new", "module-route", "friends"],
    ["/c/me/bots?audit=bot", "module-route", "bots"],
    ["/c/me/schedule?view=agenda", "module-route", "schedule"],
    ["/c/me/machines?reconnect=machine", "module-route", "machines"],
    ["/c/me/dm", "dm-route", undefined],
    ["/c/channels/target", "module-route", "server-landing"],
    ["/c/channels/target/channel?msg=message", "server-route", undefined],
    ["/c/channels/target/settings", "module-route", "server-landing"],
    ["/c/messages/message", "module-route", "route-resolution"],
  ])("selects the same actual %s consumer without a directory-ready prerequisite", (href, kind, module) => {
    const pending = resolveCommunityCheckpointPlan({ committedFrame: { ...normalizeCommunityHref("/c/channels/source/channel"), revision: 1 }, targetHref: href, pending: true, targetReady: false })
    const committed = resolveCommunityCheckpointPlan({ committedFrame: { ...normalizeCommunityHref(href), revision: 2 }, targetHref: href, pending: false, targetReady: false })
    expect(pending.main).toEqual({ kind, href, ...(module ? { module } : kind === "dm-route" ? { dmId: "dm" } : {}) })
    expect(committed.main).toEqual(pending.main)
    expect(pending.sidebar).toEqual({ kind: "keep" })
  })

  it("builds canonical Privacy deep links with optional encoded bot and filter ids", () => {
    expect(privacyHref()).toBe("/c/me/privacy")
    expect(privacyHref("  ")).toBe("/c/me/privacy")
    expect(privacyHref("bot_1")).toBe("/c/me/privacy?bot=bot_1")
    expect(privacyHref("bot/1?x")).toBe("/c/me/privacy?bot=bot%2F1%3Fx")
    expect(privacyHref("bot_1", "builtin.emails")).toBe("/c/me/privacy?bot=bot_1&filter=builtin.emails")
    expect(privacyHref("bot_1", "  ")).toBe("/c/me/privacy?bot=bot_1")
    expect(privacyHref("bot_1", "filter/a&b")).toBe("/c/me/privacy?bot=bot_1&filter=filter%2Fa%26b")
    expect(privacyHref(undefined, "f1")).toBe("/c/me/privacy?filter=f1")
    expect(privacyHref(undefined, undefined, { tab: "visibility" })).toBe("/c/me/privacy?tab=visibility")
    expect(privacyHref(undefined, undefined, { tab: "visibility", serverId: "srv/1" })).toBe(
      "/c/me/privacy?tab=visibility&server=srv%2F1",
    )
    expect(privacyHref(undefined, undefined, { tab: "visibility", serverId: "  " })).toBe(
      "/c/me/privacy?tab=visibility",
    )
    expect(privacyHref(undefined, undefined, { tab: "triggers" })).toBe("/c/me/privacy?tab=triggers")
    expect(privacyHref("bot_1", undefined, { tab: "triggers" })).toBe(
      "/c/me/privacy?tab=triggers&bot=bot_1",
    )
    expect(privacyHref(undefined, undefined, { tab: "filters" })).toBe("/c/me/privacy?tab=filters")
    expect(privacyHref("bot_1", undefined, { tab: "filters" })).toBe(
      "/c/me/privacy?tab=filters&bot=bot_1",
    )
    expect(privacyHref(undefined, undefined, { tab: "devices" })).toBe("/c/me/privacy?tab=devices")
  })
})
