import React, { useEffect } from "react"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as rtlRender } from "@/test/community-owner-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { canonicalChannelMembershipRow, channelMembershipKey } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { communityKeys } from "@/lib/query-keys"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { toast } from "sonner"
import { toastApiError } from "@/lib/api/client"
import { AddMembersDialog } from "./add-members-dialog"
import { preloadAddMembersDialog, useChannelMemberViewModel } from "./channel-member-view-model"

beforeAll(async () => {
  await preloadAddMembersDialog()
})
import { useAddableMembers, useChannelMembers } from "@/hooks/community/use-channel-members"

const mocks = vi.hoisted(() => ({
  serverMembers: [] as Array<Record<string, unknown>>,
  serverReadCurrent: true,
  viewerRole: "admin" as "owner" | "admin" | "member" | undefined,
  serverMemberArgs: [] as Array<string | null>,
  channelMembers: new Map<string, Array<Record<string, unknown>>>(),
  channelProfiles: new Map<string, Map<string, Record<string, unknown>>>(),
  channelQueryState: new Map<string, {
    resolved?: boolean
    isLoading?: boolean
    isError?: boolean
    isFetching?: boolean
    loading?: boolean
    failed?: boolean
    observed?: boolean
  }>(),
  channelRefetches: new Map<string, ReturnType<typeof vi.fn>>(),
  addableMembers: [] as Array<Record<string, unknown>>,
  addableResolved: true,
  addableLoading: false,
  addableError: false,
  addableFetching: false,
  addableRefetch: vi.fn(),
  onlineUserIds: new Set<string>(),
  userStatuses: new Map<string, { emoji: string | null; text: string }>(),
  profileAboutMe: new Map<string, string>(),
  serverSearch: vi.fn(),
  loadMore: vi.fn(),
  addChannelMember: vi.fn(),
  removeChannelMember: vi.fn(),
  addThreadParticipant: vi.fn(),
  removeThreadParticipant: vi.fn(),
  addThreadHookArgs: [] as unknown[][],
  removeThreadHookArgs: [] as unknown[][],
  setMemberRole: vi.fn(),
  kickMember: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: vi.fn() }))
vi.mock("@/lib/api/client", () => ({ toastApiError: vi.fn() }))
vi.mock("@/hooks/community/use-server-members", () => {
  const buildBase = (serverId: string | null) => ({
    members: mocks.serverMembers,
    loading: false,
    failed: false,
    observed: !!serverId && mocks.serverReadCurrent,
    isCurrentRead: () => !!serverId && mocks.serverReadCurrent,
    displayReady: !!serverId,
    refreshing: false,
    refreshFailed: false,
    refresh: vi.fn(),
    loadingMore: false,
    hasMore: true,
    total: mocks.serverMembers.length,
    loadMore: mocks.loadMore,
  })
  return {
    useServerMemberBase: (serverId: string | null) => {
      mocks.serverMemberArgs.push(serverId)
      return buildBase(serverId)
    },
    useServerMemberSearch: (_serverId: string | null, base: ReturnType<typeof buildBase>) => ({
      ...base,
      isSearching: false,
      searchQuery: "",
      searchStatus: "idle",
      reset: vi.fn(),
      searchMembers: mocks.serverSearch,
    }),
    useServerMembers: (serverId: string | null) => {
      mocks.serverMemberArgs.push(serverId)
      return {
        ...buildBase(serverId),
        isSearching: false,
        searchQuery: "",
        searchStatus: "idle",
        reset: vi.fn(),
        searchMembers: mocks.serverSearch,
      }
    },
  }
})
vi.mock("@/hooks/community/use-servers", () => ({
  useViewerServerRole: (serverId: string | null) => serverId ? mocks.viewerRole : undefined,
}))
vi.mock("@/hooks/community/use-channel-members", () => ({
  useChannelMembers: vi.fn((channelId: string, enabled = true) => {
    const members = mocks.channelMembers.get(channelId) ?? []
    const state = mocks.channelQueryState.get(channelId)
    const resolved = enabled && (state?.resolved ?? mocks.channelMembers.has(channelId))
    const isCurrentRead = () => enabled && (mocks.channelQueryState.get(channelId)?.resolved ?? mocks.channelMembers.has(channelId))
      && !mocks.channelQueryState.get(channelId)?.isError && mocks.channelQueryState.get(channelId)?.observed !== false
    let refetch = mocks.channelRefetches.get(channelId)
    if (!refetch) {
      refetch = vi.fn().mockResolvedValue({})
      mocks.channelRefetches.set(channelId, refetch)
    }
    return {
      members,
      data: resolved ? { members } : undefined,
      isLoading: state?.isLoading ?? (enabled && !resolved && !state?.isError),
      isError: state?.isError ?? false,
      isFetching: state?.isFetching ?? false,
      loading: state?.loading ?? (enabled && !resolved && !state?.isError),
      failed: state?.failed ?? state?.isError ?? false,
      observed: isCurrentRead(),
      isCurrentRead,
      profiles: mocks.channelProfiles.get(channelId) ?? profileRows(members),
      refetch,
    }
  }),
  useAddableMembers: vi.fn((_serverId: string, _channelId: string, enabled = true) => ({
    members: mocks.addableMembers,
    data: enabled && mocks.addableResolved ? { members: mocks.addableMembers } : undefined,
    isLoading: enabled && mocks.addableLoading,
    isError: enabled && mocks.addableError,
    isFetching: enabled && mocks.addableFetching,
    observed: enabled && mocks.addableResolved && !mocks.addableError,
    isCurrentRead: () => enabled && mocks.addableResolved && !mocks.addableError,
    refetch: mocks.addableRefetch,
  })),
  useAddChannelMember: () => ({ mutateAsync: mocks.addChannelMember }),
  useRemoveChannelMember: () => ({ mutateAsync: mocks.removeChannelMember }),
}))
vi.mock("@/hooks/community/use-thread-participants", () => ({
  useAddThreadParticipant: (...args: unknown[]) => {
    mocks.addThreadHookArgs.push(args)
    return { mutateAsync: mocks.addThreadParticipant }
  },
  useRemoveThreadParticipant: (...args: unknown[]) => {
    mocks.removeThreadHookArgs.push(args)
    return { mutateAsync: mocks.removeThreadParticipant }
  },
}))
vi.mock("@/hooks/community/mutations", () => ({
  useSetMemberRole: () => ({ mutate: mocks.setMemberRole }),
  useKickMember: () => ({ mutateAsync: mocks.kickMember }),
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalProfilesByUserId: () => {
    const rows = [
      ...mocks.serverMembers,
      ...[...mocks.channelMembers.values()].flat(),
      ...mocks.addableMembers,
    ]
    return profileRows(rows)
  },
}))
vi.mock("@/components/community/members/add-members-dialog", () => ({
  AddMembersDialog: vi.fn(() => null),
}))
vi.mock("@/components/community/shell/community-panel", () => ({
  CommunityPanel: () => null,
}))

const mockedAddMembersDialog = vi.mocked(AddMembersDialog)
const mockedUseAddableMembers = vi.mocked(useAddableMembers)
const mockedUseChannelMembers = vi.mocked(useChannelMembers)

function profileRows(rows: Array<Record<string, unknown>>) {
  return new Map(rows.flatMap((row) => {
    const userId = row.userId as string | undefined
    if (!userId) return []
    const status = mocks.userStatuses.get(userId)
    return [[userId, {
      id: userId,
      name: row.name,
      discriminator: row.discriminator,
      avatar: row.avatar,
      avatarVersion: row.avatarVersion ?? 0,
      aboutMe: mocks.profileAboutMe.get(userId) ?? "",
      presence: mocks.onlineUserIds.has(userId) ? "online" : "offline",
      statusEmoji: status?.emoji,
      statusText: status?.text,
      ...(row.kind !== undefined ? { kind: row.kind } : {}),
      ...(row.ownerUserId !== undefined ? { ownerUserId: row.ownerUserId } : {}),
      ...(row.ownedByViewer !== undefined ? { ownedByViewer: row.ownedByViewer } : {}),
    }]]
  }))
}

function member(userId: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `member_${userId}`,
    userId,
    name,
    discriminator: "0001",
    avatar: name.slice(0, 1),
    status: "offline",
    sub: "",
    role: "member",
    statusEmoji: null,
    statusText: "",
    source: "explicit",
    isCreator: false,
    ...overrides,
  }
}

type ViewModelProps = Parameters<typeof useChannelMemberViewModel>[0]

function props(overrides: Record<string, unknown> = {}) {
  return {
    accessAllowed: true,
    serverId: "server_1" as string | null,
    isGroupDm: false as boolean | undefined,
    channelId: "channel_1",
    channelName: "general",
    currentServer: {
      categories: [{ private: false, channels: [{ id: "channel_1" }, { id: "channel_2" }] }],
    } as ViewModelProps["currentServer"],
    channelInServer: { creatorId: "viewer_1" } as ViewModelProps["channelInServer"],
    currentChannelMeta: null as ViewModelProps["currentChannelMeta"],
    isChildChannel: false,
    isNotifyUnit: false,
    currentUser: { id: "viewer_1" },
    ...overrides,
  }
}

const captureModel = vi.fn()

function Harness({ modelProps }: { modelProps: ReturnType<typeof props> }) {
  const model = useChannelMemberViewModel(modelProps)
  useEffect(() => {
    captureModel(model)
  }, [model])
  return model.manageMembersDialog
}

function privateServer(channelIds = ["channel_1"]) {
  return {
    categories: [{ private: true, channels: channelIds.map((id) => ({ id })) }],
  }
}

function privateThreadProps(overrides: Record<string, unknown> = {}) {
  return props({
    channelId: "thread_1",
    channelName: "topic",
    currentServer: privateServer(["parent_1"]),
    channelInServer: null,
    currentChannelMeta: { name: "topic", parentChannelId: "parent_1", creatorId: "viewer_1" },
    isChildChannel: true,
    isNotifyUnit: true,
    ...overrides,
  })
}

function seedPrivateThreadRoster() {
  mocks.channelMembers.set("thread_1", [
    member("viewer_1", "Viewer", { isCreator: true }),
    member("alice_1", "Alice"),
  ])
  mocks.channelMembers.set("parent_1", [
    member("viewer_1", "Viewer"),
    member("alice_1", "Alice"),
    member("bob_1", "Bob"),
  ])
}

function renderHarness(modelProps: ReturnType<typeof props>) {
  return React.createElement(Harness, { modelProps })
}

function mountHarness(modelProps: ReturnType<typeof props>) {
  let renderer!: ReturnType<typeof rtlRender>
  act(() => {
    renderer = rtlRender(renderHarness(modelProps))
  })
  return {
    renderer,
    rerender: (next: ReturnType<typeof props>) => {
      act(() => {
        renderer.rerender(renderHarness(next))
      })
    },
  }
}

function latestModel(): ReturnType<typeof useChannelMemberViewModel> {
  return captureModel.mock.calls.at(-1)![0]
}

describe("useChannelMemberViewModel", () => {
  beforeEach(() => {
    mocks.serverReadCurrent = true
    mocks.viewerRole = "admin"
    mocks.serverMembers = [
      member("viewer_1", "Viewer", { role: "admin" }),
      member("alice_1", "Alice"),
    ]
    mocks.serverMemberArgs = []
    mocks.channelMembers = new Map()
    mocks.channelProfiles = new Map()
    mocks.channelQueryState = new Map()
    mocks.channelRefetches = new Map()
    mocks.addableMembers = []
    mocks.addableResolved = true
    mocks.addableLoading = false
    mocks.addableError = false
    mocks.addableFetching = false
    mocks.addableRefetch.mockReset()
    mocks.addableRefetch.mockResolvedValue({})
    mocks.onlineUserIds = new Set()
    mocks.userStatuses = new Map()
    mocks.profileAboutMe = new Map()
    mocks.addChannelMember.mockResolvedValue({})
    mocks.removeChannelMember.mockResolvedValue({})
    mocks.addThreadParticipant.mockResolvedValue({})
    mocks.removeThreadParticipant.mockResolvedValue({})
    mocks.addThreadHookArgs = []
    mocks.removeThreadHookArgs = []
    mocks.kickMember.mockResolvedValue({})
  })

  it("scopes sidebar participant mutations to children of text and forum channels", () => {
    const child = (parentType: string) => props({
      channelId: "thread_1",
      currentServer: {
        categories: [{
          private: false,
          channels: [{ id: "parent_1", type: parentType }],
        }],
      },
      channelInServer: null,
      currentChannelMeta: { name: "Thread", parentChannelId: "parent_1" },
      isChildChannel: true,
      isNotifyUnit: true,
    })
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(renderHarness(child("text")))
    })
    expect(mocks.addThreadHookArgs.at(-1)).toEqual(["thread_1", "server_1", "viewer_1"])
    expect(mocks.removeThreadHookArgs.at(-1)).toEqual(["thread_1", "server_1", "viewer_1", true])

    act(() => {
      renderer!.rerender(renderHarness(child("forum")))
    })
    expect(mocks.addThreadHookArgs.at(-1)).toEqual(["thread_1", "server_1", "viewer_1"])
    expect(mocks.removeThreadHookArgs.at(-1)).toEqual(["thread_1", "server_1", "viewer_1", true])
  })

  it("does not activate member queries before current live access is proved", () => {
    act(() => {
      rtlRender(renderHarness(props({ accessAllowed: false })))
    })

    expect(mocks.serverMemberArgs.at(-1)).toBeNull()
    expect(mockedUseChannelMembers).toHaveBeenNthCalledWith(1, "channel_1", false, "server_1", "access")
    expect(mockedUseChannelMembers).toHaveBeenNthCalledWith(2, "", false, "server_1", "access")
    expect(mockedUseAddableMembers).toHaveBeenCalledWith(
      "server_1",
      "channel_1",
      false,
    )
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it("displays a qualified resumed role without member reads or inactive view writes", () => {
    const modelProps = props({ accessAllowed: false, roleDisplayAllowed: true })
    const renderer = rtlRender(renderHarness(modelProps))
    expect(latestModel().myRole).toBe("admin")
    expect(mocks.serverMemberArgs.at(-1)).toBeNull()
    expect(mockedUseChannelMembers).toHaveBeenCalledWith("channel_1", false, "server_1", "access")
    expect(() => latestModel().memberPanelProps.onSetRole?.("member_1", "member")).toThrow()
    expect(mocks.setMemberRole).not.toHaveBeenCalled()
    mocks.viewerRole = undefined
    renderer.rerender(renderHarness(modelProps))
    expect(latestModel().myRole).toBeUndefined()
  })

  it("reads the qualified own role even when the member window excludes the viewer", () => {
    mocks.serverMembers = [member("alice_1", "Alice")]
    const renderer = rtlRender(renderHarness(props()))
    expect(latestModel().myRole).toBe("admin")
    mocks.viewerRole = undefined
    renderer.rerender(renderHarness(props()))
    expect(latestModel().myRole).toBeUndefined()
    renderer.unmount()
  })

  it("uses the public server roster, excludes self, and keeps the raw-roster resolver stable across presence ticks", () => {
    mocks.serverMembers = [
      member("viewer_1", "Viewer", { role: "admin" }),
      member("alice_1", "Alice", { sub: "raw presentation" }),
    ]
    mocks.profileAboutMe = new Map([["alice_1", "private profile about"]])
    const modelProps = props()
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(renderHarness(modelProps))
    })

    expect(latestModel().memberPanelProps.members.map((row) => row.userId)).toEqual(["viewer_1", "alice_1"])
    expect(latestModel().memberPanelProps.members.find((row) => row.userId === "alice_1")?.sub)
      .toBe("raw presentation")
    expect(latestModel().composerMembers.map((row) => row.userId)).toEqual(["alice_1"])
    expect(latestModel().memberPanelProps.onSearchMembers).toBe(mocks.serverSearch)
    expect(latestModel().memberPanelProps.onAddMember).toBeUndefined()
    expect(latestModel().myRole).toBe("admin")
    const resolver = latestModel().resolveUserName
    expect(resolver("alice_1")).toBe("Alice")

    mocks.serverMembers = mocks.serverMembers.map((row) => row.userId === "alice_1" ? { ...row, status: "online", statusEmoji: "🌱", statusText: "Focused" } : row)
    mocks.onlineUserIds = new Set(["alice_1"])
    mocks.userStatuses = new Map([["alice_1", { emoji: "🌱", text: "Focused" }]])
    act(() => {
      renderer!.rerender(renderHarness(modelProps))
    })

    expect(latestModel().resolveUserName).toBe(resolver)
    expect(latestModel().memberPanelProps.members.find((row) => row.userId === "alice_1")).toEqual(
      expect.objectContaining({ status: "online", statusEmoji: "🌱", statusText: "Focused" }),
    )
  })

  it("keeps the private addable query lazy and resets search and dialog state when the channel changes", () => {
    mocks.channelMembers.set("channel_1", [member("viewer_1", "Viewer"), member("alice_1", "Alice")])
    mocks.channelMembers.set("channel_2", [member("viewer_1", "Viewer"), member("bob_1", "Bob")])
    mocks.addableMembers = [member("carol_1", "Carol")]
    const privateServer = {
      categories: [{ private: true, channels: [{ id: "channel_1" }, { id: "channel_2" }] }],
    }
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(renderHarness(props({ currentServer: privateServer })))
    })
    expect(mockedUseAddableMembers).toHaveBeenLastCalledWith("server_1", "channel_1", false)

    act(() => {
      latestModel().memberPanelProps.onSearchMembers?.("alice")
      latestModel().memberPanelProps.onAddMember?.()
    })
    expect(mockedUseAddableMembers).toHaveBeenLastCalledWith("server_1", "channel_1", true)
    expect(mockedAddMembersDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: "Add members to /general",
    }), undefined)

    act(() => {
      renderer!.rerender(renderHarness(props({
        channelId: "channel_2",
        channelName: "random",
        currentServer: privateServer,
      })))
    })

    expect(mockedUseAddableMembers).toHaveBeenLastCalledWith("server_1", "channel_2", false)
    expect(mockedUseAddableMembers).not.toHaveBeenCalledWith("server_1", "channel_2", true)
    expect(latestModel().manageMembersDialog).toBeNull()
    expect(latestModel().memberPanelProps.members.map((row) => row.userId)).toEqual(["viewer_1", "bob_1"])
  })

  it("routes private audience management only through channel-member mutations", async () => {
    mocks.channelMembers.set("channel_1", [member("viewer_1", "Viewer"), member("alice_1", "Alice")])
    act(() => {
      rtlRender(renderHarness(props({
        currentServer: { categories: [{ private: true, channels: [{ id: "channel_1" }] }] },
      })))
    })

    await latestModel().memberPanelProps.manageContext?.onRemove("alice_1")
    expect(mocks.removeChannelMember).toHaveBeenCalledWith({ userId: "alice_1", assertActive: expect.any(Function) })
    expect(mocks.removeThreadParticipant).not.toHaveBeenCalled()
    expect(latestModel().memberPanelProps.manageContext).toEqual(expect.objectContaining({
      viewerUserId: "viewer_1",
      viewerIsCreator: true,
      unitLabel: "general",
      unitKind: "channel",
    }))
  })

  it("uses participants for the notify panel and the parent roster for mentions and add candidates", async () => {
    seedPrivateThreadRoster()
    mountHarness(privateThreadProps())

    expect(mockedUseChannelMembers).toHaveBeenCalledWith("thread_1", true, "server_1", "notify")
    expect(mockedUseChannelMembers).toHaveBeenCalledWith("parent_1", true, "server_1", "access")
    expect(latestModel().memberPanelProps.members.map((row) => row.userId)).toEqual(["viewer_1", "alice_1"])
    expect(latestModel().memberPanelProps.members.every((row) => row.source === undefined)).toBe(true)
    expect(latestModel().composerMembers.map((row) => row.userId)).toEqual(["alice_1", "bob_1"])
    expect(latestModel().composerMentionCandidates).toMatchObject({ loading: false, failed: false })

    act(() => {
      latestModel().memberPanelProps.onAddMember?.()
    })
    const dialogProps = mockedAddMembersDialog.mock.calls.at(-1)![0]
    expect(dialogProps.candidates).toEqual([
      expect.objectContaining({ userId: "bob_1", name: "Bob" }),
    ])
    expect(dialogProps.queryState).toEqual(expect.objectContaining({
      resolved: true,
      loading: false,
      error: false,
      retrying: false,
    }))
    await dialogProps.onAdd("bob_1")
    expect(latestModel().memberPanelProps.manageContext).toEqual(expect.objectContaining({
      unitKind: "thread",
    }))
    await latestModel().memberPanelProps.manageContext?.onRemove("alice_1")
    expect(mocks.addThreadParticipant).toHaveBeenCalledWith({ userId: "bob_1", assertActive: expect.any(Function) })
    expect(mocks.removeThreadParticipant).toHaveBeenCalledWith({ userId: "alice_1", assertActive: expect.any(Function) })
    expect(mocks.addChannelMember).not.toHaveBeenCalled()
    expect(mocks.removeChannelMember).not.toHaveBeenCalled()
  })

  it("keeps private mentions on the parent access read and its own profile snapshot through notify failure and revocation", () => {
    mocks.channelMembers.set("parent_1", [member("peer", "Nickname")])
    mocks.channelProfiles.set("parent_1", new Map([["peer", { id: "peer", name: "Canonical", discriminator: "0042", avatar: "C", avatarVersion: 2, presence: "online" }]]))
    mocks.channelQueryState.set("parent_1", { resolved: true, loading: true, failed: false })
    mocks.channelQueryState.set("thread_1", { resolved: false, isError: true, failed: true })
    const modelProps = privateThreadProps({ channelName: "general", currentChannelMeta: { parentChannelId: "parent_1" } })
    const { rerender } = mountHarness(modelProps)
    expect(latestModel().composerMentionCandidates).toEqual({ loading: true, failed: false })
    expect(latestModel().composerMembers).toEqual([expect.objectContaining({ userId: "peer", name: "Canonical", discriminator: "0042", avatar: "C", status: "online" })])
    const parentRefetch = vi.fn().mockResolvedValue({})
    mocks.channelRefetches.set("parent_1", parentRefetch)
    mocks.channelQueryState.set("parent_1", { resolved: true, loading: false, failed: true })
    rerender(modelProps)
    expect(latestModel().composerMentionCandidates).toEqual({
      loading: false,
      failed: true,
      retry: expect.any(Function),
    })
    latestModel().composerMentionCandidates?.retry?.()
    expect(parentRefetch).toHaveBeenCalledTimes(1)
    expect(latestModel().composerMembers).toHaveLength(1)
    mocks.channelQueryState.set("parent_1", { resolved: true, loading: false, failed: false })
    rerender(modelProps)
    expect(latestModel().composerMentionCandidates).toEqual({ loading: false, failed: false })
    rerender({ ...modelProps, accessAllowed: false })
    expect(latestModel().composerMembers).toEqual([])
  })

  it("gates thread candidates on both query sources and retries only unresolved sources", () => {
    seedPrivateThreadRoster()
    const participantRefetch = vi.fn().mockResolvedValue({})
    const parentRefetch = vi.fn().mockResolvedValue({})
    mocks.channelRefetches.set("thread_1", participantRefetch)
    mocks.channelRefetches.set("parent_1", parentRefetch)
    const modelProps = privateThreadProps()
    mocks.channelQueryState.set("thread_1", { resolved: false, isLoading: true })
    mocks.channelQueryState.set("parent_1", { resolved: false, isLoading: true })
    const { rerender } = mountHarness(modelProps)
    act(() => {
      latestModel().memberPanelProps.onAddMember?.()
    })

    const cases = [
      {
        thread: { resolved: false, isLoading: true },
        parent: { resolved: false, isLoading: true },
        expectedState: { resolved: false, loading: true, error: false },
        expectedCalls: [1, 1] as const,
        initial: true,
      },
      {
        thread: { resolved: false, isError: true },
        parent: { resolved: true },
        expectedState: { resolved: false, loading: false, error: true },
        expectedCalls: [1, 0] as const,
      },
      {
        thread: { resolved: true },
        parent: { resolved: false, isLoading: true },
        expectedState: { resolved: false, loading: true, error: false },
        expectedCalls: [0, 1] as const,
      },
      {
        thread: { resolved: true },
        parent: { resolved: false, isError: true },
        expectedState: { resolved: false, loading: false, error: true },
        expectedCalls: [0, 1] as const,
      },
    ]

    for (const c of cases) {
      if (!c.initial) {
        participantRefetch.mockClear()
        parentRefetch.mockClear()
        mocks.channelQueryState.set("thread_1", c.thread)
        mocks.channelQueryState.set("parent_1", c.parent)
        rerender(modelProps)
      }
      const dialogProps = mockedAddMembersDialog.mock.calls.at(-1)![0]
      expect(dialogProps.candidates).toEqual([])
      expect(dialogProps.queryState).toEqual(expect.objectContaining(c.expectedState))
      act(() => dialogProps.queryState.retry())
      expect(participantRefetch).toHaveBeenCalledTimes(c.expectedCalls[0])
      expect(parentRefetch).toHaveBeenCalledTimes(c.expectedCalls[1])
    }
  })

  it("keeps composite candidates visible but read-only during a cached participant background error", () => {
    seedPrivateThreadRoster()
    mocks.channelQueryState.set("thread_1", { resolved: true, isError: true, isFetching: true })
    mocks.channelQueryState.set("parent_1", { resolved: true })
    mountHarness(privateThreadProps())
    act(() => {
      latestModel().memberPanelProps.onAddMember?.()
    })

    const dialogProps = mockedAddMembersDialog.mock.calls.at(-1)![0]
    expect(dialogProps.candidates.map((candidate) => candidate.userId)).toEqual(["bob_1"])
    expect(dialogProps.queryState).toEqual(expect.objectContaining({
      resolved: true,
      loading: false,
      error: true,
      actionable: false,
      retrying: true,
    }))
  })

  it("preserves server role and kick mutation wiring", async () => {
    act(() => {
      rtlRender(renderHarness(props()))
    })

    latestModel().memberPanelProps.onSetRole?.("member_alice", "admin")
    await latestModel().memberPanelProps.onKickMember?.("member_alice")
    expect(mocks.setMemberRole).toHaveBeenCalledWith({
      assertActive: expect.any(Function),
      serverId: "server_1",
      memberId: "member_alice",
      role: "admin",
    }, expect.any(Object))
    expect(mocks.kickMember).toHaveBeenCalledWith({ serverId: "server_1", memberId: "member_alice", assertActive: expect.any(Function) })
  })

  it.each([false, true])("keeps a displayed historical roster from authorizing Leave, notify=%s", notify => {
    const channelId = notify ? "thread_1" : "channel_1"
    mocks.channelMembers.set(channelId, [member("viewer_1", "Viewer")])
    mocks.channelQueryState.set(channelId, { observed: false })
    const input = props({ channelId, isChildChannel: notify, isNotifyUnit: notify,
      currentChannelMeta: notify ? { name: "t", parentChannelId: "channel_1" } : null,
      currentServer: { categories: [{ private: true, channels: [{ id: "channel_1" }] }] } })
    act(() => { rtlRender(renderHarness(input)) })
    expect(latestModel().onLeaveChannel).toBeUndefined()
    expect(mocks.removeChannelMember).not.toHaveBeenCalled()
    expect(mocks.removeThreadParticipant).not.toHaveBeenCalled()
  })

  it("derives cached canShowLeaveChannel for private channels and joined threads without member fetches or premature execution", async () => {
    const owner = await createCommunityQueryOwner("viewer_1")
    await writeCommunityCollectionRows(
      owner.registry,
      "channelMemberships",
      [canonicalChannelMembershipRow("thread_1", "viewer_1", "notify", { source: "explicit" })],
      (row) => row.id,
    )

    const wrap = (modelProps: ReturnType<typeof props>) => React.createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true },
      renderHarness(modelProps),
    )

    const privateChannelProps = (overrides: Record<string, unknown> = {}) => props({
      accessAllowed: false,
      roleDisplayAllowed: true,
      currentServer: { categories: [{ private: true, channels: [{ id: "channel_1" }] }] },
      ...overrides,
    })

    const view = render(wrap(privateChannelProps()))
    expect(latestModel().canShowLeaveChannel).toBe(true)
    expect(latestModel().onLeaveChannel).toBeUndefined()
    expect(mockedUseChannelMembers).toHaveBeenCalledWith("channel_1", false, "server_1", "access")

    mocks.channelMembers.set("channel_1", [member("viewer_1", "Viewer")])
    mocks.channelQueryState.set("channel_1", { observed: false })
    view.rerender(wrap(privateChannelProps({ accessAllowed: true, roleDisplayAllowed: true })))
    expect(latestModel().canShowLeaveChannel).toBe(true)
    expect(latestModel().onLeaveChannel).toBeUndefined()

    view.rerender(wrap(privateChannelProps({ accessAllowed: false, roleDisplayAllowed: false })))
    expect(latestModel().canShowLeaveChannel).toBe(false)
    expect(latestModel().onLeaveChannel).toBeUndefined()

    view.rerender(wrap(props({ accessAllowed: false, roleDisplayAllowed: true })))
    expect(latestModel().canShowLeaveChannel).toBe(false)

    const threadProps = (overrides: Record<string, unknown> = {}) => props({
      channelId: "thread_1",
      channelName: "topic",
      isChildChannel: true,
      isNotifyUnit: true,
      accessAllowed: false,
      roleDisplayAllowed: true,
      channelInServer: null,
      currentChannelMeta: { name: "topic", parentChannelId: "channel_1" },
      ...overrides,
    })

    mockedUseChannelMembers.mockClear()
    view.rerender(wrap(threadProps()))
    await waitFor(() => expect(latestModel().canShowLeaveChannel).toBe(true))
    expect(latestModel().onLeaveChannel).toBeUndefined()
    expect(mockedUseChannelMembers).toHaveBeenCalledWith("thread_1", false, "server_1", "notify")

    mocks.channelMembers.set("thread_1", [member("viewer_1", "Viewer")])
    mocks.channelQueryState.set("thread_1", { observed: false })
    view.rerender(wrap(threadProps({ accessAllowed: true, roleDisplayAllowed: true })))
    expect(latestModel().canShowLeaveChannel).toBe(true)
    expect(latestModel().onLeaveChannel).toBeUndefined()

    await act(async () => {
      owner.registry.collections.channelMemberships.utils.writeDelete(
        channelMembershipKey("thread_1", "viewer_1", "notify"),
      )
    })
    await waitFor(() => expect(latestModel().canShowLeaveChannel).toBe(false))

    await writeCommunityCollectionRows(
      owner.registry,
      "channelMemberships",
      [canonicalChannelMembershipRow("thread_1", "viewer_1", "notify", { source: "explicit" })],
      (row) => row.id,
    )
    await waitFor(() => expect(latestModel().canShowLeaveChannel).toBe(true))

    view.rerender(wrap(threadProps({ accessAllowed: false, roleDisplayAllowed: false })))
    expect(latestModel().canShowLeaveChannel).toBe(false)
    view.unmount()
  })

  it("exposes onLeaveChannel only for private channels and joined threads", async () => {
    const { toastApiError } = await import("@/lib/api/client")
    let renderer!: ReturnType<typeof rtlRender>
    act(() => { renderer = rtlRender(renderHarness(props())) })
    expect(latestModel().onLeaveChannel).toBeUndefined()

    mocks.channelMembers.set("channel_1", [member("viewer_1", "Viewer", { isCreator: true })])
    act(() => {
      renderer.rerender(renderHarness(props({
        currentServer: { categories: [{ private: true, channels: [{ id: "channel_1" }] }] },
      })))
    })
    expect(latestModel().onLeaveChannel).toEqual(expect.any(Function))
    mocks.removeChannelMember.mockRejectedValueOnce(new Error("boom"))
    await expect(latestModel().onLeaveChannel!()).rejects.toThrow("boom")
    expect(toastApiError).toHaveBeenCalledWith(expect.any(Error), "Failed to leave", expect.any(Function))

    mocks.channelMembers.set("thread_1", [member("alice_1", "Alice")])
    act(() => {
      renderer.rerender(renderHarness(props({
        channelId: "thread_1", currentChannelMeta: { name: "t", parentChannelId: "channel_1" },
        isChildChannel: true, isNotifyUnit: true,
      })))
    })
    expect(latestModel().onLeaveChannel).toBeUndefined()

    mocks.channelMembers.set("thread_1", [member("viewer_1", "Viewer", { isCreator: true })])
    act(() => {
      renderer.rerender(renderHarness(props({
        channelId: "thread_1", currentChannelMeta: { name: "t", parentChannelId: "channel_1" },
        isChildChannel: true, isNotifyUnit: true,
      })))
    })
    mocks.removeThreadParticipant.mockResolvedValueOnce(undefined)
    await latestModel().onLeaveChannel!()
    expect(mocks.removeThreadParticipant).toHaveBeenCalledWith({ userId: "viewer_1", assertActive: expect.any(Function) })

    mocks.channelMembers.set("channel_1", [member("viewer_1", "Viewer")])
    const privProps = (accessAllowed: boolean, routeActive = true) => props({
      accessAllowed,
      routeActive,
      currentServer: { categories: [{ private: true, channels: [{ id: "channel_1" }] }] },
    })
    act(() => { renderer.rerender(renderHarness(privProps(true, true))) })
    mocks.removeChannelMember.mockImplementationOnce(async ({ assertActive }: { assertActive: () => void }) => {
      assertActive()
      act(() => { renderer.rerender(renderHarness(privProps(false, true))) })
      assertActive()
    })
    await expect(latestModel().onLeaveChannel!()).resolves.toBeUndefined()

    act(() => { renderer.rerender(renderHarness(privProps(true, true))) })
    mocks.removeChannelMember.mockImplementationOnce(async ({ assertActive }: { assertActive: () => void }) => {
      assertActive()
      act(() => { renderer.rerender(renderHarness(privProps(false, false))) })
      assertActive()
    })
    await expect(latestModel().onLeaveChannel!()).rejects.toMatchObject({ name: "AbortError" })
  })

  it("preserves owner and admin member.role in private channels and threads with member fallback", () => {
    mocks.channelMembers.set("priv_1", [
      member("owner_1", "Owner", { role: "owner" }),
      member("admin_1", "Admin", { role: "admin" }),
      member("null_role_1", "NoRole", { role: null }),
    ])
    let renderer!: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(renderHarness(props({
        channelId: "priv_1",
        currentServer: { categories: [{ private: true, channels: [{ id: "priv_1" }] }] },
      })))
    })
    expect(latestModel().memberPanelProps.members.map((m) => [m.userId, m.role])).toEqual([
      ["owner_1", "owner"],
      ["admin_1", "admin"],
      ["null_role_1", "member"],
    ])

    mocks.channelMembers.set("thread_roles", [
      member("owner_1", "Owner", { role: "owner" }),
      member("admin_1", "Admin", { role: "admin" }),
      member("null_role_1", "NoRole", { role: null }),
    ])
    act(() => {
      renderer.rerender(renderHarness(props({
        channelId: "thread_roles",
        currentChannelMeta: { name: "t", parentChannelId: "priv_1" },
        isChildChannel: true,
        isNotifyUnit: true,
      })))
    })
    expect(latestModel().memberPanelProps.members.map((m) => [m.userId, m.role])).toEqual([
      ["owner_1", "owner"],
      ["admin_1", "admin"],
      ["null_role_1", "member"],
    ])
  })

  it("surfaces cold-boot loading, retryable server failure, and simultaneous private recovery when currentServer lands", () => {
    mocks.serverMembers = []
    mocks.channelMembers.set("channel_1", [member("viewer_1", "Viewer"), member("alice_1", "Alice")])
    const onRetryServer = vi.fn()
    let renderer!: ReturnType<typeof rtlRender>
    const renderState = (overrides: Record<string, unknown>) => act(() => {
      const node = renderHarness(props({ currentServer: null, onRetryServer, ...overrides }))
      if (!renderer) renderer = rtlRender(node)
      else renderer.rerender(node)
    })

    renderState({ serverError: false, retryingServer: false })
    expect(latestModel().memberPanelProps).toMatchObject({
      members: [], membersLoading: true, membersKnown: false, membersFailed: false, membersRefreshing: false, onRetryMembers: onRetryServer,
    })
    expect(latestModel().composerMentionCandidates).toEqual({ loading: true, failed: false })
    expect(mockedUseChannelMembers).not.toHaveBeenCalledWith("channel_1", true, "server_1", "access")

    renderState({ serverError: true, retryingServer: false, onRetryServer: undefined })
    expect(latestModel().composerMentionCandidates).toEqual({ loading: false, failed: true })

    renderState({ serverError: true, retryingServer: false })
    expect(latestModel().memberPanelProps).toMatchObject({
      membersLoading: false, membersKnown: false, membersFailed: true, membersRefreshing: false, onRetryMembers: onRetryServer,
    })
    expect(latestModel().composerMentionCandidates).toEqual({ loading: false, failed: true, retry: onRetryServer })
    latestModel().memberPanelProps.onRetryMembers?.()
    latestModel().composerMentionCandidates?.retry?.()
    expect(onRetryServer).toHaveBeenCalledTimes(2)

    renderState({ serverError: true, retryingServer: true })
    expect(latestModel().memberPanelProps).toMatchObject({ membersLoading: false, membersFailed: true, membersRefreshing: true })
    expect(latestModel().composerMentionCandidates).toEqual({ loading: true, failed: false })

    renderState({
      currentServer: { categories: [{ private: true, channels: [{ id: "channel_1" }] }] },
      serverError: false,
      retryingServer: false,
    })
    expect(mockedUseChannelMembers).toHaveBeenCalledWith("channel_1", true, "server_1", "access")
    expect(latestModel().memberPanelProps.members.map((m) => m.userId)).toEqual(["viewer_1", "alice_1"])
    expect(latestModel().memberPanelProps).toMatchObject({ membersLoading: false, membersKnown: true, membersFailed: false })
    expect(latestModel().composerMembers.map((m) => m.userId)).toEqual(["alice_1"])
    expect(latestModel().composerMentionCandidates).toEqual({ loading: false, failed: false })
  })

  it("preserves thread notify panels, DMs, and unauthorized routes when currentServer is null", () => {
    mocks.serverMembers = []
    mocks.channelMembers.set("thread_1", [member("viewer_1", "Viewer"), member("alice_1", "Alice")])
    mocks.channelMembers.set("dm_parent", [member("viewer_1", "Viewer"), member("bob_1", "Bob")])
    const onRetryServer = vi.fn()
    const threadBase = { channelId: "thread_1", currentServer: null, serverError: true, onRetryServer, channelInServer: null, isChildChannel: true, isNotifyUnit: true }
    let renderer!: ReturnType<typeof rtlRender>

    act(() => {
      renderer = rtlRender(renderHarness(props({ ...threadBase, currentChannelMeta: { name: "topic", parentChannelId: "channel_1" } })))
    })
    expect(latestModel().memberPanelProps.members.map((m) => m.userId)).toEqual(["viewer_1", "alice_1"])
    expect(latestModel().memberPanelProps).toMatchObject({ membersLoading: false, membersFailed: false })
    expect(latestModel().composerMentionCandidates).toEqual({ loading: false, failed: true, retry: onRetryServer })

    act(() => {
      renderer.rerender(renderHarness(props({ ...threadBase, serverId: null, currentChannelMeta: { name: "topic", parentChannelId: "dm_parent" } })))
    })
    expect(latestModel().composerMembers.map((m) => m.userId)).toEqual(["bob_1"])
    expect(latestModel().composerMentionCandidates).toEqual({ loading: false, failed: false })

    act(() => {
      renderer.rerender(renderHarness(props({ accessAllowed: false, currentServer: null, serverError: true, onRetryServer })))
    })
    expect(latestModel().memberPanelProps).toMatchObject({ membersLoading: false, membersFailed: false })
    expect(latestModel().composerMentionCandidates).toMatchObject({ loading: false, failed: false })
  })

  it("decouples public and private channel member loading from currentServer when entryIsPrivate is known", () => {
    mocks.serverMembers = [
      { id: "m_viewer", userId: "viewer_1", name: "Viewer", discriminator: "0001", avatar: "V", avatarVersion: 0, sub: "", status: "online", role: "member", kind: "human" },
      { id: "m_bob", userId: "bob_1", name: "Bob", discriminator: "0002", avatar: "B", avatarVersion: 0, sub: "", status: "online", role: "member", kind: "human" },
    ]
    mocks.channelMembers.set("channel_priv", [member("viewer_1", "Viewer"), member("alice_1", "Alice")])
    let renderer!: ReturnType<typeof rtlRender>

    act(() => {
      renderer = rtlRender(renderHarness(props({
        channelId: "channel_pub",
        currentServer: null,
        entryIsPrivate: false,
        serverError: true,
      })))
    })
    expect(latestModel().isPrivate).toBe(false)
    expect(latestModel().composerMembers.map((m) => m.userId)).toEqual(["bob_1"])
    expect(latestModel().composerMentionCandidates).toMatchObject({ loading: false, failed: false })
    expect(latestModel().memberPanelProps).toMatchObject({ membersLoading: false, membersFailed: false })

    act(() => {
      renderer.rerender(renderHarness(props({
        channelId: "channel_priv",
        currentServer: null,
        entryIsPrivate: true,
        serverError: true,
      })))
    })
    expect(latestModel().isPrivate).toBe(true)
    expect(mockedUseChannelMembers).toHaveBeenCalledWith("channel_priv", true, "server_1", "access")
    expect(latestModel().composerMembers.map((m) => m.userId)).toEqual(["alice_1"])
    expect(latestModel().composerMentionCandidates).toEqual({ loading: false, failed: false })
    expect(latestModel().memberPanelProps.members.map((m) => m.userId)).toEqual(["viewer_1", "alice_1"])
  })

  it("computes owner-only Group DM hiddenBotIds and scope for side-threads while excluding 1:1 sidechats", () => {
    mocks.channelMembers.set("grp_thread_1", [
      member("viewer_1", "Viewer", { kind: "human" }),
      member("bot_own", "Helper", { kind: "bot", ownerUserId: "viewer_1", ownedByViewer: true }),
      member("bot_friend", "Buddy", { kind: "bot", ownerUserId: "alice_1", ownedByViewer: false }),
    ])
    mocks.channelMembers.set("grp_parent_1", [
      member("viewer_1", "Viewer", { kind: "human" }),
      member("bot_own", "Helper", { kind: "bot", ownerUserId: "viewer_1", ownedByViewer: true }),
      member("bot_parent_own", "Worker", { kind: "bot", ownerUserId: "viewer_1", ownedByViewer: true }),
      member("alice_1", "Alice", { kind: "human" }),
    ])

    let renderer!: ReturnType<typeof rtlRender>
    const groupThreadProps = props({
      serverId: null,
      isGroupDm: true,
      channelId: "grp_thread_1",
      channelName: "Topic",
      currentServer: null,
      channelInServer: null,
      currentChannelMeta: { name: "Topic", parentChannelId: "grp_parent_1" },
      isChildChannel: true,
      isNotifyUnit: true,
    })

    act(() => {
      renderer = rtlRender(renderHarness(groupThreadProps))
    })

    expect(latestModel().memberPanelProps.hiddenBotIds).toEqual(new Set(["bot_own", "bot_parent_own"]))
    expect(latestModel().memberPanelProps.hiddenBotScope).toBe("group")

    // Opening AddMembersDialog forwards hiddenBotIds and hiddenBotScope="group"
    act(() => {
      latestModel().memberPanelProps.onAddMember?.()
    })
    const addDialogCall = mockedAddMembersDialog.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(addDialogCall.hiddenBotIds).toEqual(new Set(["bot_own", "bot_parent_own"]))
    expect(addDialogCall.hiddenBotScope).toBe("group")

    // 1:1 DM sidechat (isGroupDm: false) strictly excludes hiddenBotIds & hiddenBotScope
    act(() => {
      renderer.rerender(renderHarness({ ...groupThreadProps, isGroupDm: false }))
    })
    expect(latestModel().memberPanelProps.hiddenBotIds).toBeUndefined()
    expect(latestModel().memberPanelProps.hiddenBotScope).toBeUndefined()

    // Group DM side-thread with zero owned bots omits hiddenBotIds & hiddenBotScope
    mocks.channelMembers.set("grp_thread_empty", [
      member("viewer_1", "Viewer", { kind: "human" }),
      member("alice_1", "Alice", { kind: "human" }),
    ])
    mocks.channelMembers.set("grp_parent_empty", [
      member("viewer_1", "Viewer", { kind: "human" }),
      member("alice_1", "Alice", { kind: "human" }),
    ])
    act(() => {
      renderer.rerender(renderHarness({
        ...groupThreadProps,
        channelId: "grp_thread_empty",
        currentChannelMeta: { name: "Empty", parentChannelId: "grp_parent_empty" },
      }))
    })
    expect(latestModel().memberPanelProps.hiddenBotIds).toBeUndefined()
    expect(latestModel().memberPanelProps.hiddenBotScope).toBeUndefined()
  })

  it("sets hiddenBotScope='server' for hidden owned bots in a server channel", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer_1", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    client.setQueryData(communityKeys.bots(), {
      bots: [{
        id: "bot_srv_own",
        machineId: "m_1",
        runtime: "claude",
        modelName: "m",
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      }],
      observed: true,
      source: "network",
    })
    client.setQueryData(communityKeys.serverMyPreferences("server_1"), {
      serverId: "server_1",
      allowBotInPrivateWithoutOwner: false,
      hideMyBots: true,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_srv_own"],
    })
    mocks.serverMembers = [
      member("viewer_1", "Viewer", { kind: "human" }),
      member("bot_srv_own", "Helper", { kind: "human" }),
    ]

    const view = render(
      React.createElement(
        CommunityTestProvider,
        { client, registry, userId: "viewer_1", retainOwner: true },
        renderHarness(props({ serverId: "server_1", channelId: "channel_1" })),
      ),
    )

    await waitFor(() => expect(latestModel().memberPanelProps.hiddenBotIds).toEqual(new Set(["bot_srv_own"])))
    expect(latestModel().memberPanelProps.hiddenBotScope).toBe("server")
    view.unmount()
  })

  it("emits localized role update toasts, guards retired views, and localizes restricted bot reason", () => {
    setLocale("zh-CN", { reload: false })
    try {
      mocks.viewerRole = "owner"
      mocks.serverMembers = [member("viewer_1", "Viewer"), member("u2", "Bob")]
      mocks.channelMembers.set("channel_1", [member("viewer_1", "Viewer")])
      mocks.addableMembers = [{
        userId: "bot_restricted",
        name: "Restricted Bot",
        avatar: "R",
        addRestrictedReason: "owner_not_in_channel",
      }]

      const view = rtlRender(renderHarness(props({
        serverId: "server_1",
        channelId: "channel_1",
        currentServer: privateServer(["channel_1"]),
      })))
      act(() => { latestModel().memberPanelProps.onAddMember?.() })

      const dialogCall = mockedAddMembersDialog.mock.calls.at(-1)?.[0] as {
        candidates: Array<{ userId: string; disabledReason?: string }>
      }
      expect(dialogCall.candidates[0]?.disabledReason).toBe(
        m.community_members_dialog_add_bot_owner_first(),
      )

      const boom = new Error("boom")
      latestModel().memberPanelProps.onSetRole?.("mem_u2", "admin")
      const opts = mocks.setMemberRole.mock.calls.at(-1)?.[1] as {
        onSuccess?: () => void
        onError?: (e: unknown) => void
      }
      opts?.onSuccess?.()
      expect(vi.mocked(toast)).toHaveBeenCalledWith(m.community_shell_sidebar_role_updated())
      opts?.onError?.(boom)
      expect(vi.mocked(toastApiError)).toHaveBeenCalledWith(
        boom,
        m.community_shell_sidebar_role_update_failed(),
        expect.any(Function),
      )

      // Retired view suppresses success toast silently
      vi.mocked(toast).mockClear()
      view.unmount()
      opts?.onSuccess?.()
      expect(vi.mocked(toast)).not.toHaveBeenCalled()
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
