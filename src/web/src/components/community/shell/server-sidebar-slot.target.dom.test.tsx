import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { serverDirectoryFixture, serverRailResponseFixture, channelResourceFixture, messageResourceFixture, serverResourceFixture, fullResourceBundleFixture } from "@/test/community-resource-fixtures"
import { IsRestoringProvider } from "@tanstack/react-query"
import { beforeEach, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { communityKeys } from "@/lib/query-keys"
import { captureCommunityLiveSnapshotToken, publishCommunityForumSidebar, publishCommunityLiveSnapshot } from "@/lib/community-db/sync"
import type { ForumSidebarThread } from "@/hooks/community/use-forum-sidebar-threads"
import {
  consumeVoluntaryLeave,
  createOwnerServerDeleteRouteToken,
} from "@/lib/community/channels/eject-server"
import { serversProjectedQueryFn } from "@/hooks/community/use-servers"
import { SERVER_ERROR_MAP } from "@/lib/community/servers/server-error-map"
import { ServerSidebarSlot } from "./server-sidebar-slot"

const mocks = vi.hoisted(() => ({ pathname: "/c/channels/source/channel", search: "settings=1", breakpoint: "desktop", replace: vi.fn(), members: vi.fn(), presence: vi.fn(), props: vi.fn(), load: vi.fn(), toast: vi.fn(), toastApiError: vi.fn() }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: mocks.replace }), usePathname: () => mocks.pathname, useSearchParams: () => new URLSearchParams(mocks.search) }))
vi.mock("sonner", () => ({ toast: (...args: unknown[]) => mocks.toast(...args) }))
vi.mock("@/lib/api/client", async original => ({
  ...await original<typeof import("@/lib/api/client")>(),
  apiFetch: mocks.load,
  toastApiError: (...args: unknown[]) => mocks.toastApiError(...args),
}))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => mocks.breakpoint, useIsMobile: () => mocks.breakpoint === "mobile" }))
vi.mock("@/hooks/community/use-server-members", () => ({ useServerMembers: (id: string | null) => { mocks.members(id); return { members: [] } } }))
vi.mock("@/hooks/community/use-server-panels", () => ({ usePresence: mocks.presence }))
vi.mock("@/components/community/channels/sidebar/channel-sidebar-tree-owner", () => ({ ChannelSidebarRevealBoundary: (props: { serverName: string; categories: Array<{ channels: Array<{ id: string; name: string }> }> }) => {
  mocks.props(props)
  return <aside><h1>{props.serverName}</h1><input aria-label="Sidebar state" />{props.categories.flatMap(category => category.channels).map(channel => <span key={channel.id}>{channel.name}</span>)}</aside>
} }))
vi.mock("../settings/server-settings", () => ({
  ServerSettings: (props: { section?: string }) => <div data-section={props.section}>Server settings</div>,
}))
beforeEach(() => { vi.clearAllMocks(); mocks.pathname = "/c/channels/source/channel"; mocks.search = "settings=1"; mocks.breakpoint = "desktop"; mocks.load.mockImplementation(() => new Promise(() => {})) })

it("uses the canonical target sidebar before commit, retaining its node while deferred side effects gain the real route", async () => {
  const { client, registry } = await createCommunityQueryOwner()
  const server = { id: "target", name: "Target server", discriminator: "0001", description: "", icon: null, ownerId: "viewer" }
  const proof = { kind: "structural" as const, token: captureCommunityLiveSnapshotToken(client), signal: undefined }
  await publishCommunityLiveSnapshot(client, { snapshot: { kind: "servers", data: serverRailResponseFixture({ servers: [{ ...server, initial: "T", active: false, unread: false, mentions: 0, isOwner: true, role: "owner", memberId: "membership" }] }, "viewer") }, proof })
  await publishCommunityLiveSnapshot(client, { snapshot: { kind: "server-detail", data: serverDirectoryFixture({ ...server, categories: [{ id: "category", name: "Main", private: false, channels: [{ id: "channel", name: "Target channel", active: false, unread: false, muted: false, type: "text" }] }] }) }, proof })
  client.setQueryData(communityKeys.servers(), [server.id])
  const sourceToken = createOwnerServerDeleteRouteToken(client)
  const targetToken = createOwnerServerDeleteRouteToken(client)
  const node = (committed: boolean) => <CommunityTestProvider client={client} registry={registry}>
    <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", avatar: "V", email: "viewer@example.test" }}>
      <IsRestoringProvider value>
        <CommunityRouteContext value={{ frame: { ...normalizeCommunityHref(mocks.pathname), revision: committed ? 2 : 1 }, navigation: { captureIntent: () => () => true, navigationPending: !committed, pendingHref: committed ? null : "/c/channels/target?settings=1" }, ownerDeleteRouteScope: { serverId: committed ? "target" : "source", token: committed ? targetToken : sourceToken } } as never}>
          <ServerSidebarSlot serverId="target" href="/c/channels/target?settings=1" routeCommitted={committed} />
        </CommunityRouteContext>
      </IsRestoringProvider>
    </CurrentUserProvider>
  </CommunityTestProvider>
  const view = render(node(false))
  expect(view.getByText("Target server")).toBeVisible()
  expect(view.getByText("Target channel")).toBeVisible()
  const input = view.getByRole("textbox") as HTMLInputElement
  input.value = "Target state"
  expect(mocks.members).not.toHaveBeenCalled()
  expect(mocks.presence).toHaveBeenLastCalledWith(null)
  expect(mocks.props).toHaveBeenLastCalledWith(expect.objectContaining({ onCreateChannel: undefined, onOpenSettings: undefined }))
  expect(view.queryByText("Server settings")).toBeNull()
  expect(mocks.replace).not.toHaveBeenCalled()
  expect(mocks.load).not.toHaveBeenCalled()
  mocks.pathname = "/c/channels/target"
  view.rerender(node(true))
  expect(view.getByRole("textbox")).toBe(input)
  expect(input).toHaveValue("Target state")
  expect(mocks.members).not.toHaveBeenCalled()
  expect(mocks.presence).toHaveBeenLastCalledWith("target")
})

it.each(["primary", "forum"])("ends a failed cold %s read with retry", async kind => {
  const { client, registry } = await createCommunityQueryOwner()
  const server = { id: "target", name: "Target server", discriminator: "0001", description: "", icon: null, ownerId: "viewer" }
  await publishCommunityLiveSnapshot(client, {
    snapshot: { kind: "servers", data: serverRailResponseFixture({ servers: [{ ...server, initial: "T", active: false, unread: false, mentions: 0 }] }, "viewer") },
    proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(client), signal: undefined },
  })
  client.setQueryData(communityKeys.servers(), [server.id])
  let fail = true
  mocks.load.mockImplementation((url: string) => {
    if (url === "/api/community/servers/target/categories") {
      return kind === "primary" && fail ? Promise.reject(new Error("Temporary read failure")) : Promise.resolve({ categories: [] })
    }
    if (url === "/api/community/servers/target/channels") return Promise.resolve({ channels: kind === "forum" ? [channelResourceFixture({ id: "forum", serverId: "target", name: "Forum", type: "forum" })] : [] })
    if (url.startsWith("/api/community/servers/target/channels?")) {
      return kind === "forum" && fail ? Promise.reject(new Error("Forum unavailable")) : Promise.resolve({ schemaVersion: BUSINESS_SCHEMA_VERSION, serverId: "target", channels: [], canonicalChannels: [], retainedChannel: null, retainedDisposition: null, serverNow: new Date().toISOString(), resources: fullResourceBundleFixture("viewer", [serverResourceFixture({ id: "target", name: "Target server", ownerId: "viewer" })], kind === "forum" ? [channelResourceFixture({ id: "forum", serverId: "target", name: "Forum", type: "forum" })] : []) })
    }
    return new Promise(() => {})
  })
  mocks.pathname = "/c/channels/target"
  const token = createOwnerServerDeleteRouteToken(client)
  const view = render(<CommunityTestProvider client={client} registry={registry}>
    <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", avatar: "V", email: "viewer@example.test" }}>
      <CommunityRouteContext value={{ frame: { ...normalizeCommunityHref(mocks.pathname), revision: 0 }, navigation: { captureIntent: () => () => true, navigationPending: false, pendingHref: null }, ownerDeleteRouteScope: { serverId: "target", token } } as never}>
        <ServerSidebarSlot serverId="target" />
      </CommunityRouteContext>
    </CurrentUserProvider>
  </CommunityTestProvider>)
  expect(await view.findByRole("alert")).toHaveTextContent(kind === "primary" ? "Couldn't load server channels." : "Couldn't load threads.")
  expect(view.queryByText("Target server")).toBeNull()
  expect(view.getByRole("button", { name: "Retry" })).toBeEnabled()
  fail = false
  fireEvent.click(view.getByRole("button", { name: "Retry" }))
  await waitFor(() => expect(view.queryByRole("alert")).toBeNull())
  expect(view.getByText("Target server")).toBeVisible()
  expect(mocks.load.mock.calls.filter(([path]) => path === "/api/community/servers/target/categories")).toHaveLength(kind === "primary" ? 2 : 1)
  await waitFor(() => expect(mocks.props).toHaveBeenLastCalledWith(expect.objectContaining({ categories: kind === "primary" ? [] : expect.arrayContaining([expect.objectContaining({ channels: [expect.objectContaining({ id: "forum" })] })]), primaryReady: true, forumProjectionMissing: false })))
})


it.each([
  { marker: "settings", role: "owner", order: "detail-first" }, { marker: "invite", role: "owner", order: "detail-first" },
  { marker: "settings", role: "member", order: "detail-first" },
  { marker: "settings", role: "owner", order: "owner-first" }, { marker: "invite", role: "owner", order: "owner-first" },
])("preserves a mobile first $marker intent through $role qualification with $order", async ({ marker, role, order }) => {
  const { client, registry } = await createCommunityQueryOwner()
  const server = { id: "target", name: "Target server", discriminator: "0001", description: "", icon: null, ownerId: "viewer" }
  mocks.pathname = "/c/channels/target"
  mocks.search = `${marker}=1&keep=${marker}`
  mocks.breakpoint = "mobile"
  const token = createOwnerServerDeleteRouteToken(client)
  const node = (committed = true) => <CommunityTestProvider client={client} registry={registry}>
    <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", avatar: "V", email: "viewer@example.test" }}>
      <IsRestoringProvider value>
        <CommunityRouteContext value={{ frame: { ...normalizeCommunityHref(mocks.pathname), revision: 1 }, navigation: { captureIntent: () => () => true, navigationPending: !committed, pendingHref: null }, ownerDeleteRouteScope: { serverId: "target", token } } as never}>
          <ServerSidebarSlot serverId="target" routeCommitted={committed} />
        </CommunityRouteContext>
      </IsRestoringProvider>
    </CurrentUserProvider>
  </CommunityTestProvider>
  const view = render(node())
  await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith(`/c/channels/target?keep=${marker}`))
  mocks.search = `keep=${marker}`
  view.rerender(node())
  const qualify = async () => {
    mocks.load.mockResolvedValueOnce(serverRailResponseFixture({ servers: [{ ...server, role, isOwner: role === "owner", memberId: "membership" }] }, "viewer"))
    await act(async () => { await client.query({ queryKey: communityKeys.servers(), queryFn: serversProjectedQueryFn(client), staleTime: 0 }) })
  }
  if (order === "owner-first") {
    await qualify()
    await waitFor(() => expect(mocks.props).toHaveBeenLastCalledWith(expect.objectContaining({ onOpenSettings: expect.any(Function) })))
    expect(view.queryByText("Server settings")).toBeNull()
  }
  await act(async () => { await publishCommunityLiveSnapshot(client, { snapshot: { kind: "server-detail", data: serverDirectoryFixture({ ...server, categories: [] }) }, proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(client), signal: undefined } }) })
  view.rerender(node())
  await waitFor(() => expect(mocks.props).toHaveBeenLastCalledWith(expect.objectContaining({ serverName: "Target server", primaryReady: true })))
  if (order === "detail-first") {
    expect(mocks.props).toHaveBeenLastCalledWith(expect.objectContaining({ onOpenSettings: undefined }))
    expect(view.queryByText("Server settings")).toBeNull()
    await qualify()
  }
  view.rerender(node())
  if (role === "member") {
    expect(await view.findByText("Server settings")).toBeVisible()
    expect(mocks.members).toHaveBeenLastCalledWith(null)
    return
  }
  if (marker === "settings") expect(await view.findByText("Server settings")).toBeVisible()
  else await waitFor(() => expect(mocks.props).toHaveBeenLastCalledWith(expect.objectContaining({ invitePopoverOpen: true, onInvitePopoverOpenChange: expect.any(Function) })))
  view.rerender(node(false))
  await waitFor(() => {
    if (marker === "settings") expect(view.queryByText("Server settings")).toBeNull()
    else expect(mocks.props).toHaveBeenLastCalledWith(expect.objectContaining({ invitePopoverOpen: false }))
  })
  view.rerender(node())
  expect(view.queryByText("Server settings")).toBeNull()
  expect(mocks.props).toHaveBeenLastCalledWith(expect.objectContaining({ invitePopoverOpen: false }))
})

it("guards header leave navigation when user navigates away in flight and rolls back voluntary leave on error", async () => {
  const { client, registry } = await createCommunityQueryOwner()
  const target = { id: "target", name: "Target server", discriminator: "0001", description: "", icon: null, ownerId: "other-owner" }
  const survivor = { id: "survivor", name: "Survivor server", discriminator: "0002", description: "", icon: null, ownerId: "viewer" }
  let pendingLeave: { resolve: () => void; reject: (err: Error) => void } | null = null
  mocks.load.mockImplementation((url: string, opts?: { method?: string }) => {
    if (url === "/api/community/servers/target/leave" && opts?.method === "POST") {
      return new Promise<void>((resolve, reject) => {
        pendingLeave = { resolve, reject }
      })
    }
    if (url === "/api/community/servers/target/categories") return Promise.resolve({ categories: [] })
    if (url === "/api/community/servers/target/channels") return Promise.resolve({ channels: [] })
    if (url === "/api/community/servers") {
      return Promise.resolve(serverRailResponseFixture({
        servers: [
          { ...target, initial: "T", active: false, unread: false, mentions: 0, isOwner: false, role: "member", memberId: "m_target" },
          { ...survivor, initial: "S", active: false, unread: false, mentions: 0, isOwner: true, role: "owner", memberId: "m_survivor" },
        ],
      }, "viewer"))
    }
    return new Promise(() => {})
  })
  await act(async () => {
    await client.query({ queryKey: communityKeys.servers(), queryFn: serversProjectedQueryFn(client), staleTime: 0 })
  })
  const proof = { kind: "structural" as const, token: captureCommunityLiveSnapshotToken(client), signal: undefined }
  await publishCommunityLiveSnapshot(client, {
    snapshot: { kind: "server-detail", data: serverDirectoryFixture({ ...target, categories: [] }) },
    proof,
  })
  mocks.pathname = "/c/channels/target"
  mocks.search = ""

  const token = createOwnerServerDeleteRouteToken(client)
  let intentAlive = true
  let navState = {
    captureIntent: () => () => intentAlive,
    navigationPending: false,
    pendingHref: null as string | null,
    publishedHref: "/c/channels/target",
  }
  const renderSlot = () => (
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", avatar: "V", email: "viewer@example.test" }}>
        <CommunityRouteContext value={{
          frame: { ...normalizeCommunityHref(mocks.pathname), revision: 1 },
          navigation: navState,
          ownerDeleteRouteScope: { serverId: "target", token },
        } as never}>
          <ServerSidebarSlot serverId="target" href="/c/channels/target" routeCommitted />
        </CommunityRouteContext>
      </CurrentUserProvider>
    </CommunityTestProvider>
  )

  const view = render(renderSlot())
  const latestLeave = () => (mocks.props.mock.lastCall?.[0] as { onLeaveServer?: () => void })?.onLeaveServer
  await waitFor(() => expect(typeof latestLeave()).toBe("function"))

  // Case 1: Leave fails -> rolls back voluntary-leave marker and passes stale-intent guard to toastApiError.
  intentAlive = false
  pendingLeave = null
  act(() => { latestLeave()!() })
  await waitFor(() => expect(pendingLeave).not.toBeNull())
  await act(async () => { pendingLeave!.reject(new Error("boom")) })
  await waitFor(() => expect(mocks.toastApiError).toHaveBeenCalledTimes(1))
  expect(consumeVoluntaryLeave(client, "target")).toBe(false)
  const toastOpts = mocks.toastApiError.mock.calls[0]![2] as {
    assertActive: () => void
    map: unknown
  }
  expect(toastOpts.map).toBe(SERVER_ERROR_MAP)
  expect(() => toastOpts.assertActive()).toThrow(/Retired leave intent/)
  expect(mocks.replace).not.toHaveBeenCalled()

  // Case 2: User navigates away to another server while leave is in flight -> onSuccess must NOT yank navigation or toast.
  mocks.toast.mockClear()
  mocks.replace.mockClear()
  intentAlive = true
  pendingLeave = null
  act(() => { latestLeave()!() })
  await waitFor(() => expect(pendingLeave).not.toBeNull())
  intentAlive = false
  navState = {
    ...navState,
    navigationPending: true,
    pendingHref: "/c/channels/survivor",
  }
  view.rerender(renderSlot())
  await act(async () => { pendingLeave!.resolve() })
  expect(mocks.replace).not.toHaveBeenCalled()
  expect(mocks.toast).not.toHaveBeenCalled()

  // Case 3: User stays on the server -> onSuccess toasts and navigates to the survivor server.
  // Re-seed target membership because Case 2's leave mutation evicted it from the local store.
  await act(async () => {
    await client.query({ queryKey: communityKeys.servers(), queryFn: serversProjectedQueryFn(client), staleTime: 0 })
  })
  intentAlive = true
  pendingLeave = null
  navState = {
    captureIntent: () => () => intentAlive,
    navigationPending: false,
    pendingHref: null,
    publishedHref: "/c/channels/target",
  }
  view.rerender(renderSlot())
  await waitFor(() => expect(typeof latestLeave()).toBe("function"))
  act(() => { latestLeave()!() })
  await waitFor(() => expect(pendingLeave).not.toBeNull())
  await act(async () => { pendingLeave!.resolve() })
  await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("/c/channels/survivor"))
  expect(mocks.toast).toHaveBeenCalledWith("Left server")
})

it("leaves active, inactive, pinned-only, and failing sidebar threads with guarded parent-route fallback", async () => {
  const { client, registry } = await createCommunityQueryOwner()
  const server = { id: "target", name: "Target server", discriminator: "0001", description: "", icon: null, ownerId: "viewer" }
  const now = new Date().toISOString()
  const forumParent = channelResourceFixture({ id: "forum_1", serverId: "target", name: "Ideas", type: "forum" })
  const textParent = channelResourceFixture({ id: "text_1", serverId: "target", name: "general", type: "text" })
  const activePost = channelResourceFixture({ id: "post_active", serverId: "target", type: "thread", name: "Active post", parentChannelId: "forum_1", parentMessageId: "op_1", lastMessageAt: now })
  const inactiveThread = channelResourceFixture({ id: "thread_other", serverId: "target", type: "thread", name: "Other thread", parentChannelId: "text_1", parentMessageId: "op_2", lastMessageAt: now })
  const pinnedOnlyPost = channelResourceFixture({ id: "post_pin_only", serverId: "target", type: "thread", name: "Pinned only", parentChannelId: "forum_1", parentMessageId: "op_3", lastMessageAt: now })
  const openers = [
    messageResourceFixture({ id: "op_1", channelId: "forum_1", authorId: "viewer", content: "Active post" }),
    messageResourceFixture({ id: "op_2", channelId: "text_1", authorId: "viewer", content: "Other thread" }),
    messageResourceFixture({ id: "op_3", channelId: "forum_1", authorId: "other", content: "Pinned only" }),
  ]

  let pendingRequest: { resolve: (value?: unknown) => void; reject: (err: Error) => void } | null = null
  const deleteCalls: Array<{ url: string; method?: string }> = []
  mocks.load.mockImplementation((url: string, opts?: { method?: string }) => {
    if (opts?.method === "DELETE") {
      deleteCalls.push({ url, method: opts.method })
      return new Promise((resolve, reject) => {
        pendingRequest = { resolve, reject }
      })
    }
    return new Promise(() => {})
  })

  const proof = { kind: "structural" as const, token: captureCommunityLiveSnapshotToken(client), signal: undefined }
  await publishCommunityLiveSnapshot(client, {
    snapshot: { kind: "servers", data: serverRailResponseFixture({ servers: [{ ...server, initial: "T", active: false, unread: false, mentions: 0, isOwner: true, role: "owner", memberId: "m_target" }] }, "viewer") },
    proof,
  })
  await publishCommunityLiveSnapshot(client, {
    snapshot: { kind: "server-detail", data: serverDirectoryFixture({ ...server, categories: [{ id: "cat_1", name: "Main", private: false, channels: [
      { id: "forum_1", name: "Ideas", active: false, unread: false, muted: false, type: "forum" },
      { id: "text_1", name: "general", active: false, unread: false, muted: false, type: "text" },
    ] }] }) },
    proof,
  })
  const baseBundle = fullResourceBundleFixture("viewer", [serverResourceFixture({ id: "target", name: "Target server", ownerId: "viewer" })], [forumParent, textParent, activePost, inactiveThread, pinnedOnlyPost], openers)
  await publishCommunityForumSidebar(client, {
    serverId: "target",
    resources: {
      ...baseBundle,
      memberships: baseBundle.memberships.filter(
        (m) => !(m.channelId === "post_pin_only" && m.relation === "notify"),
      ),
    },
    channels: [
      { ...activePost, activityAt: now, unread: false, participating: true, pinnedAt: null },
      { ...inactiveThread, activityAt: now, unread: false, participating: true, pinnedAt: null },
      { ...pinnedOnlyPost, activityAt: now, unread: false, participating: false, pinnedAt: now },
    ],
    openers,
    proof: { token: captureCommunityLiveSnapshotToken(client) },
  })
  client.setQueryData(communityKeys.servers(), [server.id])
  mocks.pathname = "/c/channels/target/post_active"
  mocks.search = ""

  const token = createOwnerServerDeleteRouteToken(client)
  let intentAlive = true
  let navState = {
    captureIntent: () => () => intentAlive,
    navigationPending: false,
    pendingHref: null as string | null,
    publishedHref: "/c/channels/target/post_active",
  }
  const renderSlot = () => (
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", avatar: "V", email: "viewer@example.test" }}>
        <CommunityRouteContext value={{
          frame: { ...normalizeCommunityHref(mocks.pathname), revision: 1 },
          navigation: navState,
          ownerDeleteRouteScope: { serverId: "target", token },
        } as never}>
          <ServerSidebarSlot serverId="target" href={mocks.pathname} routeCommitted />
        </CommunityRouteContext>
      </CurrentUserProvider>
    </CommunityTestProvider>
  )

  const view = render(renderSlot())
  const latestLeaveThread = () => (mocks.props.mock.lastCall?.[0] as { onLeaveThread?: (thread: ForumSidebarThread) => void })?.onLeaveThread
  await waitFor(() => expect(typeof latestLeaveThread()).toBe("function"))

  const makeRow = (id: string, parentChannelId: string, pinnedAt: string | null = null): ForumSidebarThread => ({
    id, parentChannelId, parentMessageId: "op_1", title: id, activityAt: now, expiresAt: now, pinnedAt, unread: false,
  })

  // 1. Leaving an inactive thread does NOT navigate away from the currently active post.
  pendingRequest = null
  act(() => { latestLeaveThread()!(makeRow("thread_other", "text_1")) })
  await waitFor(() => expect(pendingRequest).not.toBeNull())
  expect(deleteCalls.at(-1)).toEqual({ url: "/api/community/channels/thread_other/participants/viewer", method: "DELETE" })
  await act(async () => { pendingRequest!.resolve(undefined) })
  expect(mocks.replace).not.toHaveBeenCalled()

  // 2. Leaving a pinned-only (non-participating) post calls DELETE /pin instead of /participants.
  pendingRequest = null
  act(() => { latestLeaveThread()!(makeRow("post_pin_only", "forum_1", now)) })
  await waitFor(() => expect(pendingRequest).not.toBeNull())
  expect(deleteCalls.at(-1)).toEqual({ url: "/api/community/users/me/threads/post_pin_only/pin", method: "DELETE" })
  await act(async () => { pendingRequest!.resolve({ channelId: "post_pin_only", pinnedAt: null }) })
  expect(mocks.replace).not.toHaveBeenCalled()

  // 3. Failing active thread leave calls toastApiError and does NOT navigate.
  pendingRequest = null
  act(() => { latestLeaveThread()!(makeRow("post_active", "forum_1")) })
  await waitFor(() => expect(pendingRequest).not.toBeNull())
  await act(async () => { pendingRequest!.reject(new Error("boom")) })
  await waitFor(() => expect(mocks.toastApiError).toHaveBeenCalledTimes(1))
  expect(mocks.replace).not.toHaveBeenCalled()

  // 4. Leaving active thread then switching routes in flight does NOT yank navigation back.
  pendingRequest = null
  act(() => { latestLeaveThread()!(makeRow("post_active", "forum_1")) })
  await waitFor(() => expect(pendingRequest).not.toBeNull())
  intentAlive = false
  mocks.pathname = "/c/channels/target/text_1"
  navState = { ...navState, publishedHref: "/c/channels/target/text_1" }
  view.rerender(renderSlot())
  await act(async () => { pendingRequest!.resolve(undefined) })
  expect(mocks.replace).not.toHaveBeenCalled()

  // 5. Leaving the active thread while staying on it replaces route to its parent channel.
  intentAlive = true
  mocks.pathname = "/c/channels/target/post_active"
  navState = { captureIntent: () => () => intentAlive, navigationPending: false, pendingHref: null, publishedHref: "/c/channels/target/post_active" }
  view.rerender(renderSlot())
  pendingRequest = null
  act(() => { latestLeaveThread()!(makeRow("post_active", "forum_1")) })
  await waitFor(() => expect(pendingRequest).not.toBeNull())
  await act(async () => { pendingRequest!.resolve(undefined) })
  await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("/c/channels/target/forum_1"))
})

it("gates forum-counts when a server has no forum channels and defers non-forum boot fetches past initial paint", async () => {
  const { client, registry } = await createCommunityQueryOwner()
  const server = {
    id: "target",
    name: "Target server",
    discriminator: "0001",
    description: "",
    icon: null,
    ownerId: "viewer",
  }
  const serverResource = serverResourceFixture({ id: "target", name: "Target server", ownerId: "viewer" })
  const textChannel = channelResourceFixture({ id: "text_1", serverId: "target", name: "general", type: "text" })
  const forumChannel = channelResourceFixture({ id: "forum_1", serverId: "target", name: "Ideas", type: "forum" })
  const forumCountUrls: string[] = []
  mocks.load.mockImplementation((url: string) => {
    if (url === "/api/community/servers/target/forum-counts") {
      forumCountUrls.push(url)
      return Promise.resolve({ serverId: "target", counts: { forum_1: 3 } })
    }
    if (url === "/api/community/servers/target/categories") return Promise.resolve({ categories: [] })
    if (url === "/api/community/servers/target/channels") return Promise.resolve({ channels: [textChannel] })
    if (url.startsWith("/api/community/servers/target/channels?")) {
      return Promise.resolve({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        serverId: "target",
        channels: [],
        canonicalChannels: [],
        retainedChannel: null,
        retainedDisposition: null,
        serverNow: new Date().toISOString(),
        resources: fullResourceBundleFixture("viewer", [serverResource], [textChannel]),
      })
    }
    return new Promise(() => {})
  })
  const proof = { kind: "structural" as const, token: captureCommunityLiveSnapshotToken(client), signal: undefined }
  await publishCommunityLiveSnapshot(client, {
    snapshot: {
      kind: "servers",
      data: serverRailResponseFixture(
        { servers: [{ ...server, initial: "T", active: false, unread: false, mentions: 0 }] },
        "viewer",
      ),
    },
    proof,
  })
  await publishCommunityLiveSnapshot(client, {
    snapshot: {
      kind: "server-detail",
      data: serverDirectoryFixture({
        ...server,
        categories: [{
          id: "cat_1",
          name: "Main",
          private: false,
          channels: [{ id: "text_1", name: "general", active: true, unread: false, muted: false, type: "text" }],
        }],
      }),
    },
    proof,
  })
  await publishCommunityForumSidebar(client, {
    serverId: "target",
    resources: fullResourceBundleFixture("viewer", [serverResource], [textChannel]),
    channels: [],
    openers: [],
    proof: { token: captureCommunityLiveSnapshotToken(client) },
  })
  mocks.pathname = "/c/channels/target/text_1"
  mocks.search = ""
  const token = createOwnerServerDeleteRouteToken(client)
  const renderSlot = (href: string) => (
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", avatar: "V", email: "viewer@example.test" }}>
        <CommunityRouteContext value={{
          frame: { ...normalizeCommunityHref(href), revision: 1 },
          navigation: { captureIntent: () => () => true, navigationPending: false, pendingHref: null },
          ownerDeleteRouteScope: { serverId: "target", token },
        } as never}>
          <ServerSidebarSlot serverId="target" href={href} routeCommitted />
        </CommunityRouteContext>
      </CurrentUserProvider>
    </CommunityTestProvider>
  )

  // 1. Server with 0 forum channels NEVER fetches /forum-counts even after deferral window elapses
  const view = render(renderSlot("/c/channels/target/text_1"))
  await act(async () => { await new Promise((r) => setTimeout(r, 420)) })
  expect(forumCountUrls).toHaveLength(0)

  // 2. Server with a forum channel viewed directly on /forum_1 fetches /forum-counts immediately
  await act(async () => {
    await publishCommunityLiveSnapshot(client, {
      snapshot: {
        kind: "server-detail",
        data: serverDirectoryFixture({
          ...server,
          categories: [{
            id: "cat_1",
            name: "Main",
            private: false,
            channels: [
              { id: "text_1", name: "general", active: false, unread: false, muted: false, type: "text" },
              { id: "forum_1", name: "Ideas", active: true, unread: false, muted: false, type: "forum" },
            ],
          }],
        }),
      },
      proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(client), signal: undefined },
    })
    await publishCommunityForumSidebar(client, {
      serverId: "target",
      resources: fullResourceBundleFixture("viewer", [serverResource], [textChannel, forumChannel]),
      channels: [],
      openers: [],
      proof: { token: captureCommunityLiveSnapshotToken(client) },
    })
  })
  mocks.pathname = "/c/channels/target/forum_1"
  view.rerender(renderSlot("/c/channels/target/forum_1"))
  await waitFor(() => expect(forumCountUrls).toHaveLength(1))
  view.unmount()
})

it("honors ?section= with ?settings=1 and strips both params on cleanup", async () => {
  const { client, registry } = await createCommunityQueryOwner()
  const server = {
    id: "target",
    name: "Target server",
    discriminator: "0001",
    description: "",
    icon: null,
    ownerId: "viewer",
  }
  const proof = { kind: "structural" as const, token: captureCommunityLiveSnapshotToken(client), signal: undefined }
  await publishCommunityLiveSnapshot(client, {
    snapshot: {
      kind: "servers",
      data: serverRailResponseFixture({
        servers: [{
          ...server, initial: "T", active: false, unread: false, mentions: 0,
          isOwner: true, role: "owner", memberId: "membership",
        }],
      }, "viewer"),
    },
    proof,
  })
  await publishCommunityLiveSnapshot(client, {
    snapshot: {
      kind: "server-detail",
      data: serverDirectoryFixture({
        ...server,
        categories: [{
          id: "cat_1", name: "Main", private: false,
          channels: [{ id: "ch_1", name: "general", active: false, unread: false, muted: false, type: "text" }],
        }],
      }),
    },
    proof,
  })
  client.setQueryData(communityKeys.servers(), [server.id])
  mocks.pathname = "/c/channels/target/ch_1"
  mocks.search = "settings=1&section=appearance"
  const token = createOwnerServerDeleteRouteToken(client)

  const view = render(
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", avatar: "V", email: "viewer@example.test" }}>
        <IsRestoringProvider value>
          <CommunityRouteContext value={{
            frame: { ...normalizeCommunityHref("/c/channels/target/ch_1?settings=1&section=appearance"), revision: 1 },
            navigation: { captureIntent: () => () => true, navigationPending: false, pendingHref: null },
            ownerDeleteRouteScope: { serverId: "target", token },
          } as never}>
            <ServerSidebarSlot
              serverId="target"
              href="/c/channels/target/ch_1?settings=1&section=appearance"
              routeCommitted
            />
          </CommunityRouteContext>
        </IsRestoringProvider>
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )

  mocks.load.mockResolvedValueOnce(
    serverRailResponseFixture({
      servers: [{ ...server, role: "owner", isOwner: true, memberId: "membership" }],
    }, "viewer"),
  )
  await act(async () => {
    await client.query({ queryKey: communityKeys.servers(), queryFn: serversProjectedQueryFn(client), staleTime: 0 })
  })

  const dialog = await view.findByText("Server settings")
  expect(dialog.getAttribute("data-section")).toBe("appearance")
  await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("/c/channels/target/ch_1"))
  view.unmount()
})
