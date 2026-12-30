import { messageResourceFixture, serverResourceFixture } from "@/test/community-resource-fixtures"
import "fake-indexeddb/auto"
import { describe, expect, it, beforeEach, vi } from "vitest"
import { del, get, set } from "idb-keyval"
import { QueryClient } from "@tanstack/react-query"
import type { PersistedClient } from "@tanstack/react-query-persist-client"
import { communityKeys } from "@/lib/query-keys"
import { canonicalChannelRow } from "@/lib/community-db/schema"
import {
  PERSIST_BUSTER,
  PERSIST_THROTTLE_MS,
  PERSIST_VERSION,
  PERSIST_CACHE_PREFIX,
  clearPersistedCache,
  clearAllPersistedCaches,
  createIdbPersister,
  formatBytes,
  getPersistedCacheSizeBytes,
  MAX_PERSISTED_MESSAGES_PER_SCOPE,
  MAX_PERSISTED_MESSAGE_SCOPES,
  shouldPersistQuery,
  shouldPersistQueryKey,
} from "@/lib/query-persister"

// ── shouldPersistQueryKey ─────────────────────────────────────────────────

describe("shouldPersistQueryKey", () => {


  it("persists account-scoped canonical collections", () => {
    expect(shouldPersistQueryKey(
      communityKeys.communityDbCollection("u_1", "channels"),
    )).toBe(true)
  })

  it("does not persist raw warm-shell transport queries", () => {
    expect(shouldPersistQueryKey(communityKeys.servers())).toBe(false)
    expect(shouldPersistQueryKey(communityKeys.folders())).toBe(false)
    expect(shouldPersistQueryKey(communityKeys.dms())).toBe(false)
    expect(shouldPersistQueryKey(communityKeys.server("srv_1"))).toBe(true)
  })

  it("does NOT persist channel entry qualification", () => {
    expect(
      shouldPersistQueryKey(communityKeys.conversationEntry("ch_1", { serverId: "srv_1" })),
    ).toBe(false)
  })

  it("does NOT persist DM entry qualification", () => {
    expect(
      shouldPersistQueryKey(communityKeys.conversationEntry("dm_1")),
    ).toBe(false)
  })

  it("does NOT persist presence, sentinels, or unrelated account data", () => {
    expect(shouldPersistQueryKey(communityKeys.presence("srv_1"))).toBe(false)
    expect(shouldPersistQuery(communityKeys.server("__none__"), undefined)).toBe(false)
    expect(shouldPersistQuery(communityKeys.server("__pending__"), undefined)).toBe(false)
    expect(shouldPersistQueryKey(communityKeys.friendsPresence())).toBe(false)
    expect(shouldPersistQueryKey(communityKeys.inbox())).toBe(false)
  })

  it("recognises exact roster keys without admitting a missing snapshot", () => {
    expect(shouldPersistQueryKey(communityKeys.members("srv_1"))).toBe(true)
    expect(shouldPersistQuery(communityKeys.members("srv_1"), undefined)).toBe(false)
  })

  it("allows the three native page list keys while rejecting their transient parents and missing data", () => {
    for (const key of [communityKeys.friends(), communityKeys.forumFeed("forum", null), communityKeys.inboxMarked()]) {
      expect(shouldPersistQueryKey(key)).toBe(true)
      expect(shouldPersistQuery(key, undefined)).toBe(false)
    }
    expect(shouldPersistQuery(communityKeys.threads("forum"), undefined)).toBe(false)
    expect(shouldPersistQueryKey([...communityKeys.threads("forum"), "transport"])).toBe(false)
    expect(shouldPersistQueryKey(communityKeys.inbox())).toBe(false)
  })

  it("allows stable bots and machine resource branches for scoped persistence", () => {
    expect(shouldPersistQueryKey(communityKeys.machines())).toBe(true)
    expect(shouldPersistQueryKey(communityKeys.bots())).toBe(true)
  })

  it("allows the forum window resource key while excluding other transient transport", () => {
    expect(shouldPersistQueryKey(communityKeys.forumSidebarThreads("srv_1"))).toBe(true)
    expect(shouldPersistQueryKey(communityKeys.message("opener_1"))).toBe(false)
    expect(shouldPersistQuery(communityKeys.channelRefDirectory(), undefined)).toBe(false)
    expect(shouldPersistQueryKey(communityKeys.presence("srv_1"))).toBe(false)
    expect(shouldPersistQueryKey(
      communityKeys.communityDbCollection("u_1", "channels"),
    )).toBe(true)
  })

  it.each([
    { kind: "pins", key: communityKeys.pins("ch_1"), empty: { pins: [] }, invalid: { pins: [{ id: "" }] } },
    { kind: "threads", key: communityKeys.threads("ch_1"), empty: { threads: [], serverId: "srv_1", parentType: "text", parentChannelId: "ch_1" },
      invalid: { threads: [], serverId: "srv_1", parentType: "text", parentChannelId: "foreign" } },
    { kind: "tags", key: communityKeys.forumTags("ch_1"), empty: { tags: [] }, invalid: { tags: [""] } },
    { kind: "counts", key: communityKeys.forumPostCounts("srv_1"), empty: { ch_forum: 0 }, invalid: { ch_forum: -1 } },
  ])("admits the known-empty $kind payload while rejecting unavailable or invalid data", ({ key, empty, invalid }) => {
    expect(shouldPersistQuery(key, empty)).toBe(true)
    expect(shouldPersistQuery(key, undefined)).toBe(false)
    expect(shouldPersistQuery(key, invalid)).toBe(false)
    expect(shouldPersistQuery([...key, "transport"], empty)).toBe(false)
    expect(shouldPersistQuery([key[0], key[1], "", ...key.slice(3)], empty)).toBe(false)
  })

  it("returns false for keys outside the community namespace", () => {
    expect(shouldPersistQueryKey(["auth", "session"])).toBe(false)
    expect(shouldPersistQueryKey([])).toBe(false)
  })
})

// ── createIdbPersister: serialize scrubbing ───────────────────────────────

const validServer = {
  id: "srv_1",
  name: "Server",
  discriminator: "0001",
  description: "",
  ownerId: "owner_1",
  initial: "S",
  active: false,
  unread: false,
  mentions: 0,
  isOwner: true,
  icon: null,
  official: false,
  unreadSources: [{ channelId: "ch_1", lastUnreadSeq: 1 }],
  mentionSources: [{ channelId: "ch_1", count: 1, lastSeq: 1 }],
}

const validFolder = {
  id: "folder_1",
  name: "Folder",
  position: 0,
  servers: [{ id: "srv_1", name: "Server", initial: "S", icon: null }],
}

const validDm = {
  id: "dm_1",
  userId: "peer_1",
  name: "Peer",
  discriminator: "0002",
  avatar: "P",
  avatarVersion: 1,
  status: "offline",
  preview: "hello",
  unread: false,
  lastUnreadSeq: 1,
}

function validServerDetail(id = "srv_1") {
  return {
    id,
    name: "Server",
    discriminator: "0001",
    description: "",
    icon: null,
    official: false,
    ownerId: "owner_1",
    categories: [{
      id: "cat_1",
      name: "Channels",
      private: false,
      channels: [{
        id: "ch_1",
        name: "general",
        active: false,
        unread: false,
        muted: false,
        type: "text",
        tags: ["general"],
        creatorId: null,
        pending: false,
      }],
      creatorId: null,
      pending: false,
    }],
    forumUnreadState: {
      ch_forum: { baseUnread: false, childIds: ["thread_1"] },
    },
    unreadSources: [{
      channelId: "ch_1",
      lastUnreadSeq: 1,
      lastAttentionSeq: null,
    }],
  }
}

async function readPersistedBlob(userId: string | null): Promise<PersistedClient> {
  const raw = await get<string>(
    `${PERSIST_CACHE_PREFIX}:${userId ?? "anon"}:client`,
  )
  if (!raw) throw new Error("no persisted blob")
  return JSON.parse(raw) as PersistedClient
}

async function injectQualifiedSnapshot(userId: string, snapshot: PersistedClient) {
  const owner = createIdbPersister(userId)
  await owner.persistClient({ ...snapshot, clientState: { mutations: [], queries: [] } })
  const key = `${PERSIST_CACHE_PREFIX}:${userId}:client`
  const current = JSON.parse((await get<string>(key))!)
  await set(key, JSON.stringify({ ...current, ...snapshot }))
}

describe("createIdbPersister — serialize filter", () => {
  beforeEach(async () => {
    await clearPersistedCache("u_1")
    await clearPersistedCache(null)
  })

  it("drops channel message pages instead of duplicating canonical messages", async () => {
    const qc = new QueryClient()
    qc.setQueryData(communityKeys.channelMessages("ch_1"), {
      pages: [
        {
          messages: [
            { id: "m_real_1", content: "keep", createdAt: "2026-07-01T00:00:00.000Z" },
            { id: "temp_abc", content: "drop", createdAt: "2026-07-01T00:00:01.000Z" },
            { id: "m_real_2", content: "keep", createdAt: "2026-07-01T00:00:02.000Z" },
          ],
          hasMore: false,
          latestSeq: 0,
        },
      ],
      pageParams: [{ mode: "newest" }],
    })

    const persister = createIdbPersister("u_1")
    await persister.persistClient({
      timestamp: Date.now(),
      buster: PERSIST_BUSTER,
      clientState: {
        mutations: [],
        queries: [
          {
            queryKey: communityKeys.channelMessages("ch_1"),
            queryHash: JSON.stringify(communityKeys.channelMessages("ch_1")),
            state: qc.getQueryState(communityKeys.channelMessages("ch_1"))!,
            dehydratedAt: Date.now(),
          },
        ],
      },
    })

    const blob = await readPersistedBlob("u_1")
    expect(blob.clientState.queries).toEqual([])
  })

  it("drops DM message pages instead of duplicating canonical messages", async () => {
    const qc = new QueryClient()
    qc.setQueryData(communityKeys.dmMessages("dm_1"), {
      pages: [
        {
          messages: [
            { id: "m_ok", content: "keep", createdAt: "2026-07-01T00:00:00.000Z" },
            {
              id: "m_bad",
              content: "drop",
              createdAt: "2026-07-01T00:00:01.000Z",
              failed: true,
            },
          ],
          hasMore: false,
          latestSeq: 0,
        },
      ],
      pageParams: [{ mode: "newest" }],
    })

    const persister = createIdbPersister("u_1")
    await persister.persistClient({
      timestamp: Date.now(),
      buster: PERSIST_BUSTER,
      clientState: {
        mutations: [],
        queries: [
          {
            queryKey: communityKeys.dmMessages("dm_1"),
            queryHash: JSON.stringify(communityKeys.dmMessages("dm_1")),
            state: qc.getQueryState(communityKeys.dmMessages("dm_1"))!,
            dehydratedAt: Date.now(),
          },
        ],
      },
    })

    const blob = await readPersistedBlob("u_1")
    expect(blob.clientState.queries).toEqual([])
  })

  it("drops valid raw shell queries and server details", async () => {
    const qc = new QueryClient()
    qc.setQueryData(communityKeys.servers(), { servers: [validServer] }, { updatedAt: 1 })
    qc.setQueryData(communityKeys.folders(), { folders: [validFolder] }, { updatedAt: 2 })
    qc.setQueryData(communityKeys.dms(), { conversations: [validDm] }, { updatedAt: 3 })
    const detailKeys = Array.from(
      { length: 2 },
      (_, index) => communityKeys.server(`srv_${index}`),
    )
    detailKeys.forEach((key, index) => {
      qc.setQueryData(key, validServerDetail(key[2]), { updatedAt: index + 10 })
    })
    const queryKeys = [
      communityKeys.servers(),
      communityKeys.folders(),
      communityKeys.dms(),
      ...detailKeys,
    ]

    await createIdbPersister("u_1").persistClient({
      timestamp: Date.now(),
      buster: PERSIST_BUSTER,
      clientState: {
        mutations: [],
        queries: queryKeys.map((queryKey) => ({
          queryKey,
          queryHash: JSON.stringify(queryKey),
          state: qc.getQueryState(queryKey)!,
          dehydratedAt: Date.now(),
        })),
      },
    })

    const blob = await readPersistedBlob("u_1")
    expect(blob.clientState.queries.map((query) => query.queryKey)).toEqual([])
  })

  it("round trips full nullable raw resources through qualified current version", async () => {
    const qc = new QueryClient()
    const channel = canonicalChannelRow({ id: "dm_1", type: "dm", serverId: null, categoryId: null, name: null, topic: "Raw topic", parentChannelId: null, parentMessageId: null, creatorId: null, position: 0, archived: false, createdAt: "2026-10-11T00:00:00Z", lastMessageAt: null, messageCount: 1 })
    const message = { id: "raw", channelId: channel.id, seq: 1, type: "chat", authorId: "peer", authorName: "Peer", authorAvatar: null, authorAvatarVersion: 4, createdAt: channel.createdAt, content: "raw", replyToId: null, clientNonce: "nonce",
      attachments: [{ id: "second", name: "raw", url: "/raw", thumbnailUrl: null, contentType: null, sizeBytes: null, width: null, height: null }, { id: "first", name: "image", url: "/image", thumbnailUrl: null, contentType: "image/png", sizeBytes: 1024, width: 20, height: 30 }], embeds: [null, { unsupported: true }] }
    const data: Record<string, unknown[]> = {
      channels: [channel], messages: [message],
      profiles: [{ id: "peer", name: "Peer", discriminator: "0002", avatar: null, avatarVersion: 4 }],
      channelMemberships: [{ id: "dm_1:u_1:access", channelId: "dm_1", userId: "u_1", relation: "access", source: "explicit" }],
    }
    const keys = Object.entries(data).map(([name, rows]) => {
      const key = communityKeys.communityDbCollection("u_1", name)
      qc.setQueryData(key, rows)
      return key
    })
    const owner = createIdbPersister("u_1")
    await owner.persistClient({
      timestamp: Date.now(),
      buster: PERSIST_BUSTER,
      clientState: {
        mutations: [],
        queries: keys.map((queryKey) => ({
          queryKey,
          queryHash: JSON.stringify(queryKey),
          state: qc.getQueryState(queryKey)!,
          dehydratedAt: Date.now(),
        })),
      },
    })
    const raw = JSON.parse((await get<string>(`${PERSIST_CACHE_PREFIX}:u_1:client`))!)
    expect(raw.version).toBe(PERSIST_VERSION)
    const restored = await createIdbPersister("u_1").restoreClient()
    const collection = (name: string) => restored!.clientState.queries.find((query) => query.queryKey[3] === name)!.state.data
    expect(collection("channels")).toEqual([expect.objectContaining(channel)])
    expect(collection("messages")).toEqual([message])
    expect(collection("profiles")).toEqual(data.profiles)
  })

  it("windows canonical server trees and message tails while retaining learned user facts", async () => {
    const qc = new QueryClient()
    const detailKeys = Array.from({ length: 7 }, (_, index) => communityKeys.server(`srv_${index}`))
    detailKeys.forEach((key, index) => {
      qc.setQueryData(key, validServerDetail(key[2]), { updatedAt: index + 1 })
    })
    const dmChannels = Array.from({ length: MAX_PERSISTED_MESSAGE_SCOPES + 2 }, (_, index) => ({
      id: `dm_${index}`,
      serverId: null,
      categoryId: null,
      name: "",
      type: "dm" as const,
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      position: 0,
      archived: false,
      topic: "", createdAt: "2026-09-01T00:00:00.000Z", messageCount: 0,
      muted: false,
      tags: [],
      pending: false,
      lastMessageAt: null,
    }))
    const serverChannels = Array.from({ length: 7 }, (_, index) => ({
      ...dmChannels[0],
      id: `ch_${index}`,
      serverId: `srv_${index}`,
      type: "text" as const,
    }))
    const messages = [...dmChannels.flatMap((channel, scopeIndex) => (
      Array.from({ length: MAX_PERSISTED_MESSAGES_PER_SCOPE + 1 }, (_, messageIndex) => ({
        id: `${channel.id}:m_${messageIndex}`,
        channelId: channel.id,
        type: "chat" as const,
        seq: messageIndex,
        createdAt: `2026-09-${String(scopeIndex + 1).padStart(2, "0")}T00:00:00.000Z`,
        authorId: `author_${scopeIndex}`,
        ...(scopeIndex === MAX_PERSISTED_MESSAGE_SCOPES + 1
          && messageIndex === MAX_PERSISTED_MESSAGES_PER_SCOPE ? {
          approval: {
            friendshipId: "friendship",
            status: "pending" as const,
            waitingOn: "you" as const,
            otherProfile: { id: "approval_other", name: "Other", discriminator: "0001", image: null, avatarVersion: 0 },
            botProfile: { id: "approval_bot", name: "Bot", discriminator: "0001", image: null, avatarVersion: 0 },
            waitingOnProfile: { id: "approval_waiting", name: "Owner", discriminator: "0001", image: null, avatarVersion: 0 },
          },
          replyTo: { id: "reply", authorId: "reply_author", authorName: "Reply", },
          thread: { id: "thread", name: "Thread", messageCount: 0, participants: [{ id: "thread_participant", name: "Participant", avatar: "P", avatarVersion: 0 }] },
        } : {}),
      }))
    )), {
      id: "orphan-message",
      channelId: "not-retained",
      type: "chat" as const,
      seq: 1,
      createdAt: "2026-09-25T00:00:00.000Z",
      authorId: "orphan-author",
    }]
    messages.push(
      {
        id: "dm_0:tie_a",
        channelId: "dm_0",
        type: "chat",
        seq: 100,
        createdAt: "2026-09-30T00:00:00.000Z",
        authorId: "author_0",
      },
      {
        id: "dm_0:tie_b",
        channelId: "dm_0",
        type: "chat",
        seq: 100,
        createdAt: "2026-09-30T00:00:00.000Z",
        authorId: "author_0",
      },
    )
    const collectionData = {
      servers: Array.from({ length: 7 }, (_, index) => serverResourceFixture({ position: index,
        id: `srv_${index}`,
        name: `Server ${index}`,
        discriminator: "0001",
        description: "",
        ownerId: `owner_${index}`,
        icon: null,
        official: false,
        isOwner: false,
      })),
      channels: [...dmChannels, ...serverChannels],
      categories: Array.from({ length: 7 }, (_, index) => ({
        id: `cat_${index}`,
        serverId: `srv_${index}`,
        name: "Channels",
        position: 0,
        private: false,
        creatorId: null, pending: false,
      })),
      messages: messages.map(row => messageResourceFixture(row)),
      profiles: [
        ...Array.from({ length: MAX_PERSISTED_MESSAGE_SCOPES + 2 }, (_, index) => ({
          id: `author_${index}`,
          name: `Author ${index}`,
          discriminator: "0001",
          avatar: "A",
          avatarVersion: 0,
        })),
        ...Array.from({ length: 7 }, (_, index) => ({
          id: `owner_${index}`,
          name: `Owner ${index}`,
          discriminator: "0001",
          avatar: "O",
          avatarVersion: 0,
        })),
        ...[
          "approval_other", "approval_bot", "approval_waiting", "reply_author",
          "thread_participant", "dm_peer", "roster_only", "notify_only",
        ].map(
          (userId) => ({
            id: userId,
            name: userId,
            discriminator: "0001",
            avatar: "P",
            avatarVersion: 0,
          }),
        ),
        { id: "u_1", name: "Viewer", discriminator: "0001", avatar: "V", avatarVersion: 0 },
        { id: "orphan", name: "Orphan", discriminator: "0001", avatar: "O", avatarVersion: 0 },
      ],
      serverMemberships: [
        { id: "srv_6:u_1", serverId: "srv_6", userId: "u_1", memberId: "member-viewer", role: "member", viewer: true },
        { id: "srv_6:roster_only", serverId: "srv_6", userId: "roster_only", memberId: "member-roster", role: "member", viewer: false },
      ],
      channelMemberships: [
        { id: "dm_0:u_1:access", channelId: "dm_0", userId: "u_1", relation: "access", source: "explicit" },
        { id: "dm_0:dm_peer:access", channelId: "dm_0", userId: "dm_peer", relation: "access", source: "added" },
        { id: "dm_0:notify_only:notify", channelId: "dm_0", userId: "notify_only", relation: "notify", source: "spoke" },
        { id: "ch_6:u_1:access", channelId: "ch_6", userId: "u_1", relation: "access", source: "explicit" },
        { id: "ch_6:u_1:notify", channelId: "ch_6", userId: "u_1", relation: "notify", source: "spoke" },
        { id: "ch_6:roster_only:access", channelId: "ch_6", userId: "roster_only", relation: "access", source: "explicit" },
      ],
      readStates: [
        { channelId: "ch_0", lastReadMessageId: "old", lastReadAt: "2026-09-01T00:00:00.000Z", lastReadSeq: 1 },
        { channelId: "dm_0", lastReadMessageId: "dm", lastReadAt: "2026-09-02T00:00:00.000Z", lastReadSeq: 2 },
      ],
      readStateClock: [{ id: "account", revision: 9 }],
    }
    for (const [name, data] of Object.entries(collectionData)) {
      qc.setQueryData(communityKeys.communityDbCollection("u_1", name), data)
    }
    const wrongAccountKey = communityKeys.communityDbCollection("other", "channels")
    const unknownCollectionKey = communityKeys.communityDbCollection("u_1", "unknown")
    const malformedCollectionKey = communityKeys.communityDbCollection("u_1", "folders")
    qc.setQueryData(wrongAccountKey, dmChannels)
    qc.setQueryData(unknownCollectionKey, [])
    qc.setQueryData(malformedCollectionKey, [{ id: "malformed" }])
    qc.setQueryData(communityKeys.servers(), null)
    const keys = [
      ...detailKeys,
      ...Object.keys(collectionData).map((name) => communityKeys.communityDbCollection("u_1", name)),
      wrongAccountKey,
      unknownCollectionKey,
      malformedCollectionKey,
      communityKeys.servers(),
    ]
    await createIdbPersister("u_1").persistClient({
      timestamp: Date.now(),
      buster: PERSIST_BUSTER,
      clientState: {
        mutations: [],
        queries: keys.map((queryKey) => ({
          queryKey,
          queryHash: JSON.stringify(queryKey),
          state: qc.getQueryState(queryKey)!,
          dehydratedAt: Date.now(),
        })),
      },
    })

    const blob = await readPersistedBlob("u_1")
    const collection = (name: string) => blob.clientState.queries.find((query) => (
      query.queryKey[1] === "db" && query.queryKey[3] === name
    ))?.state.data as unknown[]
    const persistedMessages = collection("messages") as typeof messages
    expect(new Set(persistedMessages.map((message) => message.channelId)).size)
      .toBe(MAX_PERSISTED_MESSAGE_SCOPES)
    expect(persistedMessages).toHaveLength(
      MAX_PERSISTED_MESSAGE_SCOPES * MAX_PERSISTED_MESSAGES_PER_SCOPE,
    )
    expect(persistedMessages.filter((message) => message.id.startsWith("dm_0:tie_"))
      .map((message) => message.id)).toEqual(["dm_0:tie_b", "dm_0:tie_a"])
    expect(Math.min(...persistedMessages.map((message) => message.seq))).toBe(1)
    expect((collection("categories") as Array<{ serverId: string }>).map((row) => row.serverId))
      .toEqual(["srv_0", "srv_1", "srv_2", "srv_3", "srv_4", "srv_5", "srv_6"])
    expect((collection("servers") as Array<{ id: string; position?: number }>).map((row) => ({
      id: row.id,
      position: row.position,
    }))).toEqual(Array.from({ length: 7 }, (_, index) => ({
      id: `srv_${index}`,
      position: index,
    })))
    expect((collection("channels") as Array<{ serverId: string | null }>).filter(
      (row) => row.serverId !== null,
    ).map((row) => row.serverId)).toEqual([
      "srv_0", "srv_1", "srv_2", "srv_3", "srv_4", "srv_5", "srv_6",
    ])
    const profileIds = new Set((collection("profiles") as Array<{ id: string }>).map(
      (row) => row.id,
    ))
    expect(profileIds.has("orphan")).toBe(true)
    expect(profileIds.has("u_1")).toBe(true)
    expect([...profileIds]).toEqual(expect.arrayContaining([
      "owner_0",
      "owner_6",
      "approval_other",
      "approval_bot",
      "approval_waiting",
      "reply_author",
      "thread_participant",
      "dm_peer",
    ]))
    expect(profileIds.has("roster_only")).toBe(true)
    expect(profileIds.has("notify_only")).toBe(true)
    expect(collection("serverMemberships")).toEqual([
      expect.objectContaining({ userId: "u_1", viewer: true }),
    ])
    expect(collection("channelMemberships")).toEqual(expect.arrayContaining([
      expect.objectContaining({ channelId: "dm_0", userId: "u_1", relation: "access", source: "explicit" }),
      expect.objectContaining({ channelId: "dm_0", userId: "dm_peer", relation: "access", source: "added" }),
      expect.objectContaining({ channelId: "ch_6", userId: "u_1", relation: "access", source: "explicit" }),
      expect.objectContaining({ channelId: "ch_6", userId: "u_1", relation: "notify", source: "spoke" }),
    ]))
    expect(collection("channelMemberships")).toHaveLength(4)
    expect((collection("readStates") as Array<{ channelId: string }>).map((row) => row.channelId))
      .toEqual(["ch_0", "dm_0"])
    expect(collection("readStateClock")).toEqual([{ id: "account", revision: 9 }])
    expect(blob.clientState.queries.some((query) => (
      query.queryKey[1] === "channel" || query.queryKey[1] === "dm"
    ))).toBe(false)
  })

  it("drops malformed shell payloads during deserialize scrub", async () => {
    const owner = createIdbPersister("u_1")
    await owner.restoreClient()
    const qc = new QueryClient()
    qc.setQueryData(communityKeys.servers(), { nope: [] })
    qc.setQueryData(communityKeys.server("srv_1"), { id: "other", categories: [] })
    const injected: PersistedClient = {
      timestamp: Date.now(),
      buster: PERSIST_BUSTER,
      clientState: {
        mutations: [],
        queries: [communityKeys.servers(), communityKeys.server("srv_1")].map((queryKey) => ({
          queryKey,
          queryHash: JSON.stringify(queryKey),
          state: qc.getQueryState(queryKey)!,
          dehydratedAt: Date.now(),
        })),
      },
    }
    await injectQualifiedSnapshot("u_1", injected)
    expect((await createIdbPersister("u_1").restoreClient())?.clientState.queries).toEqual([])
  })

  it.each([
    [
      "server list nested unread source",
      communityKeys.servers(),
      { servers: [{ ...validServer, unreadSources: [null] }] },
    ],
    [
      "folder nested server",
      communityKeys.folders(),
      { folders: [{ ...validFolder, servers: [null] }] },
    ],
    [
      "DM nested identity",
      communityKeys.dms(),
      { conversations: [{ ...validDm, avatarVersion: "old-schema" }] },
    ],
    [
      "server detail category",
      communityKeys.server("srv_bad"),
      { ...validServerDetail("srv_bad"), categories: [null] },
    ],
    [
      "server detail nested channel",
      communityKeys.server("srv_bad"),
      {
        ...validServerDetail("srv_bad"),
        categories: [{
          ...validServerDetail("srv_bad").categories[0],
          channels: [null],
        }],
      },
    ],
    [
      "server detail nested forum unread state",
      communityKeys.server("srv_bad"),
      {
        ...validServerDetail("srv_bad"),
        forumUnreadState: { ch_forum: { baseUnread: false, childIds: [null] } },
      },
    ],
  ])("drops a malformed %s query as one unit during restore", async (_label, queryKey, data) => {
    const owner = createIdbPersister("u_1")
    await owner.restoreClient()
    const qc = new QueryClient()
    qc.setQueryData(queryKey, data)
    const injected: PersistedClient = {
      timestamp: Date.now(),
      buster: PERSIST_BUSTER,
      clientState: {
        mutations: [],
        queries: [{
          queryKey,
          queryHash: JSON.stringify(queryKey),
          state: qc.getQueryState(queryKey)!,
          dehydratedAt: Date.now(),
        }],
      },
    }
    await injectQualifiedSnapshot("u_1", injected)

    expect((await createIdbPersister("u_1").restoreClient())?.clientState.queries).toEqual([])
  })
})

describe("shouldPersistQuery", () => {
  it("persists only canonical collection keys regardless of data", () => {
    expect(
      shouldPersistQuery(
        communityKeys.communityDbCollection("u_1", "channels"),
        undefined,
      ),
    ).toBe(true)
    expect(shouldPersistQuery(communityKeys.servers(), { servers: [] })).toBe(false)
    expect(shouldPersistQuery(communityKeys.channelMessages("ch_1"), undefined)).toBe(false)
    expect(
      shouldPersistQuery(communityKeys.conversationEntry("ch_1", { serverId: "srv_1" }), {
        lastReadMessageId: "m_1",
      }),
    ).toBe(false)
  })
})

// ── User-scoped namespaces ────────────────────────────────────────────────

describe("createIdbPersister — user scoping", () => {
  beforeEach(async () => {
    await clearPersistedCache("u_alice")
    await clearPersistedCache("u_bob")
  })

  it("writes to a per-user IDB key so accounts don't leak", async () => {
    const alice = createIdbPersister("u_alice")
    const bob = createIdbPersister("u_bob")
    const stateForAlice: PersistedClient = {
      timestamp: 1,
      buster: PERSIST_BUSTER,
      clientState: { mutations: [], queries: [] },
    }
    const stateForBob: PersistedClient = {
      timestamp: 2,
      buster: PERSIST_BUSTER,
      clientState: { mutations: [], queries: [] },
    }
    await alice.persistClient(stateForAlice)
    await bob.persistClient(stateForBob)

    const aliceBlob = await readPersistedBlob("u_alice")
    const bobBlob = await readPersistedBlob("u_bob")
    expect(aliceBlob.timestamp).toBe(1)
    expect(bobBlob.timestamp).toBe(2)
  })

  it("clearPersistedCache only removes the target user's blob", async () => {
    const alice = createIdbPersister("u_alice")
    const bob = createIdbPersister("u_bob")
    await alice.persistClient({
      timestamp: 1,
      buster: PERSIST_BUSTER,
      clientState: { mutations: [], queries: [] },
    })
    await bob.persistClient({
      timestamp: 2,
      buster: PERSIST_BUSTER,
      clientState: { mutations: [], queries: [] },
    })

    await clearPersistedCache("u_alice")

    // Alice's blob is gone but Bob's is untouched.
    expect(await get(`${PERSIST_CACHE_PREFIX}:u_alice:client`)).toBeUndefined()
    const bobBlob = await readPersistedBlob("u_bob")
    expect(bobBlob.timestamp).toBe(2)
  })

  it("removes the current generation through the persister adapter", async () => {
    const persister = createIdbPersister("u_remove")
    await persister.persistClient({
      timestamp: 4,
      buster: PERSIST_BUSTER,
      clientState: { mutations: [], queries: [] },
    })

    await persister.removeClient()

    expect(await get(`${PERSIST_CACHE_PREFIX}:u_remove:client`)).toBeUndefined()
  })

  it("blocks a delayed writer created before clear", async () => {
    const stale = createIdbPersister("u_alice")
    await clearPersistedCache("u_alice")
    await stale.persistClient({
      timestamp: 3,
      buster: PERSIST_BUSTER,
      clientState: { mutations: [], queries: [] },
    })
    expect(await get(`${PERSIST_CACHE_PREFIX}:u_alice:client`)).toBeUndefined()
  })
})

describe("all-account persisted cache management", () => {
  beforeEach(async () => {
    await clearAllPersistedCaches()
    await del("unrelated")
    await del("alook:qc:cache:u_alice:metadata")
    await del("alook:qc:cache:extra:segment:client")
  })

  it("uses a stable persister key with the sole version field and matching buster", async () => {
    const persister = createIdbPersister("u-version-source")
    const client = { timestamp: Date.now(), buster: PERSIST_BUSTER, clientState: { mutations: [], queries: [] } }
    await persister.persistClient(client)
    const raw = JSON.parse((await get<string>(`${PERSIST_CACHE_PREFIX}:u-version-source:client`))!)
    expect(raw).toEqual({ ...client, version: PERSIST_VERSION, ownerEpochs: { device: expect.any(String), account: expect.any(String) }, channelFences: [] })
    await expect(persister.restoreClient()).resolves.toEqual(client)
  })

  it("sums serialized UTF-8 bytes across account and cache versions", async () => {
    await set("alook:qc:v1:u_alice:client", "abc")
    await set("alook:qc:cache:u_bob:client", "€€")
    await set("alook:qc:v99:u_future:client", "!")

    expect(await getPersistedCacheSizeBytes()).toBe(10)
  })

  it("ignores unrelated shapes and non-string values", async () => {
    await set("alook:qc:cache:u_alice:client", "cache")
    await set("unrelated", "outside")
    await set("alook:qc:cache:u_alice:metadata", "outside")
    await set("alook:qc:cache:extra:segment:client", "outside")
    await set("alook:qc:cache:u_binary:client", new Uint8Array([1, 2, 3]))

    expect(await getPersistedCacheSizeBytes()).toBe(5)
  })

  it("clears every current account blob and preserves unrelated keys", async () => {
    const stale = createIdbPersister("u_alice")
    await set("alook:qc:v1:u_legacy:client", "legacy")
    await set("alook:qc:cache:u_alice:client", "alice")
    await set("alook:qc:cache:u_bob:client", "bob")
    await set("alook:qc:v99:u_future:client", "future")
    await set("unrelated", "keep")
    await set("alook:qc:cache:extra:segment:client", "keep")

    await clearAllPersistedCaches()
    await stale.persistClient({
      timestamp: 3,
      buster: PERSIST_BUSTER,
      clientState: { mutations: [], queries: [] },
    })

    expect(await get("alook:qc:v1:u_legacy:client")).toBeUndefined()
    expect(await get("alook:qc:cache:u_alice:client")).toBeUndefined()
    expect(await get("alook:qc:cache:u_bob:client")).toBeUndefined()
    expect(await get("alook:qc:v99:u_future:client")).toBeUndefined()
    expect(await get("unrelated")).toBe("keep")
    expect(await get("alook:qc:cache:extra:segment:client")).toBe("keep")
  })

  it("reports an empty cache as zero bytes", async () => {
    expect(await getPersistedCacheSizeBytes()).toBe(0)
  })
})

describe("formatBytes", () => {
  it.each([
    [0, "0\u00A0B"],
    [1023, "1023\u00A0B"],
    [1024, "1\u00A0KB"],
    [1536, "1.5\u00A0KB"],
    [1024 * 1024, "1\u00A0MB"],
    [Math.round(12.4 * 1024 * 1024), "12.4\u00A0MB"],
  ])("formats %i bytes as %s with a non-breaking space", (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected)
  })
})

describe("createIdbPersister — validation cache and throttle flush", () => {
  it("reuses validated community-db collection snapshots for unchanged array refs and re-validates new refs", async () => {
    const user = "u_validation_cache"
    await clearPersistedCache(user)
    const persister = createIdbPersister(user, "community", { throttleTime: 0 })
    const servers = [serverResourceFixture({ id: "srv_cache", ownerId: user })]
    const makeSnapshot = (serverRows: unknown[], messageRows: unknown[], timestamp: number): PersistedClient => {
      const qc = new QueryClient()
      qc.setQueryData(communityKeys.communityDbCollection(user, "servers"), serverRows)
      qc.setQueryData(communityKeys.communityDbCollection(user, "messages"), messageRows)
      const queries = [
        communityKeys.communityDbCollection(user, "servers"),
        communityKeys.communityDbCollection(user, "messages"),
      ].map((queryKey) => ({
        queryKey,
        queryHash: JSON.stringify(queryKey),
        state: qc.getQueryState(queryKey)!,
        dehydratedAt: timestamp,
      }))
      return { timestamp, buster: PERSIST_BUSTER, clientState: { mutations: [], queries } }
    }

    const firstMessages = [messageResourceFixture({ id: "m1", channelId: "ch1", seq: 1, authorId: user })]
    const serverName = servers[0]!.name
    let serverNameReads = 0
    Object.defineProperty(servers[0]!, "name", {
      enumerable: true,
      configurable: true,
      get() {
        serverNameReads += 1
        return serverName
      },
    })
    await persister.persistClient(makeSnapshot(servers, firstMessages, Date.now()))
    const readsAfterFirst = serverNameReads
    expect(readsAfterFirst).toBeGreaterThan(0)

    const secondMessages = [...firstMessages, messageResourceFixture({ id: "m2", channelId: "ch1", seq: 2, authorId: user })]
    await persister.persistClient(makeSnapshot(servers, secondMessages, Date.now() + 1))
    // `servers` array ref was unchanged so Zod did not re-validate its rows.
    expect(serverNameReads).toBe(readsAfterFirst)

    // Replacing with an invalid server row in a new array ref must re-validate and reject the collection.
    const invalidServers = [{ id: "" }]
    await persister.persistClient(makeSnapshot(invalidServers, secondMessages, Date.now() + 2))
    const restored = await createIdbPersister(user).restoreClient()
    expect(restored?.clientState.queries.find((q) => q.queryKey[3] === "servers")).toBeUndefined()
    persister.stopPersisting()
  })

  it("flushes a throttled persist immediately via flushPendingPersist without duplicate writes", async () => {
    const user = "u_flush_throttle"
    await clearPersistedCache(user)
    const persister = createIdbPersister(user, "community", { throttleTime: 25 })
    const makePayload = (timestamp: number): PersistedClient => ({
      timestamp,
      buster: PERSIST_BUSTER,
      clientState: { mutations: [], queries: [] },
    })

    await persister.persistClient(makePayload(100))
    expect((await readPersistedBlob(user)).timestamp).toBe(100)

    const putSpy = vi.spyOn(IDBObjectStore.prototype, "put")
    const throttled = persister.persistClient(makePayload(200))
    await persister.flushPendingPersist?.()
    expect((await readPersistedBlob(user)).timestamp).toBe(200)
    const putsAfterFlush = putSpy.mock.calls.filter(([, k]) => k === `${PERSIST_CACHE_PREFIX}:${user}:client`).length
    expect(putsAfterFlush).toBe(1)

    // A second flush with no newer snapshot is a no-op.
    await persister.flushPendingPersist?.()
    expect(putSpy.mock.calls.filter(([, k]) => k === `${PERSIST_CACHE_PREFIX}:${user}:client`)).toHaveLength(1)
    persister.stopPersisting()
    await throttled
    putSpy.mockRestore()
  })

  it("clears queued throttled snapshots on removeClient and retireAccount so flushPendingPersist cannot resurrect them", async () => {
    const userRemove = "u_remove_flush_guard"
    await clearPersistedCache(userRemove)
    const removable = createIdbPersister(userRemove, "community", { throttleTime: 25 })
    const makePayload = (timestamp: number): PersistedClient => ({
      timestamp,
      buster: PERSIST_BUSTER,
      clientState: { mutations: [], queries: [] },
    })

    await removable.persistClient(makePayload(100))
    const queuedBeforeRemove = removable.persistClient(makePayload(200))
    await removable.removeClient()
    await removable.flushPendingPersist?.()
    expect(await get(`${PERSIST_CACHE_PREFIX}:${userRemove}:client`)).toBeUndefined()

    // A fresh persist after removeClient (which does not retire the owner) still writes.
    const freshAfterRemove = removable.persistClient(makePayload(300))
    await removable.flushPendingPersist?.()
    expect((await readPersistedBlob(userRemove)).timestamp).toBe(300)
    removable.stopPersisting()
    await Promise.all([queuedBeforeRemove, freshAfterRemove])

    const userRetire = "u_retire_flush_guard"
    await clearPersistedCache(userRetire)
    const retirable = createIdbPersister(userRetire, "community", { throttleTime: 25 })
    await retirable.persistClient(makePayload(400))
    const queuedBeforeRetire = retirable.persistClient(makePayload(500))
    await retirable.retireAccount()
    await retirable.flushPendingPersist?.()
    expect(await get(`${PERSIST_CACHE_PREFIX}:${userRetire}:client`)).toBeUndefined()
    retirable.stopPersisting()
    await queuedBeforeRetire
  })

  it("reuses per-row Zod validation across array-reference updates so appending 1 row parses only 1 row", async () => {
    const userId = "u_persister_row_cache"
    await clearPersistedCache(userId)
    const persister = createIdbPersister(userId, "community", { throttleTime: 0 })
    const rows = Array.from({ length: 20 }, (_, i) => ({
      id: `p_${i}`,
      name: `User ${i}`,
      discriminator: String(1000 + i),
      avatar: null,
      avatarVersion: 0,
    }))
    const makeClient = (data: unknown[], ts: number): PersistedClient => ({
      timestamp: ts,
      buster: PERSIST_BUSTER,
      clientState: {
        mutations: [],
        queries: [{
          queryKey: ["community", "db", userId, "profiles"],
          queryHash: JSON.stringify(["community", "db", userId, "profiles"]),
          dehydratedAt: ts,
          state: {
            data,
            dataUpdateCount: 1,
            dataUpdatedAt: ts,
            error: null,
            errorUpdateCount: 0,
            errorUpdatedAt: 0,
            fetchFailureCount: 0,
            fetchFailureReason: null,
            fetchMeta: null,
            isInvalidated: false,
            status: "success",
            fetchStatus: "idle",
          },
        }],
      },
    })

    const { communityCollectionSchemas } = await import("@/lib/community-db/schema")
    const spy = vi.spyOn(communityCollectionSchemas.profiles, "safeParse")
    try {
      await persister.persistClient(makeClient(rows, 1000))
      await persister.flushPendingPersist?.()
      const firstPassCalls = spy.mock.calls.length
      expect(firstPassCalls).toBe(20)

      spy.mockClear()
      const extraRow = { id: "p_20", name: "User 20", discriminator: "1020", avatar: null, avatarVersion: 0 }
      await persister.persistClient(makeClient([...rows, extraRow], 2000))
      await persister.flushPendingPersist?.()
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
      persister.stopPersisting()
    }
  })

  it("memoizes shouldPersistQuery per data object reference and short-circuits non-persisted keys", async () => {
    const { shouldPersistQuery } = await import("./query-persister")
    const { BUSINESS_SCHEMA_VERSION } = await import("@alook/shared/business-schema-version")
    const refPointersMod = await import("@/lib/community/messages/channel-ref-pointers")
    const spy = vi.spyOn(refPointersMod, "readChannelRefPointers")
    try {
      const nonPersistedKey = ["community", "ephemeral", "typing"]
      expect(shouldPersistQuery(nonPersistedKey, { anything: true })).toBe(false)
      expect(spy).not.toHaveBeenCalled()

      const refKey = ["community", "channel-ref-pointers"]
      const validData = { schemaVersion: BUSINESS_SCHEMA_VERSION, accountId: "u_memo", pointers: {} }
      expect(shouldPersistQuery(refKey, validData)).toBe(true)
      expect(spy).toHaveBeenCalledTimes(1)

      // Repeated dehydrate on the same object reference hits the WeakMap cache without re-parsing.
      expect(shouldPersistQuery(refKey, validData)).toBe(true)
      expect(spy).toHaveBeenCalledTimes(1)

      // Cloned queryKey array with the same object reference populates byKey memo map and hits it.
      const clonedRefKey = ["community", "channel-ref-pointers"]
      expect(shouldPersistQuery(clonedRefKey, validData)).toBe(true)
      expect(shouldPersistQuery(["community", "channel-ref-pointers"], validData)).toBe(true)
      expect(spy).toHaveBeenCalledTimes(2)

      // Non-object data falls through directly without touching WeakMap.
      expect(shouldPersistQuery(refKey, null)).toBe(false)

      // A new object reference re-validates cleanly.
      expect(shouldPersistQuery(refKey, { ...validData })).toBe(true)
      expect(spy).toHaveBeenCalledTimes(4)
    } finally {
      spy.mockRestore()
    }
  })
})
