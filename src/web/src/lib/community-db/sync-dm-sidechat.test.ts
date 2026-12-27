import { QueryClient } from "@tanstack/react-query"
import { afterEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import {
  channelResourceFixture,
  dmListRowFixture,
  messageResourceFixture,
  profileResourceFixture,
} from "@/test/community-resource-fixtures"
import { normalizeThreadResources } from "@/lib/community/channels/forum-feed-window"
import { communityKeys } from "@/lib/query-keys"
import {
  createCommunityDbRegistry,
  registerCommunityDbRegistry,
  type CommunityDbRegistry,
} from "./collections"
import { canonicalChannelRow } from "./schema"
import {
  captureCommunityLiveSnapshotToken,
  ingestDms,
  ingestMessages,
  projectCommunityWsEventToDb,
  publishCommunityForumFeed,
  publishCommunityLiveSnapshot,
} from "./sync"
import { readCommunityCollectionRows } from "./write"

const registries: CommunityDbRegistry[] = []
const unregisters: Array<() => void> = []

async function createRegistry(preload = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const db = createCommunityDbRegistry(client, "viewer")
  if (preload) await db.preload()
  registries.push(db)
  unregisters.push(registerCommunityDbRegistry(db))
  return db
}

function emptyDmThreads(dmId: string) {
  return normalizeThreadResources(dmId, {
    contractVersion: BUSINESS_SCHEMA_VERSION,
    channelId: dmId,
    channel: channelResourceFixture({ id: dmId, serverId: null, type: "dm" }),
    threads: [],
    included: { messages: [], profiles: [], members: [], tags: [], participantCounts: [] },
    page: { nextCursor: null, hasMore: false },
  })
}

afterEach(async () => {
  for (const unregister of unregisters.splice(0)) unregister()
  for (const db of registries.splice(0)) await db.cleanup()
})

describe("DM sidechat authoritative pruning and live thread projection", () => {
  it("prunes stale DM child threads on authoritative ingestDms while preserving active, group-DM, and protected threads", async () => {
    const db = await createRegistry()
    const dmEmpty = dmListRowFixture({ id: "dm-empty", userId: "bot-empty", name: "EmptyBot", discriminator: "1001" })
    const dmActive = Object.assign(
      dmListRowFixture({ id: "dm-active", userId: "bot-active", name: "ActiveBot", discriminator: "1002" }),
      { hasSidechats: true },
    )
    const groupDm = {
      id: "gdm-keep",
      kind: "group_dm" as const,
      name: "Crew",
      creatorId: "viewer",
      preview: "",
      activityAt: "2026-10-09T00:00:00.000Z",
      unread: false,
      memberCount: 2,
      memberPreviews: [
        profileResourceFixture({ id: "viewer", name: "Viewer" }),
        profileResourceFixture({ id: "u-peer", name: "Peer" }),
      ],
      channel: channelResourceFixture({
        id: "gdm-keep",
        serverId: null,
        name: "Crew",
        type: "group_dm",
        creatorId: "viewer",
      }),
    }

    ingestDms(db, { conversations: [dmEmpty, dmActive, groupDm] })
    await db.collections.channels.utils.writeInsert([
      canonicalChannelRow(channelResourceFixture({
        id: "th-stale-ghost",
        serverId: null,
        type: "thread",
        parentChannelId: "dm-empty",
        name: "Deleted ghost",
      })),
      canonicalChannelRow(channelResourceFixture({
        id: "th-active-keep",
        serverId: null,
        type: "thread",
        parentChannelId: "dm-active",
        name: "Active chat",
      })),
      canonicalChannelRow(channelResourceFixture({
        id: "th-gdm-keep",
        serverId: null,
        type: "thread",
        parentChannelId: "gdm-keep",
        name: "Group thread",
      })),
    ])

    const olderToken = captureCommunityLiveSnapshotToken(db.queryClient)
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.child_create",
      parentChannelId: "dm-empty",
      parentMessageId: "m-fresh-opener",
      channel: {
        ...channelResourceFixture({
          id: "th-fresh-ws",
          serverId: null,
          type: "thread",
          parentChannelId: "dm-empty",
          parentMessageId: "m-fresh-opener",
          name: "Fresh chat",
        }),
        type: "thread" as const,
      },
    })

    await publishCommunityLiveSnapshot(db.queryClient, {
      snapshot: { kind: "dms", data: { conversations: [dmEmpty, dmActive, groupDm] } },
      proof: { kind: "structural", token: olderToken, signal: undefined },
    })
    expect(db.collections.channels.get("th-stale-ghost")).toBeUndefined()
    expect(db.collections.channels.get("th-active-keep")?.name).toBe("Active chat")
    expect(db.collections.channels.get("th-gdm-keep")?.name).toBe("Group thread")
    expect(db.collections.channels.get("th-fresh-ws")?.name).toBe("Fresh chat")

    // Protected non-archived child keeps hasSidechatsIds intact during an older empty fetch.
    db.queryClient.setQueryData(communityKeys.dms(), {
      ids: ["dm-empty", "dm-active"],
      hasSidechatsIds: ["dm-empty", "dm-active"],
    })
    await publishCommunityForumFeed(db.queryClient, "dm-empty", emptyDmThreads("dm-empty"), { token: olderToken })
    expect(db.queryClient.getQueryData(communityKeys.dms())).toEqual({
      ids: ["dm-empty", "dm-active"],
      hasSidechatsIds: ["dm-empty", "dm-active"],
    })

    // Fresh empty fetch removes th-fresh-ws and clears dm-empty from hasSidechatsIds.
    await publishCommunityForumFeed(
      db.queryClient,
      "dm-empty",
      emptyDmThreads("dm-empty"),
      { token: captureCommunityLiveSnapshotToken(db.queryClient) },
    )
    expect(db.collections.channels.get("th-fresh-ws")).toBeUndefined()
    expect(db.queryClient.getQueryData(communityKeys.dms())).toEqual({
      ids: ["dm-empty", "dm-active"],
      hasSidechatsIds: ["dm-active"],
    })
  })

  it("reads canonical collectionRows on unready collections and ignores archived protected children when clearing hasSidechats", async () => {
    // 1. Unready channels collection: writes go to query data only (collections.channels.values() is empty).
    const unreadyDb = await createRegistry(false)
    const dmCold = dmListRowFixture({ id: "dm-cold", userId: "bot-cold", name: "ColdBot", discriminator: "1004" })
    ingestDms(unreadyDb, { conversations: [dmCold] })
    const coldOlderToken = captureCommunityLiveSnapshotToken(unreadyDb.queryClient)
    projectCommunityWsEventToDb(unreadyDb.queryClient, {
      type: "community:channel.child_create",
      parentChannelId: "dm-cold",
      parentMessageId: "m-cold-1",
      channel: {
        ...channelResourceFixture({
          id: "th-cold-ws",
          serverId: null,
          type: "thread",
          parentChannelId: "dm-cold",
          parentMessageId: "m-cold-1",
          name: "Cold protected chat",
        }),
        type: "thread" as const,
      },
    })
    expect([...unreadyDb.collections.channels.values()]).toHaveLength(0)
    expect(readCommunityCollectionRows(unreadyDb, "channels").some((r) => r.id === "th-cold-ws")).toBe(true)

    unreadyDb.queryClient.setQueryData(communityKeys.dms(), { ids: ["dm-cold"], hasSidechatsIds: ["dm-cold"] })
    await publishCommunityForumFeed(unreadyDb.queryClient, "dm-cold", emptyDmThreads("dm-cold"), { token: coldOlderToken })
    // Must preserve hasSidechatsIds because collectionRows sees protected th-cold-ws in query data.
    expect(unreadyDb.queryClient.getQueryData(communityKeys.dms())).toEqual({
      ids: ["dm-cold"],
      hasSidechatsIds: ["dm-cold"],
    })

    // 2. Archived write-protected child must NOT keep hasSidechatsIds active.
    const readyDb = await createRegistry(true)
    const dmArch = dmListRowFixture({ id: "dm-arch", userId: "bot-arch", name: "ArchBot", discriminator: "1005" })
    ingestDms(readyDb, { conversations: [dmArch] })
    const archOlderToken = captureCommunityLiveSnapshotToken(readyDb.queryClient)
    projectCommunityWsEventToDb(readyDb.queryClient, {
      type: "community:channel.child_create",
      parentChannelId: "dm-arch",
      parentMessageId: "m-arch-1",
      channel: {
        ...channelResourceFixture({
          id: "th-archived-ws",
          serverId: null,
          type: "thread",
          parentChannelId: "dm-arch",
          parentMessageId: "m-arch-1",
          name: "Archived chat",
          archived: true,
        }),
        type: "thread" as const,
      },
    })
    readyDb.queryClient.setQueryData(communityKeys.dms(), { ids: ["dm-arch"], hasSidechatsIds: ["dm-arch"] })
    await publishCommunityForumFeed(readyDb.queryClient, "dm-arch", emptyDmThreads("dm-arch"), { token: archOlderToken })
    expect(readyDb.collections.channels.get("th-archived-ws")?.archived).toBe(true)
    expect(readyDb.queryClient.getQueryData(communityKeys.dms())).toEqual({ ids: ["dm-arch"] })
  })

  it("projects thread metadata from live DM messages when parent.type is dm", async () => {
    const db = await createRegistry()
    ingestDms(db, {
      conversations: [dmListRowFixture({ id: "dm-live-thread", userId: "bot-1", name: "Helper", discriminator: "1003" })],
    })
    const opener = messageResourceFixture({
      id: "m-dm-opener",
      channelId: "dm-live-thread",
      authorId: "viewer",
      seq: 1,
      thread: {
        id: "th-dm-from-msg",
        name: "Live sidechat",
        messageCount: 1,
        lastReplyAt: "2026-10-09T00:05:00.000Z",
        creatorId: "viewer",
        createdAt: "2026-10-09T00:05:00.000Z",
      },
    })
    ingestMessages(db, "dm-live-thread", [opener], [profileResourceFixture({ id: "viewer", name: "Viewer" })])
    expect(db.collections.channels.get("th-dm-from-msg")).toMatchObject({
      id: "th-dm-from-msg",
      type: "thread",
      serverId: null,
      parentChannelId: "dm-live-thread",
      name: "Live sidechat",
    })
  })
})
