import React, { createElement, type PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, renderHook, screen, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { communityKeys } from "@/lib/query-keys"
import {
  canonicalChannelMembershipRow,
  canonicalChannelRow,
  profileSchema,
  serverMembershipKey,
  serverMembershipSchema,
} from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { ServerMemberProvider } from "@/hooks/community/server-member-context"
import { useAddableMembers, useChannelMembers } from "@/hooks/community/use-channel-members"
import { useKickMember } from "@/hooks/community/mutations/members"
import { dispatchCommunityWsEvent } from "@/lib/community/ws/registry"
import { useChannelMemberViewModel } from "./channel-member-view-model"
import { AddMembersDialog } from "./add-members-dialog"
import { MemberList } from "./member-list"
import { serverMembersReadFixture } from "@/test/community-resource-fixtures"
import { BUSINESS_SCHEMA_VERSION, WS_EVENTS } from "@alook/shared"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>()
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    toastApiError: vi.fn(),
  }
})

const VIEWER = {
  id: "u_viewer",
  email: "viewer@example.test",
  name: "Viewer",
  discriminator: "0001",
  avatar: "V",
  avatarVersion: 1,
}

beforeEach(() => {
  apiFetchMock.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("member roster cache integrity, search isolation, pagination, and identity", () => {
  it("keeps private channel/thread rosters and addable dialog healthy on member.leave, useKickMember, and member.join", async () => {
    const owner = await createCommunityQueryOwner("u_viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const serverId = "srv_1"
    const channelId = "ch_priv"
    await writeCommunityCollectionRows(owner.registry, "channels", [
      canonicalChannelRow({
        id: channelId,
        serverId,
        name: "secret",
        type: "text",
        topic: "",
        position: 0,
        creatorId: "u_viewer",
        parentChannelId: null,
        parentMessageId: null,
        categoryId: "cat_priv",
        archived: false,
        messageCount: 0,
        createdAt: "2026-12-07T00:00:00.000Z",
        lastMessageAt: null,
      }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(owner.registry, "profiles", [
      profileSchema.parse({ id: "u_viewer", name: "Viewer", discriminator: "0001", avatar: "V", avatarVersion: 1, kind: "human" }),
      profileSchema.parse({ id: "u_alice", name: "Alice", discriminator: "0002", avatar: "A", avatarVersion: 1, kind: "human" }),
      profileSchema.parse({ id: "u_bob", name: "Bob", discriminator: "0003", avatar: "B", avatarVersion: 1, kind: "human" }),
      profileSchema.parse({ id: "u_charlie", name: "Charlie", discriminator: "0004", avatar: "C", avatarVersion: 1, kind: "human" }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(owner.registry, "serverMemberships", [
      serverMembershipSchema.parse({ id: serverMembershipKey(serverId, "u_viewer"), memberId: "mem_viewer", serverId, userId: "u_viewer", role: "owner", viewer: true }),
      serverMembershipSchema.parse({ id: serverMembershipKey(serverId, "u_alice"), memberId: "mem_alice", serverId, userId: "u_alice", role: "member", viewer: false }),
      serverMembershipSchema.parse({ id: serverMembershipKey(serverId, "u_bob"), memberId: "mem_bob", serverId, userId: "u_bob", role: "member", viewer: false }),
      serverMembershipSchema.parse({ id: serverMembershipKey(serverId, "u_charlie"), memberId: "mem_charlie", serverId, userId: "u_charlie", role: "member", viewer: false }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(owner.registry, "channelMemberships", [
      canonicalChannelMembershipRow(channelId, "u_viewer", "access", { source: "explicit" }),
      canonicalChannelMembershipRow(channelId, "u_alice", "access", { source: "explicit" }),
      canonicalChannelMembershipRow(channelId, "u_bob", "access", { source: "explicit" }),
    ], (row) => row.id)

    let remoteChannelUsers = ["u_viewer", "u_alice", "u_bob"]
    let remoteAddableUsers = [{ id: "mem_charlie", userId: "u_charlie", name: "Charlie", discriminator: "0004" }]

    apiFetchMock.mockImplementation(async (url: string, options?: { method?: string }) => {
      if (options?.method === "DELETE" && url.includes("/members/mem_bob")) {
        remoteChannelUsers = remoteChannelUsers.filter((id) => id !== "u_bob")
        return { ok: true }
      }
      if (url.includes(`/channels/${channelId}/members`)) {
        const names: Record<string, string> = { u_viewer: "Viewer", u_alice: "Alice", u_bob: "Bob" }
        const memIds: Record<string, string> = { u_viewer: "mem_viewer", u_alice: "mem_alice", u_bob: "mem_bob" }
        return {
          contractVersion: BUSINESS_SCHEMA_VERSION,
          channelId,
          relation: "access",
          members: remoteChannelUsers.map((uid) => ({
            channelId,
            userId: uid,
            relation: "access",
            source: "explicit",
            isCreator: uid === "u_viewer",
            role: uid === "u_viewer" ? "owner" : "member",
            memberId: memIds[uid],
          })),
          profiles: remoteChannelUsers.map((uid) => ({
            id: uid,
            name: names[uid],
            discriminator: "0001",
            avatar: names[uid]!.slice(0, 1),
            avatarVersion: 1,
          })),
        }
      }
      if (url.includes(`/servers/${serverId}/members`)) {
        return serverMembersReadFixture(
          serverId,
          remoteAddableUsers.map((row) => ({
            id: row.id,
            userId: row.userId,
            role: "member",
            avatarVersion: 1,
            name: row.name,
            discriminator: row.discriminator,
            avatar: row.name.slice(0, 1),
            status: "offline",
            sub: "",
          })),
          { viewerId: "u_viewer" },
        )
      }
      return {}
    })

    owner.client.setQueryData(communityKeys.channelMembers(channelId, "access"), {
      serverId,
      relation: "access",
      creatorIds: ["u_viewer"],
      members: [
        { id: "mem_viewer", userId: "u_viewer" },
        { id: "mem_alice", userId: "u_alice" },
        { id: "mem_bob", userId: "u_bob" },
      ],
      observed: true,
    })
    owner.client.setQueryData(communityKeys.channelAddableMembers(channelId), {
      serverId,
      relation: "access",
      members: [{ id: "mem_charlie", userId: "u_charlie" }],
      observed: true,
    })

    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_viewer", retainOwner: true }, children)

    const view = renderHook(() => ({
      roster: useChannelMembers(channelId, true, serverId, "access"),
      addable: useAddableMembers(serverId, channelId, true),
      kick: useKickMember(),
    }), { wrapper })

    await waitFor(() => {
      expect(view.result.current.roster.members.map((m) => m.userId)).toEqual(["u_alice", "u_bob", "u_viewer"])
      expect(view.result.current.roster.failed).toBe(false)
      expect(view.result.current.addable.members.map((m) => m.userId)).toEqual(["u_charlie"])
      expect(view.result.current.addable.failed).toBe(false)
    })

    const dispatchCtx = {
      queryClient: owner.client,
      viewerUserIdRef: { current: "u_viewer" },
      wsStore: owner.runtime.ws,
      communityStore: owner.runtime.ui,
      sub: { channelId },
      deliveryMode: "single" as const,
      matchesFocus: () => true,
      contract: BUSINESS_SCHEMA_VERSION,
    }

    // 1. WS community:member.leave for u_alice (in channelMembers) and u_charlie (in channelAddableMembers)
    remoteChannelUsers = ["u_viewer", "u_bob"]
    remoteAddableUsers = []
    await act(async () => {
      await dispatchCommunityWsEvent(
        { type: WS_EVENTS.MEMBER_LEAVE, serverId, userId: "u_alice" },
        dispatchCtx,
      )
      await dispatchCommunityWsEvent(
        { type: WS_EVENTS.MEMBER_LEAVE, serverId, userId: "u_charlie" },
        dispatchCtx,
      )
    })

    await waitFor(() => {
      expect(view.result.current.roster.failed).toBe(false)
      expect(view.result.current.roster.members.map((m) => m.userId)).toEqual(["u_bob", "u_viewer"])
      expect(view.result.current.addable.failed).toBe(false)
      expect(view.result.current.addable.members).toEqual([])
    })

    // 2. Local useKickMember for u_bob must remove channelMemberships and never fail useChannelMembers
    await act(async () => {
      await view.result.current.kick.mutateAsync({ serverId, memberId: "mem_bob" })
    })
    await waitFor(() => {
      expect(view.result.current.roster.failed).toBe(false)
      expect(view.result.current.roster.members.map((m) => m.userId)).toEqual(["u_viewer"])
      expect(owner.registry.collections.channelMemberships.has(`${channelId}:u_bob:access`)).toBe(false)
    })

    // 3. WS community:member.join invalidates channelAddableMembers so the new member becomes addable
    remoteAddableUsers = [{ id: "mem_dana", userId: "u_dana", name: "Dana", discriminator: "0005" }]
    await act(async () => {
      await dispatchCommunityWsEvent(
        {
          type: WS_EVENTS.MEMBER_JOIN,
          serverId,
          member: { id: "mem_dana", userId: "u_dana", name: "Dana", discriminator: "0005", avatar: "D", avatarVersion: 1, role: "member", joinedAt: "2026-12-07T00:00:00Z" },
        },
        dispatchCtx,
      )
    })

    await waitFor(() => {
      expect(view.result.current.addable.members.map((m) => m.userId)).toEqual(["u_dana"])
      expect(view.result.current.addable.failed).toBe(false)
    })

    view.unmount()
  })

  it("isolates split-view Member Panel search from Composer @ search, preserves server nickname and Bot badge, and keeps resolveUserName unfiltered", async () => {
    const owner = await createCommunityQueryOwner("u_viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const serverId = "srv_split"
    await writeCommunityCollectionRows(owner.registry, "profiles", [
      profileSchema.parse({ id: "u_viewer", name: "Viewer", discriminator: "0001", avatar: "V", avatarVersion: 1, kind: "human" }),
      profileSchema.parse({ id: "u_alice", name: "Alice", discriminator: "0002", avatar: "A", avatarVersion: 1, kind: "human" }),
      profileSchema.parse({ id: "u_bob", name: "Robert", discriminator: "0003", avatar: "R", avatarVersion: 1, kind: "human" }),
      profileSchema.parse({ id: "u_bot", name: "HelperBot", discriminator: "0004", avatar: "H", avatarVersion: 1, kind: "bot" }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(owner.registry, "serverMemberships", [
      serverMembershipSchema.parse({ id: serverMembershipKey(serverId, "u_viewer"), memberId: "mem_viewer", serverId, userId: "u_viewer", role: "owner", viewer: true }),
      serverMembershipSchema.parse({ id: serverMembershipKey(serverId, "u_alice"), memberId: "mem_alice", serverId, userId: "u_alice", role: "member", viewer: false }),
      serverMembershipSchema.parse({ id: serverMembershipKey(serverId, "u_bob"), memberId: "mem_bob", serverId, userId: "u_bob", role: "member", nickname: "BobbyNick", viewer: false }),
      serverMembershipSchema.parse({ id: serverMembershipKey(serverId, "u_bot"), memberId: "mem_bot", serverId, userId: "u_bot", role: "member", viewer: false }),
    ], (row) => row.id)

    owner.client.setQueryData(communityKeys.members(serverId), {
      pages: [{
        members: [
          { id: "mem_viewer", userId: "u_viewer" },
          { id: "mem_alice", userId: "u_alice" },
          { id: "mem_bob", userId: "u_bob" },
          { id: "mem_bot", userId: "u_bot", isBot: true },
        ],
        hasMore: false,
        limit: 50,
        total: 4,
        liveRevision: 0,
        observed: true,
      }],
      pageParams: [null],
    })

    apiFetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url, "https://alook.test")
      if (parsed.pathname === `/api/community/servers/${serverId}/members/search`) {
        const q = (parsed.searchParams.get("q") ?? "").toLowerCase()
        const all = [
          { id: "mem_alice", userId: "u_alice", role: "member", avatarVersion: 1, name: "Alice", discriminator: "0002", avatar: "A", status: "offline", sub: "" },
          { id: "mem_bob", userId: "u_bob", role: "member", avatarVersion: 1, name: "Robert", discriminator: "0003", avatar: "R", status: "offline", sub: "" },
          { id: "mem_bot", userId: "u_bot", role: "member", avatarVersion: 1, name: "HelperBot", discriminator: "0004", avatar: "H", status: "offline", sub: "", isBot: true },
        ]
        return serverMembersReadFixture(
          serverId,
          all.filter((row) => row.name.toLowerCase().includes(q)),
          { viewerId: "u_viewer", search: true },
        )
      }
      return serverMembersReadFixture(serverId, [], { viewerId: "u_viewer" })
    })

    const currentServer = {
      categories: [{ private: false, channels: [{ id: "ch_parent", type: "text" }] }],
    }

    const wrapper = ({ children }: PropsWithChildren) => (
      <CommunityTestProvider client={owner.client} registry={owner.registry} userId="u_viewer" retainOwner>
        <CurrentUserProvider initialUser={VIEWER}>
          <ServerMemberProvider serverId={serverId} currentUserId="u_viewer" enabled>
            {children}
          </ServerMemberProvider>
        </CurrentUserProvider>
      </CommunityTestProvider>
    )

    // Left pane (parent channel) + right pane (split thread) sharing one ServerMemberProvider
    const view = renderHook(() => ({
      left: useChannelMemberViewModel({
        serverId,
        channelId: "ch_parent",
        channelName: "general",
        currentServer,
        channelInServer: { creatorId: "u_viewer" },
        currentChannelMeta: { parentChannelId: null, name: "general", creatorId: "u_viewer" },
        isChildChannel: false,
        isNotifyUnit: false,
        currentUser: VIEWER,
      }),
      right: useChannelMemberViewModel({
        serverId,
        channelId: "th_child",
        channelName: "thread",
        currentServer,
        channelInServer: null,
        currentChannelMeta: { parentChannelId: "ch_parent", name: "thread", creatorId: "u_viewer" },
        isChildChannel: true,
        isNotifyUnit: true,
        currentUser: VIEWER,
      }),
    }), { wrapper })

    await waitFor(() => {
      expect(view.result.current.left.memberPanelProps.members).toHaveLength(4)
      expect(view.result.current.right.composerMembers).toHaveLength(3)
    })

    // Server MemberList receives kind="bot" and server nickname="BobbyNick"
    const botMember = view.result.current.left.memberPanelProps.members.find((m) => m.userId === "u_bot")
    expect(botMember?.kind).toBe("bot")
    const bobMember = view.result.current.left.memberPanelProps.members.find((m) => m.userId === "u_bob")
    expect(bobMember?.name).toBe("BobbyNick")

    // Step 1: filter left Members panel to "Alice"
    act(() => {
      view.result.current.left.memberPanelProps.onSearchMembers?.("Alice")
    })
    await waitFor(() => {
      expect(view.result.current.left.memberPanelProps.members.map((m) => m.userId)).toEqual(["u_alice"])
    })

    // Step 2: In right Composer, search for "Rob" (Robert -> server nickname "BobbyNick")
    act(() => {
      view.result.current.right.composerMentionCandidates?.search?.("Rob")
    })
    await waitFor(() => {
      expect(view.result.current.right.composerMembers.map((m) => ({ userId: m.userId, name: m.name }))).toEqual([
        { userId: "u_bob", name: "BobbyNick" },
      ])
    })

    // Step 3: Left filter stays active on Alice, left Composer stays unfiltered,
    // and resolveUserName in both panes continues resolving every member's name (including BobbyNick & Alice & HelperBot)
    expect(view.result.current.left.memberPanelProps.members.map((m) => m.userId)).toEqual(["u_alice"])
    expect(view.result.current.left.composerMembers.map((m) => m.userId)).toEqual(["u_alice", "u_bob", "u_bot"])
    expect(view.result.current.left.resolveUserName("u_bob")).toBe("BobbyNick")
    expect(view.result.current.right.resolveUserName("u_bob")).toBe("BobbyNick")
    expect(view.result.current.right.resolveUserName("u_alice")).toBe("Alice")
    expect(view.result.current.right.resolveUserName("u_bot")).toBe("HelperBot")

    // Verify MemberList renders the Bot badge for server members
    const listView = render(
      <MemberList members={view.result.current.left.composerMembers} scopeId="srv_split_badge" />,
      { wrapper },
    )
    expect(listView.getByText("Bot")).toBeInTheDocument()
    expect(listView.getByText("BobbyNick")).toBeInTheDocument()
    listView.unmount()
    view.unmount()
  })

  it("preserves server nickname and Bot badge in private channel panelMembers and composerMembers", async () => {
    const owner = await createCommunityQueryOwner("u_viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const serverId = "srv_priv"
    const channelId = "ch_priv"
    await writeCommunityCollectionRows(owner.registry, "profiles", [
      profileSchema.parse({ id: "u_viewer", name: "Viewer", discriminator: "0001", avatar: "V", avatarVersion: 1, kind: "human" }),
      profileSchema.parse({ id: "u_bob", name: "Robert", discriminator: "0002", avatar: "R", avatarVersion: 1, kind: "human" }),
      profileSchema.parse({ id: "u_bot", name: "HelperBot", discriminator: "0003", avatar: "H", avatarVersion: 1, kind: "bot" }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(owner.registry, "serverMemberships", [
      serverMembershipSchema.parse({ id: serverMembershipKey(serverId, "u_viewer"), memberId: "mem_viewer", serverId, userId: "u_viewer", role: "owner", viewer: true }),
      serverMembershipSchema.parse({ id: serverMembershipKey(serverId, "u_bob"), memberId: "mem_bob", serverId, userId: "u_bob", role: "member", nickname: "BobbyNick", viewer: false }),
      serverMembershipSchema.parse({ id: serverMembershipKey(serverId, "u_bot"), memberId: "mem_bot", serverId, userId: "u_bot", role: "member", viewer: false }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(owner.registry, "channelMemberships", [
      canonicalChannelMembershipRow(channelId, "u_viewer", "access", { source: "explicit" }),
      canonicalChannelMembershipRow(channelId, "u_bob", "access", { source: "explicit" }),
      canonicalChannelMembershipRow(channelId, "u_bot", "access", { source: "explicit" }),
    ], (row) => row.id)

    owner.client.setQueryData(communityKeys.channelMembers(channelId, "access"), {
      serverId,
      relation: "access",
      creatorIds: ["u_viewer"],
      members: [
        { id: "mem_viewer", userId: "u_viewer" },
        { id: "mem_bob", userId: "u_bob" },
        { id: "mem_bot", userId: "u_bot", isBot: true },
      ],
      observed: true,
    })

    const wrapper = ({ children }: PropsWithChildren) => (
      <CommunityTestProvider client={owner.client} registry={owner.registry} userId="u_viewer" retainOwner>
        <CurrentUserProvider initialUser={VIEWER}>{children}</CurrentUserProvider>
      </CommunityTestProvider>
    )

    const view = renderHook(() => useChannelMemberViewModel({
      serverId,
      channelId,
      channelName: "secret",
      currentServer: { categories: [{ private: true, channels: [{ id: channelId, type: "text" }] }] },
      channelInServer: { creatorId: "u_viewer" },
      currentChannelMeta: { parentChannelId: null, name: "secret", creatorId: "u_viewer" },
      isChildChannel: false,
      isNotifyUnit: false,
      currentUser: VIEWER,
    }), { wrapper })

    await waitFor(() => {
      expect(view.result.current.memberPanelProps.members).toHaveLength(3)
      expect(view.result.current.composerMembers).toHaveLength(2)
    })

    expect(view.result.current.memberPanelProps.members.find((m) => m.userId === "u_bob")?.name).toBe("BobbyNick")
    expect(view.result.current.memberPanelProps.members.find((m) => m.userId === "u_bot")?.kind).toBe("bot")
    expect(view.result.current.composerMembers.find((m) => m.userId === "u_bob")?.name).toBe("BobbyNick")
    expect(view.result.current.composerMembers.find((m) => m.userId === "u_bot")?.kind).toBe("bot")
    view.unmount()
  })

  it("paginates >200 channel members and finds and adds addable member #205 via pagination and search", async () => {
    const owner = await createCommunityQueryOwner("u_viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const serverId = "srv_big"
    const channelId = "ch_big"
    await writeCommunityCollectionRows(owner.registry, "channels", [
      canonicalChannelRow({
        id: channelId,
        serverId,
        name: "big-private",
        type: "text",
        topic: "",
        position: 0,
        creatorId: "u_001",
        parentChannelId: null,
        parentMessageId: null,
        categoryId: "cat_priv",
        archived: false,
        messageCount: 0,
        createdAt: "2026-12-07T00:00:00.000Z",
        lastMessageAt: null,
      }),
    ], (row) => row.id)

    const makeChannelBatch = (start: number, end: number, hasMore: boolean) => {
      const ids = Array.from({ length: end - start + 1 }, (_, idx) => `u_${String(start + idx).padStart(3, "0")}`)
      return {
        contractVersion: BUSINESS_SCHEMA_VERSION,
        channelId,
        relation: "access" as const,
        members: ids.map((uid) => ({
          channelId,
          userId: uid,
          relation: "access" as const,
          source: "explicit" as const,
          isCreator: uid === "u_001",
          role: "member" as const,
          memberId: `mem_${uid}`,
        })),
        profiles: ids.map((uid) => ({
          id: uid,
          name: uid === "u_205" ? "Member205" : `User_${uid}`,
          discriminator: "0001",
          avatar: "U",
          avatarVersion: 1,
        })),
        page: { hasMore, nextCursor: hasMore ? ids.at(-1)! : null },
      }
    }

    const makeAddableBatch = (start: number, end: number, hasMore: boolean, search = false) => {
      const rows = Array.from({ length: end - start + 1 }, (_, idx) => {
        const num = start + idx
        const padded = String(num).padStart(3, "0")
        return {
          id: `mem_add_${padded}`,
          userId: `u_add_${padded}`,
          role: "member",
          avatarVersion: 1,
          name: num === 205 ? "Addable205" : `Candidate_${padded}`,
          discriminator: "0001",
          avatar: "C",
          status: "offline",
          sub: "",
        }
      })
      return serverMembersReadFixture(serverId, rows, {
        viewerId: "u_viewer",
        search,
        hasMore,
        ...(hasMore ? { cursor: `cursor_${end}` } : {}),
        limit: 200,
        total: 205,
      })
    }

    apiFetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url, "https://alook.test")
      if (parsed.pathname === `/api/community/channels/${channelId}/members`) {
        const q = parsed.searchParams.get("q")
        const cursor = parsed.searchParams.get("cursor")
        if (q === "Member205") return makeChannelBatch(205, 205, false)
        if (cursor === "u_200") return makeChannelBatch(201, 205, false)
        return makeChannelBatch(1, 200, true)
      }
      if (parsed.pathname === `/api/community/servers/${serverId}/members/search`) {
        return makeAddableBatch(205, 205, false, true)
      }
      if (parsed.pathname === `/api/community/servers/${serverId}/members`) {
        const cursor = parsed.searchParams.get("cursor")
        if (cursor === "cursor_200") return makeAddableBatch(201, 205, false)
        return makeAddableBatch(1, 200, true)
      }
      return {}
    })

    const wrapper = ({ children }: PropsWithChildren) => (
      <CommunityTestProvider client={owner.client} registry={owner.registry} userId="u_viewer" retainOwner>
        <CurrentUserProvider initialUser={VIEWER}>{children}</CurrentUserProvider>
      </CommunityTestProvider>
    )

    const onAddSpy = vi.fn().mockResolvedValue(undefined)
    function PickerHost() {
      const channel = useChannelMembers(channelId, true, serverId, "access")
      const addable = useAddableMembers(serverId, channelId, true)
      return (
        <div>
          <span data-testid="channel-count">{channel.members.length}</span>
          <span data-testid="channel-has-more">{String(channel.hasMore)}</span>
          <button type="button" data-testid="load-channel-page-2" onClick={channel.loadMore}>Load Channel Page 2</button>
          <AddMembersDialog
            scopeId="big-picker"
            title="Add members"
            subtitle="Add server members"
            candidates={addable.members.map((m) => ({ userId: m.userId, name: m.name, avatar: m.avatar }))}
            hasMore={addable.hasMore}
            loadingMore={addable.loadingMore}
            onLoadMore={addable.loadMore}
            onSearch={addable.searchMembers}
            queryState={{
              resolved: addable.data !== undefined,
              actionable: addable.observed,
              loading: addable.isLoading,
              error: addable.isError || addable.failed,
              retrying: addable.isFetching,
              retry: () => { void addable.refetch() },
            }}
            onAdd={onAddSpy}
            onClose={vi.fn()}
          />
        </div>
      )
    }

    const view = render(<PickerHost />, { wrapper })
    await waitFor(() => {
      expect(screen.getByTestId("channel-count")).toHaveTextContent("200")
      expect(screen.getByTestId("channel-has-more")).toHaveTextContent("true")
    })

    // Paginate channel members beyond 200 -> 205 members loaded cleanly
    fireEvent.click(screen.getByTestId("load-channel-page-2"))
    await waitFor(() => {
      expect(screen.getByTestId("channel-count")).toHaveTextContent("205")
      expect(screen.getByTestId("channel-has-more")).toHaveTextContent("false")
    })

    // Search AddMembersDialog for member #205 beyond page 1 and click Add
    const searchInput = screen.getByPlaceholderText("Search members")
    fireEvent.change(searchInput, { target: { value: "Addable205" } })
    await waitFor(() => {
      expect(screen.getByText("Addable205")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole("button", { name: "Add" }))
    await waitFor(() => {
      expect(onAddSpy).toHaveBeenCalledWith("u_add_205", expect.any(Function))
    })

    view.unmount()
  })
})
