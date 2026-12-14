import { createMigratedDb } from "../../../../../../shared/test/helpers/migrated-db"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { projectServerRailCommit, WS_EVENTS } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"

const fixture = vi.hoisted(() => ({
  db: undefined as Database | undefined,
  actorUserId: "u_owner_f4",
  actorKind: "human" as "human" | "bot",
}))

const mockBroadcastToUserSafe = vi.hoisted(() => vi.fn(async () => {}))
const mockBroadcastDeliveriesSafe = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutToChannel = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutToServerMembers = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutToUsers = vi.hoisted(() => vi.fn(async () => {}))
const mockPublishServerMemberLeaves = vi.hoisted(() => vi.fn(async () => {}))
const mockPushBotEventToMachine = vi.hoisted(() => vi.fn(async () => {}))

vi.mock("@/lib/db", () => ({
  getDb: () => fixture.db,
  getPrimaryDb: () => fixture.db,
}))

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({
    env: { DB: {}, COMMUNITY_MEDIA: { delete: vi.fn(async () => {}) } },
    ctx: { waitUntil: (_p: Promise<unknown>) => {} },
  }),
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: {
        env: { DB: {}, COMMUNITY_MEDIA: { delete: vi.fn(async () => {}) } },
        userId: fixture.actorUserId,
        email: `${fixture.actorUserId}@example.test`,
      },
    }),
  },
}))

vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({
    resolve: async () => ({
      context: {
        env: { DB: {}, COMMUNITY_MEDIA: { delete: vi.fn(async () => {}) } },
        actor: {
          kind: fixture.actorKind,
          userId: fixture.actorUserId,
          email: `${fixture.actorUserId}@example.test`,
        },
      },
    }),
  }),
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  broadcastToUserSafe: mockBroadcastToUserSafe,
  broadcastDeliveriesSafe: mockBroadcastDeliveriesSafe,
  fanOutToChannel: mockFanOutToChannel,
  fanOutToServerMembers: mockFanOutToServerMembers,
  fanOutToUsers: mockFanOutToUsers,
  publishServerMemberLeaves: mockPublishServerMemberLeaves,
  fanOutIdentityUpdate: vi.fn(async () => {}),
  fanOutProfileUpdate: vi.fn(async () => {}),
}))

vi.mock("@/lib/community/bots/bot-push", () => ({
  pushBotEventToMachine: mockPushBotEventToMachine,
  pushAgentModelSwitchToMachine: vi.fn(async () => {}),
  pushAgentProviderSwitchToMachine: vi.fn(async () => {}),
  pushAgentRuntimeConfigUpdateToMachine: vi.fn(async () => {}),
}))

import { POST as POST_SERVER_LEAVE } from "./[id]/leave/route"
import { DELETE as DELETE_SERVER_MEMBER } from "./[id]/members/[memberId]/route"
import { DELETE as DELETE_SERVER } from "./[id]/route"
import { DELETE as DELETE_CHANNEL_MEMBER } from "../channels/[id]/members/[userId]/route"
import { DELETE as DELETE_BOT } from "../bots/[id]/route"

async function putServerInFolderAndReorder(
  db: Database,
  userId: string,
  folderId: string,
  folderServerId: string,
  otherServerId: string,
) {
  const snap1 = await queries.communityServerRail.readServerRailSnapshot(db, userId)
  const created = projectServerRailCommit(
    snap1,
    {
      commands: [{ kind: "create-folder", clientId: "c1", name: "Folder", serverIds: [folderServerId] }],
    },
    () => folderId,
  )
  if (!created.ok) throw new Error(created.error)
  await queries.communityServerRail.applyServerRailProjection(db, userId, created.value)

  const snap2 = await queries.communityServerRail.readServerRailSnapshot(db, userId)
  const rest = (snap2.topOrder ?? []).filter(
    (entry) => !(entry.kind === "folder" && entry.id === folderId) && !(entry.kind === "server" && entry.id === otherServerId),
  )
  const reordered = projectServerRailCommit(
    snap2,
    {
      commands: [
        {
          kind: "reorder-top-level",
          entries: [
            { kind: "folder", id: folderId },
            { kind: "server", id: otherServerId },
            ...rest,
          ],
        },
      ],
    },
    () => "unused",
  )
  if (!reordered.ok) throw new Error(reordered.error)
  await queries.communityServerRail.applyServerRailProjection(db, userId, reordered.value)
}

describe("Suite 5: Server rail, folder, and bot channel follow cleanup round-trip (real migrated SQLite)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fixture.actorKind = "human"
    fixture.actorUserId = "u_owner_f4"
  })

  it("prunes rail entries, empty folders, and bot follows across server leave, kick, server delete, private/group-DM removal, and bot delete without resurrection", async () => {
    const { sqlite, db } = createMigratedDb()
    try {
      fixture.db = db
      sqlite.exec(`
        INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, discriminator) VALUES
          ('u_owner_f4', 'Owner', 'owner@example.test', 1, '2026-01-01', '2026-01-01', 0, '1001'),
          ('u_member_f4', 'Member', 'member@example.test', 1, '2026-01-01', '2026-01-01', 0, '1002');
        INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, available_runtimes, status, created_at, updated_at) VALUES
          ('m_owner', 'u_owner_f4', 'OwnerMac', 'o.local', 'darwin', 'arm64', '["codex"]', 'online', '2026-01-01', '2026-01-01'),
          ('m_member', 'u_member_f4', 'MemberMac', 'm.local', 'darwin', 'arm64', '["codex"]', 'online', '2026-01-01', '2026-01-01');
      `)

      const { botId: memberBotId } = await queries.communityBot.createBot(db, {
        ownerId: "u_member_f4",
        name: "MemberBot",
        machineId: "m_member",
        runtime: "codex",
      })
      const { botId: ownerBotId } = await queries.communityBot.createBot(db, {
        ownerId: "u_owner_f4",
        name: "OwnerBot",
        machineId: "m_owner",
        runtime: "codex",
      })

      const { server: serverA } = await queries.communityServer.createServer(db, {
        name: "ServerA",
        ownerId: "u_owner_f4",
      })
      const { server: serverB } = await queries.communityServer.createServer(db, {
        name: "ServerB",
        ownerId: "u_owner_f4",
      })
      const { server: serverC } = await queries.communityServer.createServer(db, {
        name: "ServerC",
        ownerId: "u_owner_f4",
      })

      const chA = await queries.communityChannel.createChannel(db, {
        serverId: serverA.id,
        name: "general-a",
        type: "text",
      })
      const chB = await queries.communityChannel.createChannel(db, {
        serverId: serverB.id,
        name: "general-b",
        type: "text",
      })
      const privCat = await queries.communityCategory.createCategory(db, {
        serverId: serverB.id,
        name: "PrivateCat",
        private: true,
        creatorId: "u_owner_f4",
      })
      const privB = await queries.communityChannel.createChannel(db, {
        serverId: serverB.id,
        categoryId: privCat.id,
        name: "secret-b",
        type: "text",
        creatorId: "u_owner_f4",
      })

      await queries.communityMember.addMember(db, { serverId: serverA.id, userId: "u_member_f4" })
      await queries.communityMember.addMember(db, { serverId: serverA.id, userId: memberBotId })
      await queries.communityMember.addMember(db, { serverId: serverB.id, userId: "u_member_f4" })
      await queries.communityMember.addMember(db, { serverId: serverB.id, userId: memberBotId })
      await queries.communityMember.addMember(db, { serverId: serverB.id, userId: ownerBotId })
      await queries.communityMember.addMember(db, { serverId: serverC.id, userId: "u_member_f4" })

      // 1. Leave serverA: member has serverA in folderA + reordered rail [folderA, serverB]; memberBot follows chA
      await putServerInFolderAndReorder(db, "u_member_f4", "folder_leave_a", serverA.id, serverB.id)
      await queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
        botId: memberBotId,
        channelId: chA.id,
        serverId: serverA.id,
      })

      vi.clearAllMocks()
      fixture.actorUserId = "u_member_f4"
      const leaveRes = await POST_SERVER_LEAVE(
        new NextRequest(`http://localhost/api/community/servers/${serverA.id}/leave`, { method: "POST" }),
        { params: Promise.resolve({ id: serverA.id }) } as any,
      )
      expect(leaveRes.status).toBe(204)

      // Folder deleted, rail JSON pruned (no folder_leave_a or serverA), bot follow deleted
      expect(
        sqlite.prepare("SELECT id FROM community_server_folder WHERE id = 'folder_leave_a'").all(),
      ).toEqual([])
      const railAfterLeave = JSON.parse(
        (sqlite.prepare("SELECT entries FROM community_server_rail WHERE user_id = 'u_member_f4'").get() as { entries: string }).entries,
      )
      expect(railAfterLeave).toEqual([
        { kind: "server", id: serverB.id },
        { kind: "server", id: serverC.id },
      ])
      expect(
        sqlite.prepare("SELECT * FROM community_bot_channel_follow WHERE bot_id = ? AND channel_id = ?").all(memberBotId, chA.id),
      ).toEqual([])
      expect(mockBroadcastToUserSafe).toHaveBeenCalledWith("u_member_f4", {
        type: WS_EVENTS.SERVER_RAIL_CHANGED,
      })
      expect(mockFanOutToChannel).toHaveBeenCalledWith(
        chA.id,
        expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: chA.id,
          serverId: serverA.id,
          botId: memberBotId,
          state: "unfollowed",
        }),
      )

      // Rejoin serverA: must append AFTER serverB (no resurrection of old position or follows)
      await queries.communityMember.addMember(db, { serverId: serverA.id, userId: "u_member_f4" })
      await queries.communityMember.addMember(db, { serverId: serverA.id, userId: memberBotId })
      const railAfterRejoin = await queries.communityServerRail.readServerRailSnapshot(db, "u_member_f4")
      expect(railAfterRejoin.topOrder).toEqual([
        { kind: "server", id: serverB.id },
        { kind: "server", id: serverC.id },
        { kind: "server", id: serverA.id },
      ])
      expect(await queries.communityBotFollow.hasBotChannelFollow(db, { botId: memberBotId, channelId: chA.id })).toBe(false)

      // 2. Kick member from serverA: cascades rail + empty folder + bot follow cleanup + WS events
      const memberARow = await queries.communityMember.getMember(db, serverA.id, "u_member_f4")
      await putServerInFolderAndReorder(db, "u_member_f4", "folder_kick_a", serverA.id, serverB.id)
      await queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
        botId: memberBotId,
        channelId: chA.id,
        serverId: serverA.id,
      })

      vi.clearAllMocks()
      fixture.actorUserId = "u_owner_f4"
      const kickRes = await DELETE_SERVER_MEMBER(
        new NextRequest(`http://localhost/api/community/servers/${serverA.id}/members/${memberARow!.id}`, {
          method: "DELETE",
        }),
        { params: Promise.resolve({ id: serverA.id, memberId: memberARow!.id }) } as any,
      )
      expect(kickRes.status).toBe(204)
      expect(
        sqlite.prepare("SELECT id FROM community_server_folder WHERE id = 'folder_kick_a'").all(),
      ).toEqual([])
      const railAfterKick = JSON.parse(
        (sqlite.prepare("SELECT entries FROM community_server_rail WHERE user_id = 'u_member_f4'").get() as { entries: string }).entries,
      )
      expect(railAfterKick.some((e: { id: string }) => e.id === serverA.id || e.id === "folder_kick_a")).toBe(false)
      expect(await queries.communityBotFollow.hasBotChannelFollow(db, { botId: memberBotId, channelId: chA.id })).toBe(false)
      expect(mockBroadcastToUserSafe).toHaveBeenCalledWith("u_member_f4", {
        type: WS_EVENTS.SERVER_RAIL_CHANGED,
      })
      expect(mockFanOutToChannel).toHaveBeenCalledWith(
        chA.id,
        expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          botId: memberBotId,
          channelId: chA.id,
          state: "unfollowed",
        }),
      )

      // 3. Server Delete (serverC): cleans orphaned empty folders AND prunes rail JSON for owner & member + SERVER_RAIL_CHANGED
      await putServerInFolderAndReorder(db, "u_owner_f4", "folder_owner_c", serverC.id, serverB.id)
      await putServerInFolderAndReorder(db, "u_member_f4", "folder_member_c", serverC.id, serverB.id)

      vi.clearAllMocks()
      fixture.actorUserId = "u_owner_f4"
      const deleteServerRes = await DELETE_SERVER(
        new NextRequest(`http://localhost/api/community/servers/${serverC.id}`, { method: "DELETE" }),
        { params: Promise.resolve({ id: serverC.id }) } as any,
      )
      expect(deleteServerRes.status).toBe(204)
      expect(
        sqlite.prepare("SELECT id FROM community_server_folder WHERE id IN ('folder_owner_c', 'folder_member_c')").all(),
      ).toEqual([])
      for (const uid of ["u_owner_f4", "u_member_f4"]) {
        const entries = JSON.parse(
          (sqlite.prepare("SELECT entries FROM community_server_rail WHERE user_id = ?").get(uid) as { entries: string }).entries,
        )
        expect(entries.some((e: { id: string }) => e.id === serverC.id || e.id === "folder_owner_c" || e.id === "folder_member_c")).toBe(false)
      }
      expect(mockFanOutToUsers).toHaveBeenCalledWith(
        expect.arrayContaining(["u_owner_f4", "u_member_f4"]),
        { type: WS_EVENTS.SERVER_RAIL_CHANGED },
      )

      // 4. Private channel removal (DELETE /channels/[id]/members/[userId]): clears bot follows on channel & child thread + BOT_FOLLOW_UPDATE
      await queries.communityChannel.createChannelMember(db, {
        channelId: privB.id,
        userId: memberBotId,
        relation: "access",
      })
      const privOpener = await queries.communityMessage.createMessage(db, {
        channelId: privB.id,
        authorId: "u_owner_f4",
        content: "Private thread root",
      })
      const privThread = await queries.communityChannel.createChannel(db, {
        serverId: serverB.id,
        name: "priv-thread",
        type: "thread",
        parentChannelId: privB.id,
        parentMessageId: privOpener.id,
        creatorId: "u_owner_f4",
      })
      await queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
        botId: memberBotId,
        channelId: privB.id,
        serverId: serverB.id,
      })
      await queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
        botId: memberBotId,
        channelId: privThread.id,
        serverId: serverB.id,
      })

      vi.clearAllMocks()
      fixture.actorUserId = "u_owner_f4"
      const removePrivRes = await DELETE_CHANNEL_MEMBER(
        new NextRequest(`http://localhost/api/community/channels/${privB.id}/members/${memberBotId}`, {
          method: "DELETE",
        }),
        { params: Promise.resolve({ id: privB.id, userId: memberBotId }) } as any,
      )
      expect(removePrivRes.status).toBe(204)
      expect(await queries.communityBotFollow.hasBotChannelFollow(db, { botId: memberBotId, channelId: privB.id })).toBe(false)
      expect(await queries.communityBotFollow.hasBotChannelFollow(db, { botId: memberBotId, channelId: privThread.id })).toBe(false)
      expect(mockBroadcastToUserSafe).toHaveBeenCalledWith(
        "u_owner_f4",
        expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: privB.id,
          botId: memberBotId,
          state: "unfollowed",
        }),
      )
      expect(mockBroadcastToUserSafe).toHaveBeenCalledWith(
        "u_owner_f4",
        expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: privThread.id,
          botId: memberBotId,
          state: "unfollowed",
        }),
      )

      // 5. Bot soft-delete (DELETE /bots/[id]): clears all bot follows + emits BOT_FOLLOW_UPDATE
      await queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
        botId: ownerBotId,
        channelId: chB.id,
        serverId: serverB.id,
      })
      vi.clearAllMocks()
      fixture.actorUserId = "u_owner_f4"
      const deleteBotRes = await DELETE_BOT(
        new NextRequest(`http://localhost/api/community/bots/${ownerBotId}`, { method: "DELETE" }),
        { params: Promise.resolve({ id: ownerBotId }) } as any,
      )
      expect(deleteBotRes.status).toBe(204)
      expect(
        sqlite.prepare("SELECT * FROM community_bot_channel_follow WHERE bot_id = ?").all(ownerBotId),
      ).toEqual([])
      expect(mockFanOutToChannel).toHaveBeenCalledWith(
        chB.id,
        expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: chB.id,
          serverId: serverB.id,
          botId: ownerBotId,
          state: "unfollowed",
        }),
      )

      expect(sqlite.pragma("foreign_key_check")).toEqual([])
    } finally {
      fixture.db = undefined
      sqlite.close()
    }
  })
})
