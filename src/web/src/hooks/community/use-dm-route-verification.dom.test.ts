import { conversationEntryFromChannel } from "@/test/conversation-entry-fixtures"
import React from "react"
import { onlineManager } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"
import { QueryClientProvider } from "@tanstack/react-query"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelMetadataOptions } from "@/lib/community/channels/channel-metadata"
import { conversationEntryOptions } from "@/lib/community/navigation/conversation-entry"
import { useChannelMetadata } from "./use-channel-metadata"

import { CommunityApiError } from "@/lib/errors"
import { CommunityReadErrorSchema, BUSINESS_SCHEMA_VERSION } from "@alook/shared"

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }))

const dm = { id: "dm-a", userId: "peer", name: "Peer", discriminator: "0001", avatar: "P", status: "offline" as const, preview: "" }
const metadata = conversationEntryFromChannel({
  id: dm.id,
  serverId: null,
  type: "dm",
  name: null,
  parentChannelId: null,
  parentMessageId: null,
  creatorId: null,
  archived: false,
  lastMessageAt: null,
  createdAt: "2026-10-02T00:00:00Z",
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
async function fixture(strict = false) {
  const { client, registry } = await createCommunityQueryOwner()
  client.setDefaultOptions({ queries: { retry: false, staleTime: Infinity, gcTime: Infinity, retryDelay: 0 } })
  const wrapper = ({ children }: React.PropsWithChildren) => React.createElement(QueryClientProvider,
    { client }, React.createElement(CommunityDbProvider, { registry }, strict ? React.createElement(React.StrictMode, null, children) : children))
  return { client, registry, wrapper }
}

beforeEach(() => {
  apiFetch.mockReset()
})
afterEach(() => onlineManager.setOnline(true))

describe("DM route uses the shared Channel metadata owner", () => {
  it("shares one exact Channel request between imperative and route consumers without another DM-list request", async () => {
    const { client, registry, wrapper } = await fixture(true)
    client.setQueryData(communityKeys.dms(), { conversations: [] })
    const request = deferred<typeof metadata>()
    apiFetch.mockReturnValue(request.promise)
    const first = client.query(conversationEntryOptions(client, { serverId: null, channelId: dm.id }))
    const second = client.query(conversationEntryOptions(client, { serverId: null, channelId: dm.id }))
    const route = renderHook(() => useChannelMetadata(null, dm.id), { wrapper })
    await waitFor(() => expect(apiFetch).toHaveBeenCalledOnce())
    expect(route.result.current.status).toBe("pending")
    await act(async () => request.resolve(metadata))
    await expect(first).resolves.toMatchObject({ channelId: dm.id })
    await expect(second).resolves.toMatchObject({ channelId: dm.id })
    await waitFor(() => expect(route.result.current.status).toBe("readable"))
    expect(apiFetch).toHaveBeenCalledWith(`/api/community/channels/${dm.id}/messages?entry=1&window=tail&includeRefs=1`, expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }))
    expect(client.getQueryData(channelMetadataOptions(client, null, dm.id).queryKey)).toMatchObject({ channelId: metadata.channelId })
    expect(client.getQueryData(communityKeys.dms())).toEqual({ conversations: [] })
    expect(registry.runtime.ws.get().channelAccessScopes.get(dm.id)).toMatchObject({ serverId: null, generation: 0, revoked: false })
    route.unmount()
    client.clear()
  })

  it("reuses the same metadata Query when another Channel consumer has already fetched it", async () => {
    const { client, registry, wrapper } = await fixture()
    apiFetch.mockResolvedValue(metadata)
    await client.query(channelMetadataOptions(client, null, dm.id))
    const route = renderHook(() => useChannelMetadata(null, dm.id), { wrapper })
    expect(route.result.current.status).toBe("readable")
    await expect(client.query(conversationEntryOptions(client, { serverId: null, channelId: dm.id }))).resolves.toMatchObject({ channelId: dm.id })
    expect(apiFetch).toHaveBeenCalledOnce()
    route.unmount()
    client.clear()
  })

  it("a manually cached peer list cannot qualify the target Channel", async () => {
    const { client, registry, wrapper } = await fixture()
    client.setQueryData(communityKeys.dms(), { conversations: [dm] })
    const request = deferred<typeof metadata>()
    apiFetch.mockReturnValue(request.promise)
    const route = renderHook(() => useChannelMetadata(null, dm.id), { wrapper })
    expect(route.result.current.status).toBe("pending")
    await waitFor(() => expect(apiFetch).toHaveBeenCalledOnce())
    await act(async () => request.resolve(metadata))
    await waitFor(() => expect(route.result.current.status).toBe("readable"))
    route.unmount()
    client.clear()
  })

  it.each([403, 404])("keeps explicit %s terminal and rejects scope mismatches", async (status) => {
    const { client, registry } = await fixture()
    apiFetch.mockRejectedValueOnce(Object.assign(new Error("denied"), { status }))
    await expect(client.query(conversationEntryOptions(client, { serverId: null, channelId: dm.id }))).rejects.toMatchObject({ status })
    apiFetch.mockResolvedValue({ ...metadata, channelId: "other", channel: { ...metadata.channel, id: "other", serverId: "server", type: "text" }, peer: null, access: { ...metadata.access, channelId: "other" }, readState: { ...metadata.readState, channelId: "other" }, surfaceReceipt: { channelId: "other", surfaceKind: "channel" } })
    await expect(client.query(conversationEntryOptions(client, { serverId: null, channelId: "other" }))).rejects.toThrow("target mismatch")
    expect(client.getQueryData(communityKeys.dms())).toBeUndefined()
    client.clear()
  })

  it("keeps a transient error local across a remount/reconnect and retries only its Channel resource", async () => {
    const { client, registry, wrapper } = await fixture()
    apiFetch.mockRejectedValue(new Error("offline"))
    const hook = ({ key }: { key: string }) => React.createElement(Capture, { key })
    let latest!: ReturnType<typeof useChannelMetadata>
    function Capture() { latest = useChannelMetadata(null, dm.id); return null }
    const { render } = await import("@/test/react-dom-harness")
    const route = render(hook({ key: "first" }), { wrapper })
    await waitFor(() => expect(latest.status).toBe("retryable-error"))
    route.rerender(hook({ key: "second" }))
    await act(async () => { onlineManager.setOnline(false); onlineManager.setOnline(true) })
    expect(latest.status).toBe("retryable-error")
    expect(apiFetch).toHaveBeenCalledOnce()
    apiFetch.mockResolvedValue(metadata)
    await act(async () => latest.retry())
    await waitFor(() => expect(latest.status).toBe("readable"))
    expect(apiFetch).toHaveBeenCalledTimes(2)
    route.unmount()
    client.clear()
  })

  it.each(["cancel", "account", "access"] as const)("rejects an old successful metadata response after %s", async (race) => {
    const { client, registry } = await fixture()
    const request = deferred<typeof metadata>()
    apiFetch.mockReturnValue(request.promise)
    const started = client.query(conversationEntryOptions(client, { serverId: null, channelId: dm.id }))
    const rejection = expect(started).rejects.toBeDefined()
    await waitFor(() => expect(apiFetch).toHaveBeenCalledOnce())
    if (race === "cancel") await client.cancelQueries({ queryKey: channelMetadataOptions(client, null, dm.id).queryKey, exact: true })
    else if (race === "account") registry.runtime.ws.actions.activateProfileAccount("other")
    else registry.runtime.ws.setState((state) => ({ ...state, accessEpoch: state.accessEpoch + 1 }))
    request.resolve(metadata)
    await rejection
    expect(client.getQueryData(channelMetadataOptions(client, null, dm.id).queryKey)).toBeUndefined()
    expect(registry.runtime.ws.get().channelAccessScopes.size).toBe(0)
    client.clear()
  })

  it("releases the last route observer and aborts its metadata request", async () => {
    const { client, registry, wrapper } = await fixture()
    const request = deferred<typeof metadata>()
    apiFetch.mockReturnValue(request.promise)
    const route = renderHook(() => useChannelMetadata(null, dm.id), { wrapper })
    await waitFor(() => expect(apiFetch).toHaveBeenCalledOnce())
    const signal = apiFetch.mock.calls[0][1].signal as AbortSignal
    route.unmount()
    expect(signal.aborted).toBe(true)
    await act(async () => request.resolve(metadata))
    expect(client.getQueryData(channelMetadataOptions(client, null, dm.id).queryKey)).toBeUndefined()
    client.clear()
  })
})

it.each(["blocked","not_allowed","not_found"] as const)("projects the current %s cause after the original query error disappears",async code=>{
  const {client,registry,wrapper}=await fixture()
  apiFetch.mockRejectedValue(new CommunityApiError(CommunityReadErrorSchema.parse({contractVersion:BUSINESS_SCHEMA_VERSION,error:{code,message:code,retryable:false}}).error,code==="not_found"?404:403))
  const route=renderHook(()=>useChannelMetadata(null,dm.id),{wrapper})
  try {
    await waitFor(()=>expect(route.result.current.status).toBe("denied"))
    expect(route.result.current).toMatchObject({denialCode:code,revoked:true,canRead:false,identityKnown:false})
    expect(route.result.current.error).toBeNull()
    expect(registry.collections.messages.size).toBe(0)
    apiFetch.mockResolvedValue(metadata)
    await act(async()=>{await route.result.current.retry()})
    await waitFor(()=>expect(route.result.current.status).toBe("readable"))
    expect(route.result.current.denialCode).toBeUndefined()
    expect(registry.runtime.ws.get().channelAccessScopes.get(dm.id)).not.toHaveProperty("denialCode")
  } finally {route.unmount();client.clear()}
})

it("keeps the actual WS block cause through directory eviction and rejects the older held HTTP entry",async()=>{
  const {client,registry,wrapper}=await fixture()
  const {ingestDms,applyCommunityDmBlockAccess}=await import("@/lib/community-db/sync")
  const {dmListRowFixture}=await import("@/test/community-resource-fixtures")
  ingestDms(registry, {
    conversations: [
      dmListRowFixture({
        id: dm.id,
        userId: "peer",
        name: "Peer",
        discriminator: "0042",
        avatarVersion: 0,
        status: "offline",
        preview: "private",
      }),
    ],
  })
  const pending=deferred<typeof metadata>()
  apiFetch.mockReturnValue(pending.promise)
  const route=renderHook(()=>useChannelMetadata(null,dm.id),{wrapper})
  try {
    await waitFor(()=>expect(apiFetch).toHaveBeenCalledOnce())
    await act(async()=>{applyCommunityDmBlockAccess(registry,"peer",true)})
    await waitFor(()=>expect(route.result.current).toMatchObject({status:"denied",denialCode:"blocked",canRead:false}))
    const generation=registry.runtime.ws.get().channelAccessScopes.get(dm.id)!.generation
    await act(async()=>{ingestDms(registry,{conversations:[]})})
    expect(registry.collections.channels.has(dm.id)).toBe(false)
    expect(registry.runtime.ws.get().channelAccessScopes.get(dm.id)).toMatchObject({generation,revoked:true,denialCode:"blocked"})
    await act(async()=>{pending.resolve(metadata)})
    expect(route.result.current).toMatchObject({status:"denied",denialCode:"blocked",canRead:false})
    expect(registry.collections.channels.has(dm.id)).toBe(false)
    expect(registry.collections.messages.size).toBe(0)
    expect(client.getQueryData(channelMetadataOptions(client,null,dm.id).queryKey)).toBeUndefined()
  } finally {route.unmount();await client.cancelQueries();client.clear()}
})
