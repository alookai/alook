import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { describe, expect, it, vi, beforeEach } from "vitest"
import { renderHook } from "@/test/react-dom-harness"
import type { ForumSidebarThread } from "@/hooks/community/use-forum-sidebar-threads"
import type { ServerDetail } from "@/lib/community/models/navigation"
import type { DM } from "@/lib/community/models/people"
import {
  buildForwardChannelGroups,
  useForwardPicker,
  type ForwardTarget,
} from "./use-forward-picker"

const mockUseServer = vi.hoisted(() => vi.fn())
const mockUseForumSidebarThreads = vi.hoisted(() => vi.fn())
const mockUseChannelRefDirectory = vi.hoisted(() => vi.fn())
const mockUseDmProjection = vi.hoisted(() => vi.fn())
const mockUseServerRailStructure = vi.hoisted(() => vi.fn())
const mockUseCanonicalServersById = vi.hoisted(() => vi.fn())
const mockUseOptionalCommunityDbRegistry = vi.hoisted(() => vi.fn())
const mockGetRecentCommunityRoutes = vi.hoisted(() => vi.fn())

vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "u-viewer", name: "Viewer" }),
  useOptionalCurrentUserId: () => "u-viewer",
}))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriends: () => ({ blocked: [] }),
}))
vi.mock("@/hooks/community/use-servers", () => ({
  useServer: (...args: unknown[]) => mockUseServer(...args),
}))
vi.mock("@/hooks/community/use-forum-sidebar-threads", () => ({
  useForumSidebarThreads: (...args: unknown[]) => mockUseForumSidebarThreads(...args),
}))
vi.mock("@/hooks/community/use-channel-ref-directory", () => ({
  useChannelRefDirectory: (...args: unknown[]) => mockUseChannelRefDirectory(...args),
}))
vi.mock("@/lib/community-db/projections", () => ({
  useCanonicalServersById: () => mockUseCanonicalServersById(),
  useDmProjection: () => mockUseDmProjection(),
  useOptionalCommunityDbRegistry: () => mockUseOptionalCommunityDbRegistry(),
  useServerRailStructure: () => mockUseServerRailStructure(),
}))
vi.mock("@/lib/community/navigation/last-community-route", () => ({
  getRecentCommunityRoutes: (...args: unknown[]) => mockGetRecentCommunityRoutes(...args),
  recentCommunityRoutesKey: (id: string) => `recent:${id}`,
}))
vi.mock("@/lib/community/navigation/navigation-memory", () => ({
  readNavigationMemory: () => null,
  subscribeNavigationMemory: () => () => undefined,
}))

function makeTarget(overrides: Partial<ForwardTarget> & Pick<ForwardTarget, "id" | "kind" | "label">): ForwardTarget {
  return {
    href: `/c/channels/srv-1/${overrides.id}`,
    canWrite: true,
    activityAt: "2026-12-12T04:00:00.000Z",
    ...overrides,
  }
}

describe("buildForwardChannelGroups", () => {
  it("places uncategorized channels first, nests threads under text and forum parents, and drops orphan threads", () => {
    const groups = buildForwardChannelGroups([
      makeTarget({
        id: "ch-private",
        kind: "channel",
        label: "ops",
        categoryId: "cat-priv",
        categoryName: "Private",
        categoryPosition: 1,
        position: 0,
        isPrivate: true,
      }),
      makeTarget({
        id: "ch-root",
        kind: "channel",
        label: "welcome",
        position: 0,
      }),
      makeTarget({
        id: "ch-general",
        kind: "channel",
        label: "general",
        categoryId: "cat-pub",
        categoryName: "Public",
        categoryPosition: 0,
        position: 0,
      }),
      makeTarget({
        id: "th-active",
        kind: "thread",
        label: "Active thread",
        parentChannelId: "ch-general",
        parentChannelName: "general",
        parentChannelType: "text",
        activityAt: "2026-12-12T05:00:00.000Z",
      }),
      makeTarget({
        id: "th-pinned",
        kind: "thread",
        label: "Pinned thread",
        parentChannelId: "ch-general",
        parentChannelName: "general",
        parentChannelType: "text",
        pinnedAt: "2026-12-12T03:00:00.000Z",
        activityAt: "2026-12-12T02:00:00.000Z",
      }),
      makeTarget({
        id: "th-forum",
        kind: "thread",
        label: "Forum issue #12",
        categoryId: "cat-pub",
        categoryName: "Public",
        categoryPosition: 0,
        position: 1,
        parentChannelId: "ch-issues",
        parentChannelName: "issues",
        parentChannelType: "forum",
      }),
      makeTarget({
        id: "th-orphan",
        kind: "thread",
        label: "Orphan thread without parent",
      }),
    ])

    expect(groups.map((g) => g.name)).toEqual([null, "Public", "Private"])
    expect(groups[0]!.channels.map((n) => n.id)).toEqual(["ch-root"])
    expect(groups[1]!.channels.map((n) => ({ id: n.id, kind: n.kind, hasTarget: n.target !== null }))).toEqual([
      { id: "ch-general", kind: "channel", hasTarget: true },
      { id: "ch-issues", kind: "forum", hasTarget: false },
    ])
    expect(groups[1]!.channels[0]!.threads.map((t) => t.id)).toEqual(["th-pinned", "th-active"])
    expect(groups[1]!.channels[1]!.threads.map((t) => t.id)).toEqual(["th-forum"])

    const allRenderedIds = groups.flatMap((g) =>
      g.channels.flatMap((n) => [n.id, ...n.threads.map((t) => t.id)]),
    )
    expect(allRenderedIds).not.toContain("th-orphan")
  })
})

describe("useForwardPicker", () => {
  const serverDetail: ServerDetail = {
    id: "srv-1",
    name: "Alook",
    discriminator: "5620",
    description: "",
    icon: null,
    ownerId: "u-owner",
    categories: [
      {
        id: "cat-pub",
        name: "Public",
        private: false,
        channels: [
          { id: "ch-general", name: "general", type: "text", unread: false, active: false },
          { id: "ch-ann", name: "announcements", type: "text", unread: false, active: false, postingPolicy: "admins_only" },
          { id: "ch-issues", name: "gus-issues", type: "forum", unread: false, active: false },
          { id: "ch-empty-forum", name: "empty-forum", type: "forum", unread: false, active: false },
        ],
      },
    ],
  }

  const sidebarThreads: ForumSidebarThread[] = [
    {
      id: "th-side-pin",
      parentChannelId: "ch-general",
      parentMessageId: "msg-side-pin",
      title: "Pinned release checklist",
      activityAt: "2026-12-12T04:00:00.000Z",
      expiresAt: "2026-12-15T04:00:00.000Z",
      pinnedAt: "2026-12-12T04:00:00.000Z",
      unread: false,
    },
    {
      id: "th-forum-active",
      parentChannelId: "ch-issues",
      parentMessageId: "msg-forum-active",
      title: "Forward picker parity",
      activityAt: "2026-12-12T05:00:00.000Z",
      expiresAt: "2026-12-15T05:00:00.000Z",
      pinnedAt: null,
      unread: false,
    },
  ]

  const dms: DM[] = [
    {
      id: "dm-claire",
      userId: "u-claire",
      kind: "dm",
      name: "Claire",
      discriminator: "1042",
      avatar: "C",
      avatarVersion: 0,
      status: "online",
      preview: "Hello",
      activityAt: "2026-12-12T05:10:00.000Z",
      pinnedAt: "2026-12-12T01:00:00.000Z",
    },
    {
      id: "dm-nodisc",
      userId: "u-nodisc",
      kind: "dm",
      name: "Bob",
      discriminator: "",
      avatar: "B",
      avatarVersion: 0,
      status: "online",
      preview: "Yo",
      activityAt: "2026-12-12T04:10:00.000Z",
      pinnedAt: null,
    },
    {
      id: "grp-team",
      userId: "",
      kind: "group_dm",
      name: "Launch Crew",
      discriminator: "",
      avatar: "L",
      avatarVersion: 0,
      status: "online",
      preview: "Ship it",
      activityAt: "2026-12-12T04:20:00.000Z",
      pinnedAt: null,
      memberCount: 4,
    },
  ]

  beforeEach(() => {
    vi.clearAllMocks()

    const channelsMap = new Map([
      ["ch-general", { id: "ch-general", serverId: "srv-1", categoryId: "cat-pub", name: "general", type: "text", position: 0, archived: false, tags: [], creatorId: "u-owner", postingPolicy: "everyone", createdAt: "2026-12-01T00:00:00.000Z", lastMessageAt: "2026-12-12T05:00:00.000Z" }],
      ["ch-ann", { id: "ch-ann", serverId: "srv-1", categoryId: "cat-pub", name: "announcements", type: "text", position: 1, archived: false, tags: [], creatorId: "u-owner", postingPolicy: "admins_only", createdAt: "2026-12-01T00:00:00.000Z", lastMessageAt: "2026-12-12T03:00:00.000Z" }],
      ["ch-issues", { id: "ch-issues", serverId: "srv-1", categoryId: "cat-pub", name: "gus-issues", type: "forum", position: 2, archived: false, tags: [], creatorId: "u-owner", postingPolicy: "everyone", createdAt: "2026-12-01T00:00:00.000Z", lastMessageAt: "2026-12-12T05:00:00.000Z" }],
      ["th-side-pin", { id: "th-side-pin", serverId: "srv-1", categoryId: null, parentChannelId: "ch-general", parentMessageId: "msg-side-pin", name: "Pinned release checklist", type: "thread", position: 0, archived: false, tags: [], pinnedAt: "2026-12-12T04:00:00.000Z", creatorId: "u-viewer", createdAt: "2026-12-12T04:00:00.000Z", lastMessageAt: "2026-12-12T04:00:00.000Z" }],
      ["th-forum-active", { id: "th-forum-active", serverId: "srv-1", categoryId: null, parentChannelId: "ch-issues", parentMessageId: "msg-forum-active", name: "", type: "thread", position: 0, archived: false, tags: [], pinnedAt: null, creatorId: "u-owner", createdAt: "2026-12-12T05:00:00.000Z", lastMessageAt: "2026-12-12T05:00:00.000Z" }],
      ["th-stale-cached", { id: "th-stale-cached", serverId: "srv-1", categoryId: null, parentChannelId: "ch-issues", parentMessageId: "msg-stale-cached", name: "", type: "thread", position: 0, archived: false, tags: [], pinnedAt: null, creatorId: "u-owner", createdAt: "2026-11-01T00:00:00.000Z", lastMessageAt: "2026-12-12T05:55:00.000Z" }],
      ["th-archived-tag", { id: "th-archived-tag", serverId: "srv-1", categoryId: null, parentChannelId: "ch-issues", parentMessageId: "msg-archived-tag", name: "", type: "thread", position: 0, archived: false, tags: ["archived"], pinnedAt: null, creatorId: "u-owner", createdAt: "2026-12-10T00:00:00.000Z", lastMessageAt: "2026-12-12T05:59:00.000Z" }],
    ])

    const messagesMap = new Map([
      ["msg-forum-active", { id: "msg-forum-active", content: "Forward picker parity" }],
      ["msg-stale-cached", { id: "msg-stale-cached", content: "Old unparticipated forum post" }],
      ["msg-archived-tag", { id: "msg-archived-tag", content: "Archived forum issue" }],
    ])

    const categoriesMap = new Map([
      ["cat-pub", { id: "cat-pub", name: "Public", position: 0, private: false }],
    ])

    mockUseOptionalCommunityDbRegistry.mockReturnValue({
      collections: {
        channels: channelsMap,
        categories: categoriesMap,
        messages: messagesMap,
        serverMemberships: new Map([
          ["mem-1", { serverId: "srv-1", userId: "u-viewer", role: "member" }],
        ]),
      },
    })
    mockUseServerRailStructure.mockReturnValue({
      servers: [{ id: "srv-1", name: "Alook", initial: "A", icon: null, role: "member", isOwner: false }],
    })
    mockUseCanonicalServersById.mockReturnValue(
      new Map([["srv-1", { id: "srv-1", name: "Alook", icon: null, isOwner: false }]]),
    )
    mockUseDmProjection.mockReturnValue(dms)
    mockUseChannelRefDirectory.mockReturnValue({ directory: [], isLoading: false })
    mockUseServer.mockImplementation((serverId: string | null) => ({
      server: serverId === "srv-1" ? serverDetail : null,
      isPending: false,
      isFetching: false,
      isError: false,
    }))
    mockUseForumSidebarThreads.mockImplementation((serverId: string, _retainId: string | null, enabled: boolean) => ({
      threads: enabled && serverId === "srv-1" ? sidebarThreads : [],
    }))
    mockGetRecentCommunityRoutes.mockReturnValue([])
  })

  it("shows only top-level channels and nested sidebar threads in server browse, omitting stale/archived threads and empty forums", () => {
    const { result } = renderHook(() =>
      useForwardPicker({ open: true, query: "", activeScope: "srv-1" }),
    )

    expect(result.current.activeChannelGroups).toHaveLength(1)
    const pubGroup = result.current.activeChannelGroups[0]!
    expect(pubGroup.name).toBe("Public")
    expect(pubGroup.channels.map((node) => ({ id: node.id, kind: node.kind }))).toEqual([
      { id: "ch-general", kind: "channel" },
      { id: "ch-ann", kind: "channel" },
      { id: "ch-issues", kind: "forum" },
    ])

    // Empty forum is omitted
    expect(pubGroup.channels.some((node) => node.id === "ch-empty-forum")).toBe(false)

    // Nested sidebar threads appear strictly under their parents
    expect(pubGroup.channels[0]!.threads.map((t) => t.id)).toEqual(["th-side-pin"])
    expect(pubGroup.channels[2]!.target).toBeNull()
    expect(pubGroup.channels[2]!.threads.map((t) => ({ id: t.id, label: t.label, subtitle: t.subtitle }))).toEqual([
      { id: "th-forum-active", label: "Forward picker parity", subtitle: "Alook · /gus-issues" },
    ])

    // Read-only channel permission is enforced for non-admin member
    expect(pubGroup.channels[1]!.target?.canWrite).toBe(false)
    expect(pubGroup.channels[1]!.target?.readOnlyReason).toBe("Read-only")

    // Stale unparticipated and archived-tagged cached threads never leak into browse
    const activeIds = result.current.activeChannels.map((t) => t.id)
    expect(activeIds).not.toContain("th-stale-cached")
    expect(activeIds).not.toContain("th-archived-tag")
  })

  it("excludes archived-tagged forum posts from search and resolves opener titles for unarchived threads", () => {
    const archivedSearch = renderHook(() =>
      useForwardPicker({ open: true, query: "Archived forum issue", activeScope: "dms" }),
    )
    expect(archivedSearch.result.current.searchResults).toEqual([])

    const unarchivedSearch = renderHook(() =>
      useForwardPicker({ open: true, query: "unparticipated", activeScope: "dms" }),
    )
    expect(unarchivedSearch.result.current.searchResults).toHaveLength(1)
    expect(unarchivedSearch.result.current.searchResults[0]).toMatchObject({
      id: "th-stale-cached",
      kind: "thread",
      label: "Old unparticipated forum post",
      subtitle: "Alook · /gus-issues",
    })
  })

  it("keeps unvisited non-pinned threads out of Recent fallback while allowing pinned threads", () => {
    const { result } = renderHook(() =>
      useForwardPicker({ open: true, query: "", activeScope: "dms" }),
    )

    const quickIds = result.current.quickPickTargets.map((t) => t.id)
    expect(quickIds).toContain("dm-claire")
    expect(quickIds).toContain("ch-general")
    expect(quickIds).toContain("th-side-pin")
    expect(quickIds).not.toContain("th-stale-cached")
    expect(quickIds).not.toContain("th-archived-tag")
    expect(quickIds).not.toContain("th-forum-active")
  })

  it("localizes Direct Message and group member count subtitles across locales", () => {
    try {
      setLocale("zh-CN", { reload: false })
      const { result } = renderHook(() =>
        useForwardPicker({ open: true, query: "", activeScope: "dms" }),
      )
      const dmNoDisc = result.current.dmTargets.find((t) => t.id === "dm-nodisc")
      const groupTarget = result.current.dmTargets.find((t) => t.id === "grp-team")
      expect(dmNoDisc?.subtitle).toBe(m.community_shell_tabs_direct_message())
      expect(groupTarget?.subtitle).toBe(m.community_social_invite_member_count_many({ count: "4" }))
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
