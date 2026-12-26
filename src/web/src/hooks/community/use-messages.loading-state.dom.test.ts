import { messageProfilesFixture } from "@/test/community-resource-fixtures"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { messageResourceFixture } from "@/test/community-resource-fixtures"
import { conversationEntryFixture, conversationEntryFromChannel, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { createCommunityQueryOwner, seedCommunityMessageWindow } from "@/test/community-query-owner"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { ingestMessages, publishCommunityMessageFields, captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { getCommunityRuntime } from "@/stores/community/runtime"
import type { CanonicalMessage, MessageStreamScope } from "@/lib/community/messages/message-stream"
import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { createElement, type PropsWithChildren } from "react"
import { type QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"
import { useDmMessages, useMessages } from "./use-messages"
import { getMessageStreamState } from "@/test/community-query-owner"

function dispatchLive(client: QueryClient, scope: MessageStreamScope, event: { type: "wsMessage"; message: CanonicalMessage }) {
  const registry = getCommunityDbRegistry(client)
  if (!registry) throw new Error("Missing original message fixture owner")
  ingestMessages(registry, scope.id, [messageResourceFixture({ ...event.message, channelId: scope.id })])
  registry.runtime.messageStream.actions.dispatch(scope, event)
}

const apiFetchMock = vi.fn()
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

beforeEach(() => {
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(() => new Promise(() => {}))

})

function wrapperFor(queryClient: QueryClient) {
  return function QueryWrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client: queryClient }, children)
  }
}

async function renderChannelMessages(
  lastReadMessageId: string | null | undefined,
  seedTail?: { id: string; seq: number }[],
  originalClient?: QueryClient,
) {
  const queryClient = originalClient ?? (await createCommunityQueryOwner()).client
  if (seedTail) {
    await seedConversationEntry(
      queryClient,
      conversationEntryFromChannel({
        id: "ch_new",
        serverId: "s1",
        type: "text",
        name: "Channel",
        parentChannelId: null,
        parentMessageId: null,
        creatorId: null,
        lastMessageAt: null,
        archived: false,
        createdAt: "2026-10-01T00:00:00Z",
      }),
    )
    await writeCommunityCollectionRows(getCommunityDbRegistry(queryClient)!, "profiles", conversationEntryFixture().profiles, row => row.id)
    seedCommunityMessageWindow(queryClient, communityKeys.channelMessages("ch_new"), {
      pages: [{
        messages: seedTail.map(row => ({ ...conversationEntryFixture().messages[0], content: row.id, ...getCommunityDbRegistry(queryClient)!.collections.messages.get(row.id), ...row, channelId: "ch_new" })),
        hasMore: false,
        latestSeq: seedTail.at(-1)?.seq ?? 0,
      }],
      pageParams: [{ mode: "newest" }],
    })
  }
  let rendered!: ReturnType<typeof renderHook<ReturnType<typeof useMessages>, unknown>>
  await act(async () => { rendered = renderHook(
    () => useMessages("ch_new", { serverId: "s1" }),
    { wrapper: wrapperFor(queryClient) },
  ) })
  return rendered
}

async function renderDmMessages(seedTail: { id: string; seq: number }[], originalClient?: QueryClient) {
  const queryClient = originalClient ?? (await createCommunityQueryOwner()).client
  await seedConversationEntry(
    queryClient,
    conversationEntryFromChannel({
      id: "dm_new",
      serverId: null,
      type: "dm",
      name: null,
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      lastMessageAt: null,
      archived: false,
      createdAt: "2026-10-01T00:00:00Z",
    }),
  )
  await writeCommunityCollectionRows(getCommunityDbRegistry(queryClient)!, "profiles", conversationEntryFixture().profiles, row => row.id)
  seedCommunityMessageWindow(queryClient, communityKeys.dmMessages("dm_new"), {
    pages: [{
      messages: seedTail.map(row => ({ ...conversationEntryFixture().messages[0], content: row.id, ...getCommunityDbRegistry(queryClient)!.collections.messages.get(row.id), ...row, channelId: "dm_new" })),
      hasMore: false,
      latestSeq: seedTail.at(-1)?.seq ?? 0,
    }],
    pageParams: [{ mode: "newest" }],
  })
  let rendered!: ReturnType<typeof renderHook<ReturnType<typeof useDmMessages>, unknown>>
  await act(async () => { rendered = renderHook(
    () => useDmMessages("dm_new"),
    { wrapper: wrapperFor(queryClient) },
  ) })
  return rendered
}

describe("useMessages — isLoading while the anchor snapshot is unresolved", () => {
  it("keeps the skeleton until the common entry request qualifies the target", async () => {
    const rendered = await renderChannelMessages(undefined)

    expect(rendered.result.current.isLoading).toBe(true)
    expect(rendered.result.current.messages).toEqual([])
    expect(apiFetchMock).toHaveBeenCalledOnce()
  })

  it("reports isLoading: true while the now-enabled query's first fetch is in flight", async () => {
    apiFetchMock.mockImplementation(() => new Promise(() => {}))
    const rendered = await renderChannelMessages(null)

    expect(rendered.result.current.isLoading).toBe(true)
  })
})

describe("useMessages — instant channel switch", () => {
  it.each(["channel", "dm"] as const)("reads one canonical rich body for the %s window and live IDs", async (kind) => {
    const { client, registry } = await createCommunityQueryOwner()
    const scope: MessageStreamScope = kind === "channel" ? { kind, id: "ch_new", serverId: "s1" } : { kind, id: "dm_new" }
    const attachments = [{ id: "attachment", name: "notes.txt", url: "/notes.txt", sizeBytes: 1024, thumbnailUrl: null, contentType: "text/plain", width: null, height: null }]
    const presentedAttachments = [
      {
        id: "attachment",
        name: "notes.txt",
        url: "/notes.txt",
        sizeBytes: 1024,
        contentType: "text/plain",
        kind: "file",
        size: "1.0\u00A0KB",
      },
    ]
    const embeds = [{ title: "Existing embed" }], replyTo = { id: "reply", authorId: "peer", authorName: "Peer" }
    const visibleReply = { ...replyTo, text: "reply" }
    const message: CanonicalMessage = messageResourceFixture({
      id: "rich",
      channelId: scope.id,
      seq: 3,
      type: "chat",
      authorId: "peer",
      authorName: "Peer",
      content: "before",
      clientNonce: "rich-nonce",
      createdAt: "2026-08-07T10:00:00.000Z",
    })
    ingestMessages(registry, scope.id, [messageResourceFixture({ ...message, channelId: scope.id, replyToId: "reply", attachments, embeds, replyTo }), messageResourceFixture({ id: "reply", channelId: scope.id, authorId: "peer", content: "reply" })])
    const rendered = kind === "channel" ? await renderChannelMessages(undefined, [{ id: message.id, seq: message.seq }], client) : await renderDmMessages([{ id: message.id, seq: message.seq }], client)
    expect(rendered.result.current.messages, JSON.stringify(rendered.result.current.messages)).toEqual([expect.objectContaining({ id: message.id, attachments: presentedAttachments, embeds, replyTo: visibleReply })])
    await act(async () => { publishCommunityMessageFields(client, message.id, { content: "content patch" }, { token: captureCommunityLiveSnapshotToken(client, scope.id) }) })
    expect(registry.collections.messages.get(message.id)).toMatchObject({ content: "content patch", attachments, embeds, replyTo })
    expect(rendered.result.current.messages, JSON.stringify(rendered.result.current.messages)).toEqual([expect.objectContaining({ id: message.id, content: "content patch", attachments: presentedAttachments, embeds, replyTo: visibleReply })])
    await act(async () => { dispatchLive(client, scope, { type: "wsMessage", message: { ...message, channelId: scope.id, replyToId: "reply", content: "cleared", attachments: [], embeds: [] } }) })
    expect(registry.collections.messages.get(message.id)).toMatchObject({ attachments: [], embeds: [] })
    expect(rendered.result.current.messages, JSON.stringify(rendered.result.current.messages)).toEqual([expect.objectContaining({ id: message.id, content: "cleared", attachments: [], embeds: [], replyTo: visibleReply })])
    expect(apiFetchMock).not.toHaveBeenCalled()
  })
  it("paints a warm cache without waiting on the anchor", async () => {
    const rendered = await renderChannelMessages(undefined, [
      { id: "m_1", seq: 1 },
      { id: "m_2", seq: 2 },
    ])

    expect(rendered.result.current.isLoading).toBe(false)
    expect(rendered.result.current.messages).toHaveLength(2)
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("keeps the skeleton on a cold cache with the anchor unresolved", async () => {
    const rendered = await renderChannelMessages(undefined)

    expect(rendered.result.current.isLoading).toBe(true)
    expect(rendered.result.current.messages).toEqual([])
  })

  it("keeps latestSeq owned by the base snapshot when the overlay has a higher seq", async () => {
    const { client: queryClient } = await createCommunityQueryOwner()
    dispatchLive(queryClient,
      { kind: "channel", id: "ch_new", serverId: "s1" },
      {
        type: "wsMessage",
        message: messageResourceFixture({
          id: "m_live",
          channelId: "ch_new",
          seq: 99,
          type: "chat",
          authorId: "u1",
          authorName: "Alice",
          content: "live",
          createdAt: "2026-08-06T00:00:00.000Z",
        }),
      },
    )
    const rendered = await renderChannelMessages(undefined, [{ id: "m_base", seq: 5 }], queryClient)

    expect(rendered.result.current.messages).toHaveLength(2)
    expect(rendered.result.current.latestSeq).toBe(5)
  })

  it("keeps the real server scope through baseChanged so removeServer clears it", async () => {
    const messageScope = { kind: "channel" as const, id: "ch_new", serverId: "s1" }
    const { client: queryClient } = await createCommunityQueryOwner()
    dispatchLive(queryClient, messageScope, {
      type: "wsMessage",
      message: messageResourceFixture({
        id: "m_live",
        channelId: "ch_new",
        seq: 9,
        type: "chat",
        authorId: "u1",
        authorName: "Alice",
        content: "live",
        createdAt: "2026-08-06T00:00:00.000Z",
      }),
    })

    await renderChannelMessages(undefined, [{ id: "m_base", seq: 5 }], queryClient)
    const firstScope = [...getCommunityRuntime(queryClient).messageStream.get().entries.values()][0]?.scope
    expect(firstScope?.kind === "channel" ? firstScope.serverId : undefined).toBe("s1")

    act(() => getCommunityRuntime(queryClient).messageStream.actions.removeServer("s1"))
    expect(getCommunityRuntime(queryClient).messageStream.get().entries.size).toBe(0)
    expect(getMessageStreamState(queryClient, messageScope).liveIds.length).toBe(0)
  })
})

describe("useDmMessages — base plus overlay", () => {
  it("materializes a higher live fallback while latestSeq remains base-owned", async () => {
    const { client: queryClient } = await createCommunityQueryOwner()
    dispatchLive(queryClient,
      { kind: "dm", id: "dm_new" },
      {
        type: "wsMessage",
        message: messageResourceFixture({
          id: "m_live",
          channelId: "dm_new",
          seq: 99,
          type: "chat",
          authorId: "u1",
          authorName: "Alice",
          content: "live",
          createdAt: "2026-08-06T00:00:00.000Z",
        }),
      },
    )
    const rendered = await renderDmMessages([{ id: "m_base", seq: 5 }], queryClient)

    expect(rendered.result.current.messages).toHaveLength(2)
    expect(rendered.result.current.latestSeq).toBe(5)
    expect(apiFetchMock).not.toHaveBeenCalled()
  })
})
