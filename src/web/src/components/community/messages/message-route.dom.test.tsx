import { COMMUNITY_CONTRACT_HEADER, BUSINESS_SCHEMA_VERSION, CommunityChannelReadSchema } from "@alook/shared"
import { singleMessageReadFixture, messageResourceFixture, channelResourceFixture } from "@/test/community-resource-fixtures"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, type PropsWithChildren } from "react"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityRouteContext } from "../shell/community-route-context"
import type { CommunityNavigationController } from "../shell/use-community-navigation-controller"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { communityKeys } from "@/lib/query-keys"
import { ApiError } from "@/lib/errors"
import { MessageRoute } from "./message-route"
const api = vi.hoisted(() => ({ read: vi.fn(), realBoundary: false }))
vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  apiFetch: async (path: string, options?: { assertActive?: () => void }) => {
    if (api.realBoundary) {
      const actual = await importOriginal<typeof import("@/lib/api/client")>()
      return actual.apiFetch(path, options)
    }
    options?.assertActive?.()
    try {
      const result = await api.read(path)
      options?.assertActive?.()
      return result
    } catch (error) { options?.assertActive?.(); throw error }
  },
}))
vi.mock("../shell/community-pending-frame",()=>({CommunityPendingFrame:()=>createElement("div",{role:"status"},"Loading")}))
let owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
let revision=0
let href="/c/messages/message_1"
let navigation:CommunityNavigationController
const openInbox=vi.fn()
beforeEach(async()=>{
  owner=await createCommunityQueryOwner("viewer")
  vi.clearAllMocks();api.read.mockReset();api.realBoundary=false;revision=0;href="/c/messages/message_1"
  navigation={publishedHref:href,navigationPending:false,pendingHref:null,
    captureIntent:()=>{const original=revision;return()=>original===revision},
    push:vi.fn(),pushImmediate:vi.fn(),replace:vi.fn(()=>{revision++}),resolveAndPush:vi.fn(),cancelPendingNavigation:vi.fn()}
})
const wrapper=({children}:PropsWithChildren)=>createElement(CommunityTestProvider,{client:owner.client,registry:owner.registry,userId:"viewer",retainOwner:true},
  createElement(CommunityRouteContext,{value:{breakpoint:"desktop",ownerDeleteRouteScope:undefined,frame:{...normalizeCommunityHref(href),revision},navigation,openInbox}},children))
function currentMessageRead(channelId: string) {
  return singleMessageReadFixture(messageResourceFixture({ id: "message_1", channelId, authorId: "author", authorName: "Author", authorAvatarVersion: 0 }))
}
describe("ordinary message page",()=>{
  it.each(["dm", "text"] as const)("uses actual HTTP decoding for a complete %s single message before navigation", async type => {
    api.realBoundary = true
    const wire = singleMessageReadFixture(messageResourceFixture({ id: "message_1", channelId: "actual_channel", seq: 7, authorId: "author", authorName: "Author", authorAvatarVersion: 0 }))
    const metadata = CommunityChannelReadSchema.parse({ contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "actual_channel",
      channel: channelResourceFixture({ id: "actual_channel", type, serverId: type === "dm" ? null : "actual_server" }),
      access: { channelId: "actual_channel", canRead: true, canSend: true, canCreateDiscussion: type === "text" } })
    const requests: string[] = []
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : String(input), "http://localhost").pathname
      requests.push(path)
      expect(new Headers(options?.headers).get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
      if (!["/api/community/messages/message_1", "/api/community/channels/actual_channel"].includes(path)) throw new Error(`Unexpected read ${path}`)
      return new Response(JSON.stringify(path.includes("/messages/") ? wire : metadata), { headers: { "content-type": "application/json", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } })
    }))
    render(<MessageRoute messageId="message_1"/>,{wrapper})
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledExactlyOnceWith(type === "dm" ? "/c/me/actual_channel?seq=7" : "/c/channels/actual_server/actual_channel?seq=7"))
    expect(requests).toEqual(["/api/community/messages/message_1", "/api/community/channels/actual_channel"])
    expect(api.read).not.toHaveBeenCalled()
  })

  it.each(["dm", "group_dm", "text", "forum", "thread"])("resolves a %s through the permission door then replaces with its conversation URL carrying seq", async type => {
    const isDmLike = type === "dm" || type === "group_dm"
    api.read.mockResolvedValueOnce(currentMessageRead("actual_channel"))
      .mockResolvedValueOnce({ id: "actual_channel", type, serverId: isDmLike ? null : "actual_server", archived: false })
    render(<MessageRoute messageId="message_1"/>, { wrapper })
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledExactlyOnceWith(isDmLike ? "/c/me/actual_channel?seq=1" : "/c/channels/actual_server/actual_channel?seq=1"))
    expect(api.read.mock.calls.map(([path]) => path)).toEqual(["/api/community/messages/message_1", "/api/community/channels/actual_channel"])
  })

  it("resolves a group_dm side thread (type=thread, serverId=null) to /c/me/<threadId>?seq=<seq> without 404", async () => {
    api.read.mockResolvedValueOnce(currentMessageRead("gdm_thread_1"))
      .mockResolvedValueOnce({
        id: "gdm_thread_1",
        type: "thread",
        serverId: null,
        parentChannelId: "gdm_1",
        archived: false,
      })
    render(<MessageRoute messageId="message_1" />, { wrapper })
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledExactlyOnceWith("/c/me/gdm_thread_1?seq=1"))
  })
  it("preserves the anchor for an archived post with a current positive read decision", async () => {
    api.read.mockResolvedValueOnce(currentMessageRead("post"))
      .mockResolvedValueOnce({ id: "post", type: "thread", serverId: "server", parentChannelId: "forum",
        parentMessageId: "opener", archived: true, accessDecision: { canRead: true, canSend: false } })
    render(<MessageRoute messageId="message_1" />, { wrapper })
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledExactlyOnceWith("/c/channels/server/post?seq=1"))
  })

  it("does not use a cached canonical message as permission proof",async()=>{
    owner.client.setQueryData(communityKeys.message("message_1"),{id:"message_1",channelId:"cached_channel"})
    api.read.mockRejectedValueOnce(new ApiError("Denied",403))
    render(<MessageRoute messageId="message_1"/>,{wrapper})
    await screen.findByRole("alert")
    expect(navigation.replace).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button",{name:"Open Inbox"}))
    expect(openInbox).toHaveBeenCalledOnce()
    expect(api.read).toHaveBeenCalledExactlyOnceWith("/api/community/messages/message_1")
  })
  it.each(["archived","denied","wrong channel"])("shows the normal unavailable state for %s metadata",async reason=>{
    api.read.mockResolvedValueOnce(currentMessageRead("channel_1")).mockResolvedValueOnce({
      id:reason==="wrong channel"?"other":"channel_1",type:"text",serverId:"server_1",
      archived:reason==="archived",accessDecision:{canRead:reason!=="denied"},
    })
    render(<MessageRoute messageId="message_1"/>,{wrapper})
    expect(await screen.findByRole("alert")).toHaveTextContent("This conversation is unavailable")
    expect(navigation.replace).not.toHaveBeenCalled()
    expect(screen.queryByRole("button",{name:"Retry"})).toBeNull()
  })
  it("does not start a resolver for a retained leaf or a pending checkpoint",()=>{
    href="/c/me/friends";navigation.publishedHref=href;navigation.navigationPending=true
    render(<MessageRoute messageId="message_1"/>,{wrapper})
    expect(api.read).not.toHaveBeenCalled();expect(screen.getByRole("status")).toBeVisible()
  })
  it("retries a failed ordinary network read from the visible Retry action",async()=>{
    api.read.mockRejectedValue(new TypeError("Network unavailable"))
    render(<MessageRoute messageId="message_1"/>,{wrapper})
    expect(await screen.findByRole("alert", {}, {timeout:4000})).toHaveTextContent("Could not open this conversation")
    expect(api.read).toHaveBeenCalledTimes(2)
    expect(navigation.replace).not.toHaveBeenCalled()
    api.read.mockResolvedValueOnce(currentMessageRead("channel_1"))
      .mockResolvedValueOnce({id:"channel_1",type:"dm",serverId:null,archived:false})
    fireEvent.click(screen.getByRole("button",{name:"Retry"}))
    await waitFor(()=>expect(navigation.replace).toHaveBeenCalledExactlyOnceWith("/c/me/channel_1?seq=1"))
    expect(api.read.mock.calls.map(([path])=>path)).toEqual([
      "/api/community/messages/message_1", "/api/community/messages/message_1",
      "/api/community/messages/message_1", "/api/community/channels/channel_1",
    ])
  })
  it("ignores a delayed message after a newer navigation before capturing a channel token",async()=>{
    let release!:(value:unknown)=>void
    api.read.mockReturnValueOnce(new Promise(resolve=>{release=resolve}))
    render(<MessageRoute messageId="message_1"/>,{wrapper})
    await waitFor(()=>expect(api.read).toHaveBeenCalledOnce())
    revision++
    await act(async()=>release(currentMessageRead("channel_1")))
    expect(api.read).toHaveBeenCalledOnce();expect(navigation.replace).not.toHaveBeenCalled()
  })
  it("ignores delayed channel authorization after the originating account retires",async()=>{
    let release!:(value:unknown)=>void
    api.read.mockResolvedValueOnce(currentMessageRead("channel_1"))
      .mockReturnValueOnce(new Promise(resolve=>{release=resolve}))
    render(<MessageRoute messageId="message_1"/>,{wrapper})
    await waitFor(()=>expect(api.read).toHaveBeenCalledTimes(2))
    act(()=>owner.registry.runtime.lifecycle.setState(state=>({active:false,generation:state.generation+1})))
    await act(async()=>release({id:"channel_1",type:"text",serverId:"server_1"}))
    expect(navigation.replace).not.toHaveBeenCalled()
  })

  it("recovers and redirects when accessEpoch bumps after resolution before effect runs", async () => {
    api.read
      .mockResolvedValueOnce(currentMessageRead("channel_1"))
      .mockResolvedValueOnce({ id: "channel_1", type: "dm", serverId: null, archived: false })
      .mockResolvedValueOnce(currentMessageRead("channel_1"))
      .mockResolvedValueOnce({ id: "channel_1", type: "dm", serverId: null, archived: false })

    const unsubscribe = owner.client.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "success") {
        unsubscribe()
        owner.registry.runtime.ws.actions.revokeServerAccess("unrelated_server")
      }
    })

    try {
      render(<MessageRoute messageId="message_1" />, { wrapper })
      await waitFor(() => {
        expect(navigation.replace).toHaveBeenCalledExactlyOnceWith("/c/me/channel_1?seq=1")
      })
      expect(api.read).toHaveBeenCalledTimes(4)
      expect(screen.queryByRole("alert")).toBeNull()
    } finally {
      unsubscribe()
    }
  })

  it("does not refetch or redirect when the account retires after resolution before effect runs", async () => {
    api.read
      .mockResolvedValueOnce(currentMessageRead("channel_1"))
      .mockResolvedValueOnce({ id: "channel_1", type: "dm", serverId: null, archived: false })

    const unsubscribe = owner.client.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "success") {
        unsubscribe()
        owner.registry.runtime.lifecycle.setState((state) => ({
          active: false,
          generation: state.generation + 1,
        }))
      }
    })

    try {
      render(<MessageRoute messageId="message_1" />, { wrapper })
      await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2))
      await act(async () => {
        await Promise.resolve()
      })
      expect(api.read).toHaveBeenCalledTimes(2)
      expect(navigation.replace).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it("recovers when an unrelated channelAccessScopes update lands mid-flight", async () => {
    let releaseMessage!: (value: unknown) => void
    api.read
      .mockReturnValueOnce(new Promise((resolve) => { releaseMessage = resolve }))
      .mockResolvedValueOnce(currentMessageRead("channel_1"))
      .mockResolvedValueOnce({ id: "channel_1", type: "dm", serverId: null, archived: false })

    render(<MessageRoute messageId="message_1" />, { wrapper })
    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(1))

    act(() => {
      owner.registry.runtime.ws.actions.revokeChannelAccess("other_server", "other_channel")
    })
    await act(async () => {
      releaseMessage(currentMessageRead("channel_1"))
    })

    await waitFor(() => {
      expect(navigation.replace).toHaveBeenCalledExactlyOnceWith("/c/me/channel_1?seq=1")
    })
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("fails closed when accessEpoch bumps mid-flight and re-check returns 403", async () => {
    let releaseMessage!: (value: unknown) => void
    api.read
      .mockReturnValueOnce(new Promise((resolve) => { releaseMessage = resolve }))
      .mockRejectedValueOnce(new ApiError("Denied", 403))

    render(<MessageRoute messageId="message_1" />, { wrapper })
    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(1))

    act(() => {
      owner.registry.runtime.ws.actions.revokeServerAccess("server_1")
    })
    await act(async () => {
      releaseMessage(currentMessageRead("channel_1"))
    })

    expect(await screen.findByRole("alert")).toHaveTextContent("This conversation is unavailable")
    expect(navigation.replace).not.toHaveBeenCalled()
  })
})

afterEach(() => { vi.unstubAllGlobals() })
