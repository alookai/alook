import { DesktopSlotContext, DesktopTabsActionsContext, type DesktopTabNavigationBridge } from "@/contexts/community/desktop-tabs"
import { MarkdownBlockquote } from "./message-markdown-blocks"
import React from "react"
import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { canonicalChannelRow } from "@/lib/community-db/schema"
import { captureCommunityLiveSnapshotToken, projectCommunityWsEventToDb, publishCommunityMessages } from "@/lib/community-db/sync"
import { retireCommunityAccount } from "@/lib/community/account-cache-lifecycle"
import { readChannelRefPointers } from "@/lib/community/messages/channel-ref-pointers"
import { channelResourceFixture, messageResourceFixture, profileResourceFixture, serverResourceFixture } from "@/test/community-resource-fixtures"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { reconcileCommunityServerRail } from "@/lib/community/ws/server-rail-reconciliation"
import { runCommunityWsProjectionTransaction } from "@/lib/community/ws/projection-transaction"
import { invalidateChannelRefDirectory } from "@/lib/community/ws/invalidation-projections"
import { shouldPersistQueryKey } from "@/lib/query-persister"
import { communityKeys } from "@/lib/query-keys"
import { ApiError } from "@/lib/errors"
import { ChannelRefPill } from "./channel-ref-pill"
import { MessagePaneNavigationProvider } from "../message-pane-navigation"

const m = vi.hoisted(() => ({ navigate: vi.fn(), jump: vi.fn(), context: vi.fn(), api: vi.fn() }))
vi.mock("@/lib/api/client", () => ({ apiFetch: m.api }))
vi.mock("@/stores/community", () => ({
  useCommunityStore: (select: (state: { currentServerId: string | null }) => unknown) => select({ currentServerId: null }),
  useUiHandlers: () => ({ navigate: m.navigate, jumpToSeq: m.jump, openMessageContext: m.context }),
}))
const target = { server: { id: "s", name: "Alook" }, channel: { id: "post", name: "Archived post", parentChannelId: "forum" } }
const ref = "/Alook#5620/fix/#259#18"
function deferred() {
  let resolve!: (value: { target: typeof target }) => void
  const promise = new Promise<{ target: typeof target }>(done => { resolve = done })
  return { promise, resolve }
}
function mount(children: React.ReactNode = React.createElement(ChannelRefPill, null, ref), client = new QueryClient()) {
  const view = render(React.createElement(CommunityTestProvider, { client }, children))
  return { ...view, client }
}
beforeEach(() => { vi.resetAllMocks(); m.api.mockResolvedValue({ target }) })
describe("channel ref rendered navigation and query ownership", () => {
  it.each([false, true])("focused source link uses tab navigation for sent quote=%s", async quote => {
    const openInTab = vi.fn(() => true)
    const pill = React.createElement(ChannelRefPill, null, ref)
    const body = quote ? React.createElement(MarkdownBlockquote, null,
      React.createElement("p", null, pill), React.createElement("p", null, "Quoted code")) : pill
    mount(React.createElement(DesktopTabsActionsContext, { value: { openInTab } as unknown as DesktopTabNavigationBridge },
      React.createElement(DesktopSlotContext, { value: "focused" }, body)))
    fireEvent.click(quote ? await screen.findByTitle("Jump to Archived post #18") : await screen.findByRole("button", { name: /Archived post.*#18/ }))
    expect(openInTab).toHaveBeenCalledExactlyOnceWith("/c/channels/s/post?seq=18", { activate: true })
    expect(m.navigate).not.toHaveBeenCalled()
  })

  it("opens a numbered archived post from DM through page navigation with seq", async () => {
    mount()
    const button = await screen.findByRole("button", { name: /Archived post.*#18/ })
    expect(button).toHaveAttribute("data-canonical-text", ref)
    fireEvent.click(button)
    expect(m.navigate).toHaveBeenCalledExactlyOnceWith("s", "post", { seq: 18 })
    expect(m.jump).not.toHaveBeenCalled(); expect(m.context).not.toHaveBeenCalled()
    expect(m.api).toHaveBeenCalledOnce()
    const [path, options] = m.api.mock.calls[0]
    expect(new URL(path, "https://test.local").searchParams.get("ref")).toBe("/alook#5620/fix/#259")
    expect(options).toMatchObject({ authenticationAccount: "viewer", signal: expect.any(AbortSignal), assertActive: expect.any(Function) })
  })
  it("jumps in-place through pane-local navigation when clicking a #seq ref for the active channel", async () => {
    const jumpToSeq = vi.fn()
    mount(
      React.createElement(
        MessagePaneNavigationProvider,
        { channelId: "post", jumpToSeq },
        React.createElement(ChannelRefPill, null, ref),
      ),
    )
    const button = await screen.findByRole("button", { name: /Archived post.*#18/ })
    expect(button).toHaveAttribute("data-canonical-text", ref)
    fireEvent.click(button)
    expect(jumpToSeq).toHaveBeenCalledExactlyOnceWith(18)
    expect(m.navigate).not.toHaveBeenCalled()
    expect(m.jump).not.toHaveBeenCalled()
  })
  it("Enter and Space navigate with seq without global message jump/context handlers", async () => {
    mount()
    const button = await screen.findByRole("button", { name: /Archived post/ })
    const user = setupUser(); button.focus(); await user.keyboard("{Enter}"); await user.keyboard(" ")
    expect(m.navigate).toHaveBeenCalledTimes(2)
    expect(m.navigate).toHaveBeenLastCalledWith("s", "post", { seq: 18 })
    expect(m.jump).not.toHaveBeenCalled(); expect(m.context).not.toHaveBeenCalled()
  })
  it("shares one exact request for distinct message suffixes with an empty directory and no thread list", async () => {
    const held = deferred(); m.api.mockReturnValue(held.promise)
    mount(React.createElement(React.Fragment, null,
      React.createElement(ChannelRefPill, null, ref), React.createElement(ChannelRefPill, null, "/ALOOK#5620/fix/#259#27")))
    await waitFor(() => expect(m.api).toHaveBeenCalledOnce())
    const loadingPill = screen.getByText(ref).closest("[data-ref-state]")
    expect(loadingPill?.getAttribute("data-ref-state")).toBe("loading")
    expect(loadingPill?.getAttribute("data-canonical-text")).toBe(ref)
    expect(screen.queryByRole("button")).toBeNull()
    await act(async () => held.resolve({ target }))
    expect(await screen.findByRole("button", { name: /Archived post.*#18/ })).toBeTruthy()
    expect(screen.getByRole("button", { name: /Archived post.*#27/ })).toBeTruthy()
    expect(m.api).toHaveBeenCalledOnce()
  })
  it.each([[403, "forbidden"], [404, "missing"]] as const)("keeps raw syntax and has no parent fallback on %s", async (status, state) => {
    m.api.mockRejectedValue(new ApiError("unavailable", status)); mount()
    await waitFor(() => expect(screen.getByText(ref).closest("[data-ref-state]")?.getAttribute("data-ref-state")).toBe(state))
    expect(screen.queryByRole("button")).toBeNull(); expect(m.navigate).not.toHaveBeenCalled(); expect(m.api).toHaveBeenCalledOnce()
  })
  it("shows an ordinary failure separately and retries only on explicit activation", async () => {
    m.api.mockRejectedValueOnce(new ApiError("unavailable", 500)).mockResolvedValueOnce({ target }); mount()
    const retry = await screen.findByRole("button", { name: /Couldn’t load link/ })
    expect(retry.textContent).toBe(ref); expect(m.api).toHaveBeenCalledOnce()
    fireEvent.click(retry)
    expect(await screen.findByRole("button", { name: /Archived post/ })).toBeTruthy()
    expect(m.api).toHaveBeenCalledTimes(2); expect(m.navigate).not.toHaveBeenCalled()
  })
  it("rejects a stale click and late completion after a real parent access change", async () => {
    const { client } = mount()
    const button = await screen.findByRole("button", { name: /Archived post/ })
    const held = deferred(); m.api.mockReturnValue(held.promise)
    await act(async () => { getCommunityRuntime(client).ws.actions.revokeChannelAccess("s", "forum"); fireEvent.click(button) })
    expect(m.navigate).not.toHaveBeenCalled()
    await waitFor(() => expect(m.api).toHaveBeenCalledTimes(2))
    await act(async () => held.resolve({ target }))
    await waitFor(() => expect(screen.getByText(ref).closest("[data-ref-state]")?.getAttribute("data-ref-state")).toBe("forbidden"))
    expect(screen.queryByRole("button")).toBeNull()
  })
  it("does not show the old account result after owner retirement", async () => {
    const held = deferred(); m.api.mockReturnValue(held.promise); const { client } = mount()
    await waitFor(() => expect(m.api).toHaveBeenCalledOnce())
    const options = m.api.mock.calls[0][1]
    await act(async () => { retireCommunityAccount(getCommunityDbRegistry(client)!) })
    expect(options.signal.aborted).toBe(true)
    await act(async () => held.resolve({ target }))
    expect(screen.queryByRole("button")).toBeNull(); expect(m.navigate).not.toHaveBeenCalled()
    expect(() => options.assertActive()).toThrow(/Stale/)
  })
  it("cancels an abandoned target and ignores its late completion after the ref changes", async () => {
    const old = deferred(); m.api.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ target: { ...target, channel: { ...target.channel, id: "new", name: "New post" } } })
    const client = new QueryClient()
    const tree = (value: string) => React.createElement(CommunityTestProvider, { client }, React.createElement(ChannelRefPill, null, value))
    const view = render(tree(ref)); await waitFor(() => expect(m.api).toHaveBeenCalledOnce())
    const signal = m.api.mock.calls[0][1].signal as AbortSignal
    view.rerender(tree("/Alook#5620/fix/#260#11"))
    const button = await screen.findByRole("button", { name: /New post.*#11/ })
    expect(signal.aborted).toBe(true)
    await act(async () => old.resolve({ target })); fireEvent.click(button)
    expect(m.navigate).toHaveBeenCalledExactlyOnceWith("s", "new", { seq: 11 })
    expect(screen.queryByRole("button", { name: /Archived post/ })).toBeNull()
  })
  it("fences an in-flight result on existing directory invalidation and keeps navigation proofs off disk", async () => {
    const old = deferred(); m.api.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ target: { ...target, channel: { ...target.channel, name: "Renamed post" } } })
    const { client } = mount(); await waitFor(() => expect(m.api).toHaveBeenCalledOnce())
    const signal = m.api.mock.calls[0][1].signal as AbortSignal
    await act(async () => { runCommunityWsProjectionTransaction(client, projection => invalidateChannelRefDirectory(projection)) })
    const button = await screen.findByRole("button", { name: /Renamed post/ })
    expect(signal.aborted).toBe(true)
    await act(async () => old.resolve({ target })); fireEvent.click(button)
    expect(m.navigate).toHaveBeenCalledExactlyOnceWith("s", "post", { seq: 18 })
    expect(screen.queryByRole("button", { name: /Archived post/ })).toBeNull()
    for (const query of client.getQueryCache().findAll({ queryKey: communityKeys.channelRefTargets() })) expect(shouldPersistQueryKey(query.queryKey)).toBe(false)
  })

  it("drops a warm target after an authoritative denied refresh", async () => {
    const { client } = mount()
    await screen.findByRole("button", { name: /Archived post/ })
    m.api.mockRejectedValue(new ApiError("forbidden", 403))
    await act(async () => { runCommunityWsProjectionTransaction(client, projection => invalidateChannelRefDirectory(projection)) })
    await waitFor(() => expect(screen.getByText(ref).closest("[data-ref-state]")?.getAttribute("data-ref-state")).toBe("forbidden"))
    expect(screen.queryByRole("button")).toBeNull()
  })
  it("resolves the next account independently when the retired account finishes late", async () => {
    const old = deferred(); m.api.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ target: { ...target, channel: { ...target.channel, id: "other-post", name: "Other account post" } } })
    const view = mount(); await waitFor(() => expect(m.api).toHaveBeenCalledOnce())
    await act(async () => { retireCommunityAccount(getCommunityDbRegistry(view.client)!) })
    const next = new QueryClient()
    view.rerender(React.createElement(CommunityTestProvider, { key: "other", client: next, userId: "other" }, React.createElement(ChannelRefPill, null, ref)))
    const button = await screen.findByRole("button", { name: /Other account post/ })
    expect(m.api.mock.calls[1][1].authenticationAccount).toBe("other")
    await act(async () => old.resolve({ target })); fireEvent.click(button)
    expect(m.navigate).toHaveBeenCalledExactlyOnceWith("s", "other-post", { seq: 18 })
    expect(screen.queryByRole("button", { name: /Archived post/ })).toBeNull()
  })

  it("revalidates a cached ref through the existing reconnect/rail owner after a missed revoke", async () => {
    const { client } = mount(); const staleButton = await screen.findByRole("button", { name: /Archived post/ })
    let deny!: (error: Error) => void
    m.api.mockReturnValue(new Promise((_resolve, reject) => { deny = reject }))
    let refresh!: Promise<void>
    act(() => { refresh = reconcileCommunityServerRail(client) })
    await waitFor(() => expect(m.api).toHaveBeenCalledTimes(2))
    fireEvent.click(staleButton)
    expect(m.navigate).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: /Archived post/ }).getAttribute("data-ref-state")).toBe("ready")
    await act(async () => { deny(new ApiError("forbidden", 403)); await refresh })
    await waitFor(() => expect(screen.getByText(ref).closest("[data-ref-state]")?.getAttribute("data-ref-state")).toBe("forbidden"))
    expect(screen.queryByRole("button")).toBeNull(); expect(m.api).toHaveBeenCalledTimes(2)
  })

  it("renders cold-restored community-db refs on frame 1 without loading flash and gates click until session confirmation", async () => {
    const client = new QueryClient()
    const server = serverResourceFixture({ id: "s", name: "Alook", discriminator: "5620", ownerId: "viewer" })
    const forum = canonicalChannelRow(channelResourceFixture({ id: "forum", serverId: "s", type: "forum", name: "fix" }))
    const post = canonicalChannelRow(channelResourceFixture({ id: "post", serverId: "s", type: "thread", name: "Archived post", parentChannelId: "forum", parentMessageId: "op1", archived: true }))
    client.setQueryData(communityKeys.communityDbCollection("viewer", "servers"), [server])
    client.setQueryData(communityKeys.communityDbCollection("viewer", "channels"), [forum, post])
    client.setQueryData(communityKeys.channelRefPointers(), {
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      accountId: "viewer",
      pointers: { "/alook#5620/fix/#259": { serverId: "s", channelId: "post" } },
    })

    const held = deferred()
    m.api.mockReturnValue(held.promise)

    const { container } = render(
      React.createElement(
        CommunityTestProvider,
        { client },
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ChannelRefPill, null, ref),
          React.createElement(ChannelRefPill, null, "/Alook#5620/fix"),
        ),
      ),
    )

    // Frame 1 paints final titles immediately with zero loading state
    const postButton = screen.getByRole("button", { name: /Archived post.*#18/ })
    const forumButton = screen.getByRole("button", { name: /fix/ })
    expect(postButton.getAttribute("data-ref-state")).toBe("ready")
    expect(forumButton.getAttribute("data-ref-state")).toBe("ready")
    expect(container.querySelector('[data-ref-state="loading"]')).toBeNull()

    // Unconfirmed cold-restored click MUST NOT navigate while verification is still pending
    fireEvent.click(postButton)
    expect(m.navigate).not.toHaveBeenCalled()

    // After authoritative verification resolves, click navigates
    await act(async () => held.resolve({ target }))
    await waitFor(() => {
      fireEvent.click(screen.getByRole("button", { name: /Archived post.*#18/ }))
      expect(m.navigate).toHaveBeenCalledWith("s", "post", { seq: 18 })
    })
  })

  it("renders pre-resolved includeRefs=1 targets and terminal states with zero scatter /channel-ref requests and syncs WS renames", async () => {
    const client = new QueryClient()
    const server = serverResourceFixture({ id: "s", name: "Alook", discriminator: "5620", ownerId: "viewer" })
    const forum = channelResourceFixture({ id: "forum", serverId: "s", type: "forum", name: "fix" })
    const post = channelResourceFixture({ id: "post", serverId: "s", type: "thread", name: "Initial post title", parentChannelId: "forum", parentMessageId: "op1" })

    const view = render(React.createElement(CommunityTestProvider, { client }, null))
    const registry = getCommunityDbRegistry(client)!
    await registry.preload()

    await act(async () => {
      await publishCommunityMessages(client, {
        channelId: "dm_1",
        messages: [messageResourceFixture({ id: "m1", channelId: "dm_1", authorId: "viewer", seq: 1, content: "refs" })],
        profiles: [profileResourceFixture({ id: "viewer", name: "Viewer" })],
        refs: {
          servers: [server],
          channels: [forum, post],
          resolvedRefs: [
            { ref: "/alook#5620/fix/#259", status: "ready", serverId: "s", channelId: "post" },
            { ref: "/alook#5620/secret", status: "forbidden" },
            { ref: "/alook#5620/ghost", status: "missing" },
          ],
        },
        proof: { token: captureCommunityLiveSnapshotToken(client, "dm_1") },
      })
    })

    view.rerender(
      React.createElement(
        CommunityTestProvider,
        { client },
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ChannelRefPill, null, ref),
          React.createElement(ChannelRefPill, null, "/Alook#5620/secret"),
          React.createElement(ChannelRefPill, null, "/Alook#5620/ghost"),
        ),
      ),
    )

    // Zero scatter /api/community/channel-ref requests
    expect(m.api).not.toHaveBeenCalled()
    const readyButton = screen.getByRole("button", { name: /Initial post title.*#18/ })
    fireEvent.click(readyButton)
    expect(m.navigate).toHaveBeenCalledExactlyOnceWith("s", "post", { seq: 18 })
    expect(screen.getByText("/Alook#5620/secret").closest("[data-ref-state]")?.getAttribute("data-ref-state")).toBe("forbidden")
    expect(screen.getByText("/Alook#5620/ghost").closest("[data-ref-state]")?.getAttribute("data-ref-state")).toBe("missing")

    // WS rename updates ChannelRefPill immediately from community-db without any HTTP call
    await act(async () => {
      projectCommunityWsEventToDb(client, {
        type: "community:channel.child_update",
        serverId: "s",
        parentChannelId: "forum",
        channelId: "post",
        changes: { name: "Renamed via WS" },
      })
      projectCommunityWsEventToDb(client, {
        type: "community:server.update",
        serverId: "s",
        changes: { name: "AlookV2" },
      })
    })
    await waitFor(() => expect(screen.getByRole("button", { name: /AlookV2.*Renamed via WS.*#18/ })).toBeTruthy())
    expect(m.api).not.toHaveBeenCalled()

    // Authoritative 403 on reconnect drops persisted pointer too
    m.api.mockRejectedValueOnce(new ApiError("forbidden", 403))
    await act(async () => { await reconcileCommunityServerRail(client) })
    await waitFor(() => expect(screen.getByText(ref).closest("[data-ref-state]")?.getAttribute("data-ref-state")).toBe("forbidden"))
    expect(readChannelRefPointers(client.getQueryData(communityKeys.channelRefPointers()))).toBeUndefined()
  })

})
