import { createMigratedDb } from "../../../../../../shared/test/helpers/migrated-db"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { queries, type Database } from "@alook/shared"

const fixture = vi.hoisted(() => ({
  db: undefined as Database | undefined,
  ownerId: "owner_bio_rt",
  botId: "",
  machineId: "machine_bio_rt",
}))

const mockFanOutProfileUpdate = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutStatusUpdate = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutIdentityUpdate = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutToServerMembers = vi.hoisted(() => vi.fn(async () => {}))
const mockPushBotEventToMachine = vi.hoisted(() => vi.fn(async () => {}))

vi.mock("@/lib/db", () => ({
  getDb: () => fixture.db,
  getPrimaryDb: () => fixture.db,
}))

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({
    env: { DB: {} },
    ctx: { waitUntil: (_p: Promise<unknown>) => {} },
  }),
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: {
        env: { DB: {} },
        userId: fixture.ownerId,
        email: "owner@example.test",
      },
    }),
  },
}))

vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({
    resolve: async (req: NextRequest) => {
      const asBot = req.headers.get("x-test-actor") === "bot"
      return {
        context: {
          env: { DB: {} },
          actor: asBot
            ? {
                kind: "bot" as const,
                userId: fixture.botId,
                ownerUserId: fixture.ownerId,
                machineId: fixture.machineId,
                isActive: true,
              }
            : {
                kind: "human" as const,
                userId: fixture.ownerId,
                email: "owner@example.test",
              },
        },
      }
    },
  }),
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutProfileUpdate: mockFanOutProfileUpdate,
  fanOutStatusUpdate: mockFanOutStatusUpdate,
  fanOutIdentityUpdate: mockFanOutIdentityUpdate,
  fanOutToServerMembers: mockFanOutToServerMembers,
}))

vi.mock("@/lib/community/bots/bot-push", () => ({
  pushBotEventToMachine: mockPushBotEventToMachine,
  pushAgentModelSwitchToMachine: vi.fn(async () => {}),
  pushAgentProviderSwitchToMachine: vi.fn(async () => {}),
  pushAgentRuntimeConfigUpdateToMachine: vi.fn(async () => {}),
}))

import { GET as GET_BOTS } from "./route"
import { PATCH as PATCH_BOT } from "./[id]/route"
import { PATCH as PATCH_SELF_PROFILE } from "../users/me/profile/route"
import { GET as GET_USER_PROFILE } from "../users/[userId]/profile/route"

describe("Suite 1: Bot bio bidirectional cross-endpoint round-trip (real migrated SQLite)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("keeps profile, bots list, machine list, wake candidates, fanout, and mirror columns aligned across owner and bot writes including clearing to empty string", async () => {
    const { sqlite, db } = createMigratedDb()
    try {
      fixture.db = db
      sqlite.exec(`
        INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, discriminator)
        VALUES ('${fixture.ownerId}', 'Owner', 'owner@example.test', 1, '2026-01-01', '2026-01-01', 0, '6185');
        INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, available_runtimes, status, created_at, updated_at)
        VALUES ('${fixture.machineId}', '${fixture.ownerId}', 'Mac', 'mac.local', 'darwin', 'arm64', '["codex"]', 'online', '2026-01-01', '2026-01-01');
      `)

      const { botId } = await queries.communityBot.createBot(db, {
        ownerId: fixture.ownerId,
        name: "Livia",
        machineId: fixture.machineId,
        runtime: "codex",
        description: "Initial bio",
      })
      fixture.botId = botId

      const assertAllReadsEqual = async (expectedBio: string) => {
        const profileRes = await GET_USER_PROFILE(
          new NextRequest(`http://localhost/api/community/users/${botId}/profile`),
          { params: Promise.resolve({ userId: botId }) } as any,
        )
        expect(profileRes.status).toBe(200)
        const profileJson = await profileRes.json()
        expect(profileJson.aboutMe).toBe(expectedBio)

        const botsRes = await GET_BOTS(new NextRequest("http://localhost/api/community/bots"))
        expect(botsRes.status).toBe(200)
        const botsJson = await botsRes.json()
        expect(botsJson.bots).toHaveLength(1)
        expect(botsJson.bots[0].description).toBe(expectedBio)

        const machineBots = await queries.communityBot.listBotsForMachine(db, fixture.machineId)
        expect(machineBots).toHaveLength(1)
        expect(machineBots[0]!.description).toBe(expectedBio)

        const wakeCandidates = await queries.communityBot.findWakeCandidates(db, {
          recipients: [botId],
          channelId: "ch_wake_check",
          newSeq: 1,
        })
        expect(wakeCandidates).toHaveLength(1)
        expect(wakeCandidates[0]!.instruction).toBe(expectedBio)

        const dbRow = sqlite
          .prepare(
            `SELECT p.about_me AS aboutMe, b.instruction AS instruction
             FROM community_user_profile p
             JOIN community_bot_binding b ON b.user_id = p.user_id
             WHERE p.user_id = ?`,
          )
          .get(botId) as { aboutMe: string; instruction: string }
        expect(dbRow).toEqual({ aboutMe: expectedBio, instruction: expectedBio })
      }

      await assertAllReadsEqual("Initial bio")

      // Direction 1: Owner updates bio via PATCH /api/community/bots/[id]
      vi.clearAllMocks()
      const ownerPatchRes = await PATCH_BOT(
        new NextRequest(`http://localhost/api/community/bots/${botId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ description: "Owner-updated bio" }),
        }),
        { params: Promise.resolve({ id: botId }) } as any,
      )
      expect(ownerPatchRes.status).toBe(200)
      await assertAllReadsEqual("Owner-updated bio")
      expect(mockFanOutProfileUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: botId, aboutMe: "Owner-updated bio" }),
      )
      expect(mockPushBotEventToMachine).toHaveBeenCalledWith(
        expect.anything(),
        fixture.machineId,
        expect.objectContaining({
          type: "bot:updated",
          botId,
          description: "Owner-updated bio",
        }),
      )

      // Direction 2: Bot self-updates bio via PATCH /api/community/users/me/profile
      vi.clearAllMocks()
      const botPatchRes = await PATCH_SELF_PROFILE(
        new NextRequest("http://localhost/api/community/users/me/profile", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "x-test-actor": "bot",
          },
          body: JSON.stringify({ aboutMe: "Bot self-updated bio" }),
        }),
      )
      expect(botPatchRes.status).toBe(200)
      await assertAllReadsEqual("Bot self-updated bio")
      expect(mockFanOutProfileUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: botId, aboutMe: "Bot self-updated bio" }),
      )
      expect(mockPushBotEventToMachine).toHaveBeenCalledWith(
        expect.anything(),
        fixture.machineId,
        expect.objectContaining({
          type: "bot:updated",
          botId,
          description: "Bot self-updated bio",
        }),
      )

      // Direction 2 clear: Bot clears bio to ""
      vi.clearAllMocks()
      const botClearRes = await PATCH_SELF_PROFILE(
        new NextRequest("http://localhost/api/community/users/me/profile", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "x-test-actor": "bot",
          },
          body: JSON.stringify({ aboutMe: "" }),
        }),
      )
      expect(botClearRes.status).toBe(200)
      await assertAllReadsEqual("")
      expect(mockFanOutProfileUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: botId, aboutMe: "" }),
      )
      expect(mockPushBotEventToMachine).toHaveBeenCalledWith(
        expect.anything(),
        fixture.machineId,
        expect.objectContaining({
          type: "bot:updated",
          botId,
          description: undefined,
        }),
      )

      // Re-set then Direction 1 clear: Owner clears bio to ""
      await PATCH_SELF_PROFILE(
        new NextRequest("http://localhost/api/community/users/me/profile", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "x-test-actor": "bot",
          },
          body: JSON.stringify({ aboutMe: "Temporary bio" }),
        }),
      )
      vi.clearAllMocks()
      const ownerClearRes = await PATCH_BOT(
        new NextRequest(`http://localhost/api/community/bots/${botId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ description: "" }),
        }),
        { params: Promise.resolve({ id: botId }) } as any,
      )
      expect(ownerClearRes.status).toBe(200)
      await assertAllReadsEqual("")
      expect(mockFanOutProfileUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: botId, aboutMe: "" }),
      )
      expect(mockPushBotEventToMachine).toHaveBeenCalledWith(
        expect.anything(),
        fixture.machineId,
        expect.objectContaining({
          type: "bot:updated",
          botId,
          description: undefined,
        }),
      )

      expect(sqlite.pragma("foreign_key_check")).toEqual([])
    } finally {
      fixture.db = undefined
      sqlite.close()
    }
  })
})
