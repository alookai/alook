import { beforeEach, describe, it, expect, vi } from "vitest"
import { createSelectMock as makeSelectChain } from "../helpers/mock-db"
import { eq } from "drizzle-orm"
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3"
import Sqlite from "better-sqlite3"
import { communityAgentRunnerKey, communityBotBinding } from "../../src/db/community-machine-schema"
import { communityBotDailyTokenUsage, communityServer, communityServerMember } from "../../src/db/community-schema"
import { user } from "../../src/db/schema"
import * as q from "../../src/db/queries/community/bot"
import { createMigratedDb } from "../helpers/migrated-db"
import { communityBotSyntheticEmail } from "../../src/constants"
import { CommunityBotCreateRequestSchema, CommunityBotPatchRequestSchema, CommunityServerOnboardRequestSchema } from "../../src/schemas"

const opaqueAllocation = vi.hoisted(() => ({ next: vi.fn(() => "0042") }))
vi.mock("../../src/lib/discriminator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/discriminator")>()
  return { ...actual, computeDiscriminator: opaqueAllocation.next }
})

beforeEach(() => {
  opaqueAllocation.next.mockReset().mockReturnValue("0042")
})

function createMigratedDatabase() {
  const { sqlite, db, batch, errors } = createMigratedDb()
  try {
    sqlite.exec(`
      INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator)
        VALUES ('owner_1','Owner','owner@example.test',1,'2026-01-01','2026-01-01',0,NULL,'9999');
      INSERT INTO community_machine
        (id,user_id,display_name,hostname,platform,arch,available_runtimes,status,created_at,updated_at)
        VALUES ('machine_1','owner_1','Work Mac','host','darwin','arm64','[{"id":"codex","status":"healthy"}]','online','2026-01-01','2026-01-01');
      UPDATE product_plan_entitlement SET value_json='10' WHERE entitlement_key='bots.max';
    `)
    return { sqlite, db, batch, errors }
  } catch (error) {
    sqlite.close()
    throw error
  }
}


describe("communityBotSyntheticEmail", () => {
  it("lowercases + uses bots.alook.local domain", () => {
    const email = communityBotSyntheticEmail("ABC123")
    expect(email).toBe("bot-abc123@bots.alook.local")
  })
  it("is injective on userId — different ids → different emails", () => {
    expect(communityBotSyntheticEmail("a")).not.toBe(communityBotSyntheticEmail("b"))
  })
})

describe("createBot", () => {
  it("writes a discriminator for the bot user row", async () => {
    const { sqlite, db, batch, errors } = createMigratedDatabase()
    try {
      const result = await q.createBot(db, {
        ownerId: "owner_1", name: "helper", description: "does things",
        machineId: "machine_1", runtime: "codex",
      })
      expect(result.discriminator).toBe("0042")
      expect(result.discriminator).toMatch(/^\d{4}$/)
      expect(sqlite.prepare("SELECT id,name,ownerUserId,discriminator,image,avatarVersion FROM user WHERE id=?").get(result.botId))
        .toEqual({ id: result.botId, name: "helper", ownerUserId: "owner_1", discriminator: "0042", image: null, avatarVersion: 0 })
      expect(sqlite.prepare("SELECT user_id,machine_id,runtime,instruction FROM community_bot_binding WHERE user_id=?").get(result.botId))
        .toEqual({ user_id: result.botId, machine_id: "machine_1", runtime: "codex", instruction: "" })
      expect(sqlite.prepare("SELECT user_id,about_me FROM community_user_profile WHERE user_id=?").get(result.botId))
        .toEqual({ user_id: result.botId, about_me: "does things" })
      expect(batch).toHaveBeenCalledOnce()
      expect(batch.mock.calls[0]![0]).toHaveLength(3)
      expect(errors).toEqual([])
      expect(sqlite.pragma("foreign_key_check")).toEqual([])
    } finally { sqlite.close() }
  })

  it("retries the whole batch after a real collision and returns the stored identity", async () => {
    const { sqlite, db, batch, errors } = createMigratedDatabase()
    try {
      sqlite.exec(`INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator)
        VALUES ('collision','helper','collision@example.test',1,'2026-01-01','2026-01-01',0,NULL,'0042')`)
      opaqueAllocation.next.mockReturnValueOnce("0042").mockReturnValue("0099")
      const result = await q.createBot(db, {
        ownerId: "owner_1", name: "helper", description: "does things",
        machineId: "machine_1", runtime: "codex",
      })
      expect(errors).toHaveLength(1)
      expect(errors[0]).toMatchObject({ code: "SQLITE_CONSTRAINT_UNIQUE" })
      expect(batch.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(batch.mock.calls.every(([statements]) => statements.length === 3)).toBe(true)
      expect(result.discriminator).toBe("0099")
      expect(sqlite.prepare("SELECT id,discriminator,ownerUserId FROM user WHERE isBot=1").all())
        .toEqual([{ id: result.botId, discriminator: "0099", ownerUserId: "owner_1" }])
      expect(sqlite.prepare("SELECT user_id,instruction FROM community_bot_binding").all())
        .toEqual([{ user_id: result.botId, instruction: "" }])
      expect(sqlite.prepare("SELECT user_id,about_me FROM community_user_profile WHERE user_id=?").all(result.botId))
        .toEqual([{ user_id: result.botId, about_me: "does things" }])
      expect(sqlite.prepare("SELECT id,name,discriminator FROM user WHERE id='collision'").get())
        .toEqual({ id: "collision", name: "helper", discriminator: "0042" })
      expect(sqlite.pragma("foreign_key_check")).toEqual([])
      const collision = errors[0] as Error & { code: string }
      console.info("native-bot-create-collision", { code: collision.code, message: collision.message, attempts: batch.mock.calls.length })
    } finally { sqlite.close() }
  })

  it("rethrows a non-unique-constraint db.batch failure without retrying", async () => {
    const otherErr = new Error("D1_ERROR: disk I/O error")
    const db = {
      insert: vi.fn(() => ({
        values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(() => ({ __stmt: "profile" })) })),
      })),
      batch: vi.fn().mockRejectedValue(otherErr),
    }

    await expect(
      q.createBot(db as never, {
        ownerId: "owner_1",
        name: "helper",
        description: "does things",
        machineId: "machine_1",
        runtime: "codex",
      }),
    ).rejects.toBe(otherErr)
    expect(db.batch).toHaveBeenCalledOnce()
  })
})

describe("bot runtime-config read projections", () => {
  const storedBot = {
    id: "bot_1",
    name: "helper",
    discriminator: "1234",
    image: null,
    avatarVersion: null,
    ownerUserId: "owner_1",
    description: "does things",
    createdAt: "2026-08-29T00:00:00.000Z",
    updatedAt: "2026-08-29T00:00:00.000Z",
    lastRefreshContextAt: null,
    machineId: "machine_1",
    runtime: "codex",
    modelName: "gpt-5",
    reasoningEffort: "high",
    runtimeConfigRevision: 7,
    isActive: true,
    allowRemoteMachines: true,
  }

  function makeOwnerListChain(rows: unknown[]) {
    const chain: any = {}
    chain.select = vi.fn(() => chain)
    chain.from = vi.fn(() => chain)
    chain.innerJoin = vi.fn(() => chain)
    chain.leftJoin = vi.fn(() => chain)
    chain.where = vi.fn(() => Promise.resolve(rows))
    return chain
  }

  function makeLimitedReadChain(rows: unknown[]) {
    const chain: any = {}
    chain.select = vi.fn(() => chain)
    chain.from = vi.fn(() => chain)
    chain.leftJoin = vi.fn(() => chain)
    chain.innerJoin = vi.fn(() => chain)
    chain.where = vi.fn(() => chain)
    chain.limit = vi.fn(() => Promise.resolve(rows))
    return chain
  }

  it("returns reasoning effort and revision when listing an owner's bots", async () => {
    await expect(q.listBotsForOwner(makeOwnerListChain([{ ...storedBot, machineStatus: "online", statusEmoji: "⚡", statusText: "Working on it" }]), "owner_1")).resolves.toEqual([
      { ...storedBot, presence: "online", statusEmoji: "⚡", statusText: "Working on it", tokenUsageTimeZone: null },
    ])
  })

  it("projects inactive bots offline even while their bound machine is online", async () => {
    await expect(q.listBotsForOwner(makeOwnerListChain([
      { ...storedBot, isActive: false, machineStatus: "online" },
    ]), "owner_1")).resolves.toEqual([
      { ...storedBot, isActive: false, presence: "offline", statusEmoji: null, statusText: null, tokenUsageTimeZone: null },
    ])
  })

  it("returns reasoning effort and revision from the owner-scoped lookup", async () => {
    await expect(q.getBotOwnedBy(makeLimitedReadChain([storedBot]), "bot_1", "owner_1")).resolves.toEqual(
      { ...storedBot, avatarObjectKey: undefined },
    )
  })

  it("returns reasoning effort and revision in a ready wake context", async () => {
    await expect(q.getBotWakeContext(makeLimitedReadChain([{ ...storedBot, isBot: true, deletedAt: null }]), "bot_1"))
      .resolves.toEqual({
        state: "ready",
        botUserId: "bot_1",
        name: "helper",
        discriminator: "1234",
        machineId: "machine_1",
        runtime: "codex",
        modelName: "gpt-5",
        reasoningEffort: "high",
        runtimeConfigRevision: 7,
        ownerUserId: "owner_1",
      })
  })

  it("returns the owner binding state and stops wake resolution for an inactive bot", async () => {
    const inactive = { ...storedBot, isBot: true, deletedAt: null, isActive: false }

    await expect(q.getBotBindingWithOwner(makeLimitedReadChain([inactive]), "bot_1"))
      .resolves.toEqual({
        machineId: "machine_1",
        runtime: "codex",
        ownerUserId: "owner_1",
        name: "helper",
        discriminator: "1234",
        isActive: false,
      })
    await expect(q.getBotWakeContext(makeLimitedReadChain([inactive]), "bot_1"))
      .resolves.toEqual({ state: "bot_inactive" })
  })
})

describe("getBotBinding", () => {
  it("returns the full runtime binding when it exists", async () => {
    const chain = makeSelectChain([{ machineId: "machine_1", runtime: "codex", modelName: null, isActive: true, machineTimeZone: "Asia/Shanghai" }])
    const result = await q.getBotBinding(chain, "bot_1")
    expect(result).toEqual({
      machineId: "machine_1",
      runtime: "codex",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
      isActive: true,
      allowRemoteMachines: true,
      machineTimeZone: "Asia/Shanghai",
    })
  })

  it("surfaces a stored modelName", async () => {
    const chain = makeSelectChain([{ machineId: "machine_1", runtime: "claude", modelName: "claude-opus-4-6", isActive: false }])
    const result = await q.getBotBinding(chain, "bot_1")
    expect(result).toEqual({
      machineId: "machine_1",
      runtime: "claude",
      modelName: "claude-opus-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 0,
      isActive: false,
      allowRemoteMachines: true,
      machineTimeZone: null,
    })
  })

  it("returns null when no binding row matches", async () => {
    const chain = makeSelectChain([])
    const result = await q.getBotBinding(chain, "ghost_bot")
    expect(result).toBeNull()
  })
})

it("resolves bot binding, wake and owner-scoped membership on the migrated schema", async () => {
  const { sqlite, db } = createMigratedDatabase()
  try {
    await db.insert(user).values([
      { id: "other-owner", name: "Other owner", email: "other-owner@example.test" },
      { id: "ready-bot", name: "Ready", email: "ready-bot@example.test", discriminator: "0123", isBot: true, ownerUserId: "owner_1" },
      { id: "unbound-bot", name: "Unbound", email: "unbound-bot@example.test", isBot: true, ownerUserId: "owner_1" },
      { id: "deleted-bot", name: "Deleted", email: "deleted-bot@example.test", isBot: true, ownerUserId: "owner_1", deletedAt: "2026-01-02" },
    ]).run()
    await db.insert(communityBotBinding).values([
      { userId: "ready-bot", machineId: "machine_1", runtime: "codex", modelName: "gpt-5", reasoningEffort: "high", runtimeConfigRevision: 7 },
      { userId: "deleted-bot", machineId: "machine_1", runtime: "codex" },
    ]).run()
    await db.insert(communityServer).values({ id: "server", name: "Server", ownerId: "owner_1" }).run()
    await db.insert(communityServerMember).values({ serverId: "server", userId: "ready-bot" }).run()

    await expect(q.getBotBindingWithOwner(db, "ready-bot")).resolves.toEqual({
      machineId: "machine_1", runtime: "codex", ownerUserId: "owner_1",
      name: "Ready", discriminator: "0123", isActive: true,
    })
    await expect(q.getBotBindingWithOwner(db, "unbound-bot")).resolves.toBeNull()
    await expect(q.getBotBindingWithOwner(db, "deleted-bot")).resolves.toBeNull()
    await expect(q.getBotWakeContext(db, "ready-bot")).resolves.toEqual({
      state: "ready", botUserId: "ready-bot", name: "Ready", discriminator: "0123",
      machineId: "machine_1", runtime: "codex", modelName: "gpt-5", reasoningEffort: "high",
      runtimeConfigRevision: 7, ownerUserId: "owner_1",
    })
    await expect(q.getBotWakeContext(db, "unbound-bot")).resolves.toEqual({ state: "bot_unbound" })
    await expect(q.getBotWakeContext(db, "deleted-bot")).resolves.toEqual({ state: "bot_deleted" })
    await expect(q.listBotServerMemberships(db, "ready-bot", "owner_1")).resolves.toEqual(["server"])
    await expect(q.listBotServerMemberships(db, "ready-bot", "other-owner")).resolves.toEqual([])
    await expect(q.listBotsBoundToMachine(db, "machine_1", "owner_1")).resolves.toEqual([{ id: "ready-bot", name: "Ready" }])
    await expect(q.listBotsBoundToMachine(db, "machine_1", "other-owner")).resolves.toEqual([])
    await expect(q.listBotsBoundToMachine(db, "missing-machine", "owner_1")).resolves.toEqual([])
    await expect(q.updateBotAllowRemoteMachines(db, "ready-bot", "other-owner", false)).resolves.toBe(false)
    await expect(q.updateBotAllowRemoteMachines(db, "ready-bot", "owner_1", false)).resolves.toBe(true)
    await expect(q.getBotOwnedBy(db, "ready-bot", "owner_1")).resolves.toMatchObject({ allowRemoteMachines: false })
  } finally {
    sqlite.close()
  }
})

describe("getMachineForOwner", () => {
  it("returns null when the owner-scoped machine lookup has no row", async () => {
    await expect(q.getMachineForOwner(makeSelectChain([]), "machine_1", "owner_1")).resolves.toBeNull()
  })

  it("normalizes legacy strings and valid objects while dropping malformed entries", async () => {
    const db = makeSelectChain([{
      id: "machine_1",
      availableRuntimes: [
        "codex",
        "",
        { id: "claude", status: "unhealthy", lastError: "missing credentials" },
        { id: "bad runtime", status: "healthy" },
        null,
      ],
    }])

    await expect(q.getMachineForOwner(db, "machine_1", "owner_1")).resolves.toEqual({
      id: "machine_1",
      availableRuntimes: [
        { id: "codex", status: "healthy" },
        { id: "claude", status: "unhealthy", lastError: "missing credentials" },
      ],
    })
  })
})

it("persists owner-scoped avatar, refresh and deletion for only the target bot", async () => {
  const { sqlite, db } = createMigratedDatabase()
  try {
    const ownerId = "owner_1"
    const machineId = "machine_1"
    const runtime = "codex-cli"
    const { botId } = await q.createBot(db, { ownerId, machineId, runtime, name: "Target", description: "target instruction" })
    const { botId: neighbor } = await q.createBot(db, { ownerId, machineId, runtime, name: "Neighbor" })
    await db.insert(user).values({ id: "other-owner", name: "Other", email: "other-owner@example.test" }).run()
    await db.insert(communityServer).values({ id: "server", name: "Server", ownerId }).run()
    await db.insert(communityServerMember).values([botId, neighbor].map(userId => ({ serverId: "server", userId }))).run()
    await db.insert(communityAgentRunnerKey).values([botId, neighbor].map(agentId => ({
      userId: ownerId, machineId, agentId, runnerKeyHash: "hash-" + agentId, doName: "runner-" + agentId,
    }))).run()

    const avatar = { objectKey: "avatar-v1.jpg", stableUrl: "/avatar.jpg" }
    await expect(q.publishOwnedBotAvatar(db, botId, "other-owner", avatar)).resolves.toBeNull()
    await expect(q.publishOwnedBotAvatar(db, botId, ownerId, avatar)).resolves.toEqual({
      previous: { avatarVersion: 0, avatarObjectKey: null },
      current: { id: botId, image: avatar.stableUrl, avatarVersion: 1, avatarObjectKey: avatar.objectKey },
    })
    await expect(q.updateBot(db, botId, "other-owner", { name: "Wrong" })).resolves.toBeNull()
    await expect(q.updateBot(db, botId, ownerId, { name: "Renamed" })).resolves.toMatchObject({
      name: "Renamed", description: "target instruction", avatarVersion: 1, image: avatar.stableUrl,
    })
    const refreshedAt = "2026-09-07T06:00:00Z"
    await q.touchBotRefreshContext(db, botId, refreshedAt)

    await expect(q.softDeleteBot(db, botId, "other-owner")).resolves.toBe(false)
    await expect(q.getBotBinding(db, botId)).resolves.toMatchObject({ machineId })
    await expect(q.listBotServerMemberships(db, botId, ownerId)).resolves.toEqual(["server"])
    const [before] = await db.select().from(communityAgentRunnerKey).where(eq(communityAgentRunnerKey.agentId, botId))
    expect(before?.revokedAt).toBeNull()
    await expect(q.softDeleteBot(db, botId, ownerId)).resolves.toBe(true)
    await expect(q.softDeleteBot(db, botId, ownerId)).resolves.toBe(false)
    await q.touchBotRefreshContext(db, botId, "2026-09-08T06:00:00Z")

    const [removed] = await db.select().from(user).where(eq(user.id, botId))
    expect(removed).toMatchObject({ deletedAt: expect.any(String), lastRefreshContextAt: refreshedAt })
    await expect(q.getBotBinding(db, botId)).resolves.toBeNull()
    await expect(q.listBotServerMemberships(db, botId, ownerId)).resolves.toEqual([])
    await expect(q.getLiveBotAvatar(db, botId)).resolves.toBeNull()
    const [revoked] = await db.select().from(communityAgentRunnerKey).where(eq(communityAgentRunnerKey.agentId, botId))
    expect(revoked?.revokedAt).toBe(removed?.deletedAt)
    await expect(q.getBotBinding(db, neighbor)).resolves.toMatchObject({ machineId })
    await expect(q.listBotServerMemberships(db, neighbor, ownerId)).resolves.toEqual(["server"])
    const [retained] = await db.select().from(communityAgentRunnerKey).where(eq(communityAgentRunnerKey.agentId, neighbor))
    expect(retained?.revokedAt).toBeNull()
  } finally {
    sqlite.close()
  }
})

describe("updateBotRuntimeConfig", () => {
  function createDatabase() {
    const sqlite = new Sqlite(":memory:")
    sqlite.exec(`
      CREATE TABLE user (
        id TEXT PRIMARY KEY,
        isBot INTEGER NOT NULL DEFAULT 0,
        ownerUserId TEXT,
        deletedAt TEXT
      );
      CREATE TABLE community_bot_binding (
        user_id TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        instruction TEXT NOT NULL DEFAULT '',
        model_name TEXT,
        reasoning_effort TEXT,
        runtime_config_revision INTEGER NOT NULL DEFAULT 0,
        model_observation TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO user (id, isBot, ownerUserId, deletedAt)
      VALUES ('bot_1', 1, 'owner_1', NULL);
      INSERT INTO community_bot_binding (
        user_id, machine_id, runtime, instruction, model_name,
        reasoning_effort, runtime_config_revision, created_at
      ) VALUES (
        'bot_1', 'machine_1', 'codex', '', 'gpt-old',
        'low', 4, '2026-08-29T00:00:00.000Z'
      );
    `)
    return { sqlite, db: drizzleSqlite(sqlite) }
  }

  it("atomically replaces the full tuple and increments one server revision", async () => {
    const { sqlite, db } = createDatabase()
    try {
      await expect(q.updateBotRuntimeConfig(db as never, "bot_1", "owner_1", {
        runtime: "codex",
        modelName: "gpt-new",
        reasoningEffort: "xhigh",
      })).resolves.toEqual({ runtimeConfigRevision: 5 })
      expect(sqlite.prepare(`
        SELECT runtime, model_name AS modelName,
               reasoning_effort AS reasoningEffort,
               runtime_config_revision AS runtimeConfigRevision
        FROM community_bot_binding WHERE user_id = 'bot_1'
      `).get()).toEqual({
        runtime: "codex",
        modelName: "gpt-new",
        reasoningEffort: "xhigh",
        runtimeConfigRevision: 5,
      })
    } finally {
      sqlite.close()
    }
  })

  it("persists a parameterized ACP model value byte-for-byte", async () => {
    const { sqlite, db } = createDatabase()
    const exactValue = "grok-4.6[effort=high,fast=true]"
    try {
      await expect(q.updateBotRuntimeConfig(db as never, "bot_1", "owner_1", {
        runtime: "cursor",
        modelName: exactValue,
        reasoningEffort: null,
      })).resolves.toEqual({ runtimeConfigRevision: 5 })
      expect(sqlite.prepare(`
        SELECT runtime, model_name AS modelName
        FROM community_bot_binding WHERE user_id = 'bot_1'
      `).get()).toEqual({ runtime: "cursor", modelName: exactValue })
    } finally {
      sqlite.close()
    }
  })

  it("does not change the tuple or revision for a different owner", async () => {
    const { sqlite, db } = createDatabase()
    try {
      await expect(q.updateBotRuntimeConfig(db as never, "bot_1", "owner_2", {
        runtime: "claude",
        modelName: "foreign-model",
        reasoningEffort: "max",
      })).resolves.toBeNull()
      expect(sqlite.prepare(`
        SELECT runtime, model_name AS modelName,
               reasoning_effort AS reasoningEffort,
               runtime_config_revision AS runtimeConfigRevision
        FROM community_bot_binding WHERE user_id = 'bot_1'
      `).get()).toEqual({
        runtime: "codex",
        modelName: "gpt-old",
        reasoningEffort: "low",
        runtimeConfigRevision: 4,
      })
    } finally {
      sqlite.close()
    }
  })
})

describe("listBotsForMachine", () => {
  it("allows local configuration of inactive bots only when explicitly requested, retaining machine/deletion guards", async () => {
    const sqlite = new Sqlite(":memory:")
    sqlite.exec(`
      CREATE TABLE user (id TEXT, name TEXT, discriminator TEXT, isBot INTEGER, ownerUserId TEXT, deletedAt TEXT);
      CREATE TABLE community_bot_binding (user_id TEXT, machine_id TEXT, runtime TEXT, model_name TEXT, reasoning_effort TEXT, runtime_config_revision INTEGER, instruction TEXT, is_active INTEGER, profile_owner_auth TEXT);
      CREATE TABLE community_user_profile (user_id TEXT PRIMARY KEY, about_me TEXT);
      INSERT INTO user VALUES ('owner', 'Owner', '0001', 0, NULL, NULL),
        ('active', 'Active', '0002', 1, 'owner', NULL), ('inactive', 'Inactive', '0003', 1, 'owner', NULL),
        ('foreign', 'Foreign', '0004', 1, 'owner', NULL), ('deleted', 'Deleted', '0005', 1, 'owner', 'deleted');
      INSERT INTO community_bot_binding VALUES ('active', 'machine', 'codex', NULL, NULL, 0, 'stale instruction', 1, NULL),
        ('inactive', 'machine', 'codex', NULL, NULL, 0, 'stale inactive', 0, NULL), ('foreign', 'other-machine', 'codex', NULL, NULL, 0, '', 0, NULL),
        ('deleted', 'machine', 'codex', NULL, NULL, 0, '', 0, NULL);
      INSERT INTO community_user_profile VALUES ('active', 'canonical bio');
    `)
    const db = drizzleSqlite(sqlite) as unknown as Parameters<typeof q.listBotsForMachine>[0]
    try {
      const activeOnly = await q.listBotsForMachine(db, "machine")
      expect(activeOnly.map(bot => ({
        id: bot.id,
        description: bot.description,
        isActive: bot.isActive,
      }))).toEqual([
        { id: "active", description: "canonical bio", isActive: true },
      ])
      const sampleEnv = {
        v: 1, alg: "ed25519", scope: "bot:bind", ownerUserId: "owner", machineId: "machine",
        keyId: "K".repeat(22), pubKey: "P".repeat(43), nonce: "N".repeat(22),
        iat: 1_750_000_000_000, exp: 1_750_000_060_000, payloadHash: "a".repeat(64), sig: "S".repeat(86),
      }
      sqlite.prepare("UPDATE community_bot_binding SET profile_owner_auth = ? WHERE user_id = 'active'")
        .run(JSON.stringify({ envelope: sampleEnv, seedMemoryMd: "# Seed" }))
      const withWrappedProof = await q.listBotsForMachine(db, "machine")
      expect(withWrappedProof[0]?.profileOwnerAuth).toEqual(sampleEnv)
      expect(withWrappedProof[0]?.seedMemoryMd).toBe("# Seed")
      const withInactive = await q.listBotsForMachine(db, "machine", { includeInactive: true })
      expect(withInactive.map(bot => ({
        id: bot.id,
        description: bot.description,
        isActive: bot.isActive,
      }))).toEqual([
        { id: "active", description: "canonical bio", isActive: true },
        { id: "inactive", description: "", isActive: false },
      ])
      sqlite.prepare("UPDATE user SET deletedAt = 'deleted' WHERE id = 'owner'").run()
      expect(await q.listBotsForMachine(db, "machine", { includeInactive: true })).toEqual([])
    } finally { sqlite.close() }
  })

  function makeJoinChain(rows: unknown[]) {
    const chain: any = {}
    chain.select = vi.fn(() => chain)
    chain.from = vi.fn(() => chain)
    chain.crossJoin = vi.fn(() => chain)
    chain.innerJoin = vi.fn(() => chain)
    chain.leftJoin = vi.fn(() => chain)
    // `where` is awaited directly (no `.limit` in listBotsForMachine).
    chain.where = vi.fn(() => Promise.resolve(rows))
    return chain
  }

  it("projects the owner's name/discriminator alongside the bot's own fields", async () => {
    const chain = makeJoinChain([
      {
        id: "bot_1",
        name: "helper",
        discriminator: "1234",
        description: "does things",
        ownerName: "gustavo",
        ownerDiscriminator: "5678",
        runtime: "claude",
        modelName: "claude-opus-4-6",
        reasoningEffort: null,
        runtimeConfigRevision: 0,
        isActive: true,
      },
    ])
    const result = await q.listBotsForMachine(chain, "machine_1")
    expect(result).toEqual([
      {
        id: "bot_1",
        name: "helper",
        discriminator: "1234",
        description: "does things",
        ownerName: "gustavo",
        ownerDiscriminator: "5678",
        runtime: "claude",
        modelName: "claude-opus-4-6",
        reasoningEffort: null,
        runtimeConfigRevision: 0,
        isActive: true,
      },
    ])
  })

  it("defaults modelName to null when the binding has none", async () => {
    const chain = makeJoinChain([
      {
        id: "bot_1",
        name: "helper",
        discriminator: "1234",
        description: "does things",
        ownerName: "gustavo",
        ownerDiscriminator: "5678",
        runtime: "claude",
        modelName: null,
      },
    ])
    const result = await q.listBotsForMachine(chain, "machine_1")
    expect(result[0]?.runtime).toBe("claude")
    expect(result[0]?.modelName).toBeNull()
  })

  it("defaults description to empty string when the profile row is missing", async () => {
    const chain = makeJoinChain([
      { id: "bot_1", name: "helper", discriminator: "1234", description: null, ownerName: "gustavo", ownerDiscriminator: "5678" },
    ])
    const result = await q.listBotsForMachine(chain, "machine_1")
    expect(result[0]?.description).toBe("")
  })
})

describe("bot limits", () => {
  it("admits 100 distinct onboarding bots and rejects an oversized request", () => {
    const payload = (count: number) => ({
      bots: Array.from({ length: count }, (_, index) => ({ id: `bot-${index}`, wakePrompt: "Welcome" })),
      leadBotId: "bot-0", action: { type: "finalize" },
    })
    expect(CommunityServerOnboardRequestSchema.safeParse(payload(100)).success).toBe(true)
    expect(CommunityServerOnboardRequestSchema.safeParse(payload(101)).success).toBe(false)
  })
  it("enforces 32-character names through create and patch", () => {
    const create = { machineId: "machine_1", runtime: "codex" }
    expect(CommunityBotCreateRequestSchema.safeParse({ ...create, name: "a".repeat(32) }).success).toBe(true)
    expect(CommunityBotCreateRequestSchema.safeParse({ ...create, name: "a".repeat(33) }).success).toBe(false)
    expect(CommunityBotPatchRequestSchema.safeParse({ name: "a".repeat(32) }).success).toBe(true)
    expect(CommunityBotPatchRequestSchema.safeParse({ name: "a".repeat(33) }).success).toBe(false)
  })
})

it("reads daily activity and usage only for live owned bots from the requested day", async () => {
  const { db, sqlite } = createMigratedDatabase()
  try {
    await db.insert(user).values([
      { id: "other-owner", name: "Other owner", email: "other-owner@example.test" },
      { id: "target", name: "Target", email: "target@example.test", isBot: true, ownerUserId: "owner_1" },
      { id: "gone", name: "Gone", email: "gone@example.test", isBot: true, ownerUserId: "owner_1", deletedAt: "2026-09-07T06:00:00Z" },
      { id: "foreign", name: "Foreign", email: "foreign@example.test", isBot: true, ownerUserId: "other-owner" },
    ]).run()
    const since = "2026-09-07"
    const days = [
      { botId: "target", day: "2026-09-08" },
      { botId: "target", day: "2026-09-06" },
      { botId: "target", day: since },
      { botId: "gone", day: since },
      { botId: "foreign", day: since },
    ]
    const breakdowns = [
      { backendId: "codex", model: "gpt-5.3-codex", metrics: { input: 2, output: 1, cache: null } },
      { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 4, output: 1, cache: null } },
    ]
    await db.insert(communityBotDailyTokenUsage).values(days.map(row => ({
      ...row,
      inputTokens: 6,
      outputTokens: 2,
      cacheTokens: null,
      breakdowns: row.botId === "target" && row.day === "2026-09-08" ? JSON.stringify(breakdowns) : null,
      endReasons: row.botId === "target" && row.day === "2026-09-08"
        ? JSON.stringify({ completed: 2, day_split: 1 })
        : null,
      updatedAt: row.day + "T12:00:00Z",
    }))).run()
    const usage = await q.getBotDailyTokenUsageForOwner(db, "owner_1", since)
    expect([...usage]).toEqual([["target", [
      { botId: "target", day: since, metrics: { input: 6, output: 2, cache: null } },
      {
        botId: "target",
        day: "2026-09-08",
        metrics: { input: 6, output: 2, cache: null },
        breakdowns: [
          { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 4, output: 1, cache: null } },
          { backendId: "codex", model: "gpt-5.3-codex", metrics: { input: 2, output: 1, cache: null } },
        ],
      },
    ]]])
    expect(() => sqlite.prepare(
      "INSERT INTO community_bot_daily_token_usage (bot_id, day, input_tokens, output_tokens, cache_tokens, breakdowns, updated_at) VALUES ('target', '2026-09-09', 1, 1, 0, '[]', '2026-09-09T12:00:00Z')"
    ).run()).toThrow()
    expect(() => sqlite.prepare(
      "INSERT INTO community_bot_daily_token_usage (bot_id, day, input_tokens, output_tokens, cache_tokens, end_reasons, updated_at) VALUES ('target', '2026-09-09', 1, 1, 0, '[]', '2026-09-09T12:00:00Z')"
    ).run()).toThrow()
  } finally {
    sqlite.close()
  }
})


describe("activation catch-up on migrated SQLite", () => {
  it("uses indexed latest-message lookups only for the bot's participating scopes", async () => {
    const { sqlite, db, batch } = createMigratedDatabase()
    try {
      const { botId } = await q.createBot(db, { ownerId: "owner_1", name: "activation", machineId: "machine_1", runtime: "codex-cli" })
      sqlite.prepare("UPDATE community_bot_binding SET is_active=0 WHERE user_id=?").run(botId)
      sqlite.exec(`
        INSERT INTO community_server(id,name,discriminator,owner_id,created_at)
          VALUES ('joined','Joined','1111','owner_1','2026-01-01'), ('foreign','Foreign','2222','owner_1','2026-01-01');
        INSERT INTO community_category(id,server_id,name,private)
          VALUES ('private','joined','Private',1);
        INSERT INTO community_channel(id,server_id,type,created_at) VALUES
          ('history','joined','text','2026-01-01'), ('legacy','joined','text','2026-01-01'),
          ('empty','joined','text','2026-01-01'), ('foreign-history','foreign','text','2026-01-01');
        INSERT INTO community_channel(id,server_id,type,parent_channel_id,created_at) VALUES
          ('joined-thread','joined','thread','history','2026-01-01'),
          ('unjoined-thread','joined','thread','history','2026-01-01');
        INSERT INTO community_channel(id,server_id,type,category_id,created_at)
          VALUES ('hidden','joined','text','private','2026-01-01');
        INSERT INTO community_channel(id,type,created_at) VALUES ('blocked-dm','dm','2026-01-01');
      `)
      sqlite.prepare("INSERT INTO community_server_member(id,server_id,user_id,joined_at) VALUES('membership','joined',?,'2026-01-01')").run(botId)
      sqlite.prepare("INSERT INTO community_channel_member(id,channel_id,user_id,relation,added_at) VALUES('notify','joined-thread',?,'notify','2026-01-01'),('self','blocked-dm',?,'access','2026-01-01'),('peer','blocked-dm','owner_1','access','2026-01-01')").run(botId, botId)
      sqlite.prepare("INSERT INTO community_friendship(id,requester_id,addressee_id,status,created_at,updated_at) VALUES('block',?,'owner_1','blocked','2026-01-01','2026-01-01')").run(botId)
      const insert = sqlite.prepare("INSERT INTO community_message(id,channel_id,author_id,created_at,seq) VALUES(?,?,'owner_1',?,?)")
      sqlite.transaction(() => {
        for (const channelId of ["history", "foreign-history"]) {
          for (let seq = 1; seq <= 5000; seq++) insert.run(`${channelId}-${seq}`, channelId, "2026-01-01", seq)
        }
        for (const channelId of ["joined-thread", "unjoined-thread", "hidden", "blocked-dm"]) insert.run(channelId, channelId, "2026-01-01", 1)
        insert.run("legacy-a", "legacy", "2026-01-01", 0)
        insert.run("legacy-b", "legacy", "2026-01-02", 0)
        insert.run("legacy-newer-date", "history", "2026-02-01", 0)
      })()
      batch.mockClear()

      await expect(q.setBotActive(db, botId, "owner_1", true)).resolves.toMatchObject({ state: "updated", bot: { isActive: true } })
      expect(sqlite.prepare("SELECT channel_id, read_message_id AS last_read_message_id, read_seq AS last_read_seq FROM account_channel_cursor WHERE account_id=? AND read_message_id IS NOT NULL ORDER BY channel_id").all(botId)).toEqual([
        { channel_id: "history", last_read_message_id: "history-5000", last_read_seq: 5000 },
        { channel_id: "joined-thread", last_read_message_id: "joined-thread", last_read_seq: 1 },
        { channel_id: "legacy", last_read_message_id: "legacy-b", last_read_seq: 0 },
      ])
      const query = batch.mock.calls[0]![0][0]!.toSQL()
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params) as Array<{ detail: string }>
      expect(plan.some(row => /SEARCH activation_latest_message USING INDEX uq_community_message_channel_seq/.test(row.detail))).toBe(true)
      expect(plan.some(row => /SCAN activation_(?:message|channel|latest_message)\b/.test(row.detail))).toBe(false)
      expect(sqlite.prepare("SELECT revision FROM community_read_state_revision WHERE user_id=?").get(botId)).toEqual({ revision: 1 })
      sqlite.prepare("UPDATE community_bot_binding SET is_active=0 WHERE user_id=?").run(botId)
      insert.run("joined-thread-2", "joined-thread", "2026-01-02", 2)
      const executeBatch = db.batch.bind(db)
      db.batch = (async statements => {
        sqlite.prepare("DELETE FROM community_channel_member WHERE id='notify'").run()
        sqlite.prepare("INSERT INTO community_channel(id,server_id,type,parent_channel_id,created_at) VALUES('late-thread','joined','thread','history','2026-01-02')").run()
        sqlite.prepare("INSERT INTO community_channel_member(id,channel_id,user_id,relation,added_at) VALUES('late-notify','late-thread',?,'notify','2026-01-02')").run(botId)
        insert.run("late-message", "late-thread", "2026-01-02", 1)
        return executeBatch(statements)
      }) as typeof db.batch
      const reactProof = {
        v: 1 as const, alg: "ed25519" as const, scope: "bot:bind" as const, ownerUserId: "owner_1",
        machineId: "m_1", keyId: "K".repeat(22), pubKey: "P".repeat(43), nonce: "N".repeat(22),
        iat: 1_750_000_000_000, exp: 1_750_000_060_000, payloadHash: "a".repeat(64), sig: "S".repeat(86),
      }
      await expect(
        q.setBotActive(db, botId, "owner_1", true, { profileOwnerAuth: reactProof }),
      ).resolves.toMatchObject({ state: "updated" })
      const savedProofRow = sqlite
        .prepare("SELECT profile_owner_auth FROM community_bot_binding WHERE user_id=?")
        .get(botId) as { profile_owner_auth: string | null }
      expect(JSON.parse(savedProofRow.profile_owner_auth!)).toEqual(reactProof)
      expect(sqlite.prepare("SELECT read_seq AS last_read_seq FROM account_channel_cursor WHERE account_id=? AND channel_id='joined-thread'").get(botId)).toEqual({ last_read_seq: 1 })
      expect(sqlite.prepare("SELECT read_message_id AS last_read_message_id FROM account_channel_cursor WHERE account_id=? AND channel_id='late-thread'").get(botId)).toEqual({ last_read_message_id: "late-message" })
      expect(sqlite.pragma("foreign_key_check")).toEqual([])
    } finally { sqlite.close() }
  })
})

describe("native model observations", () => {
  it("clears on model or provider change, scopes clearing to the owner, and fences old reports after switching back", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const { botId } = await q.createBot(db, { ownerId: "owner_1", name: "switched", machineId: "machine_1", runtime: "codex-cli" })
      const report = { agentId: botId, backendId: "codex-cli", runtimeConfigRevision: 0, sessionInstanceId: "old-epoch", model: "native-old", source: "response" as const, observedAt: "2026-11-17T02:00:00.000Z" }
      const read = async () => (await q.listBotsForOwner(db, "owner_1")).find(bot => bot.id === botId)!
      const desired = { runtime: "claude", modelName: "claude-opus-4-6", reasoningEffort: null }
      await q.recordBotModelObservation(db, "owner_1", "machine_1", report)
      expect(await q.updateBotRuntimeConfig(db, botId, "owner_2", desired)).toBeNull()
      expect((await read()).modelObservation?.model).toBe("native-old")
      await q.updateBotRuntimeConfig(db, botId, "owner_1", { ...desired, runtime: "codex-cli" })
      expect((await read()).modelObservation).toBeUndefined()
      await q.updateBotRuntimeConfig(db, botId, "owner_1", desired)
      expect(sqlite.prepare("SELECT model_observation FROM community_bot_binding WHERE user_id=?").get(botId))
        .toEqual({ model_observation: JSON.stringify({ pending: true }) })
      expect((await read()).modelPending).toBe(true)
      expect((await read()).modelObservation).toBeUndefined()
      await q.recordBotModelObservation(db, "owner_1", "machine_1", report)
      expect((await read()).modelObservation).toBeUndefined()
      await q.updateBotRuntimeConfig(db, botId, "owner_1", { ...desired, runtime: "codex-cli" })
      await q.recordBotModelObservation(db, "owner_1", "machine_1", { ...report, observedAt: "2026-11-17T03:00:00.000Z" })
      expect((await read()).modelObservation).toBeUndefined()
      await q.recordBotModelObservation(db, "owner_1", "machine_1", { ...report, runtimeConfigRevision: 3, sessionInstanceId: "new-epoch", model: "native-new" })
      expect((await read()).modelObservation?.model).toBe("native-new")
    } finally { sqlite.close() }
  })
  it("keeps effort changes separate from selection across rapid switches, Default and late reports", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const owner = "owner_1"
      const machine = "machine_1"
      const { botId } = await q.createBot(db, { ownerId: owner, name: "switches", machineId: machine, runtime: "codex", modelName: "A" })
      const read = async () => (await q.listBotsForOwner(db, owner)).find(bot => bot.id === botId)!
      const save = (modelName: string | null, reasoningEffort: "high" | null = null) =>
        q.updateBotRuntimeConfig(db, botId, owner, { runtime: "codex", modelName, reasoningEffort })
      const report = (runtimeConfigRevision: number, model: string) => q.recordBotModelObservation(db, owner, machine, {
        agentId: botId, backendId: "codex", runtimeConfigRevision, sessionInstanceId: "session-" + runtimeConfigRevision,
        model, source: "response", observedAt: "2026-11-17T02:00:00.000Z",
      })
      await save("A", "high")
      expect((await read()).modelPending).toBeUndefined()
      expect(await report(1, "actual")).toBe("written")
      await save("A")
      expect((await read()).modelObservation).toMatchObject({ model: "actual", runtimeConfigRevision: 1, validThroughRevision: 2 })
      await save("B")
      await save("A")
      expect(await report(1, "A")).toBe("rejected")
      expect(await report(3, "B")).toBe("rejected")
      expect((await read()).modelPending).toBe(true)
      expect(await report(4, "A")).toBe("written")
      await save("B")
      await save(null)
      await save(null, "high")
      expect(await report(5, "B")).toBe("rejected")
      expect((await read()).modelPending).toBe(true)
      expect(await report(7, "auto")).toBe("written")
      expect((await read()).modelObservation?.model).toBe("auto")
      expect((await read()).modelPending).toBeUndefined()
    } finally { sqlite.close() }
  })

  it("keeps older Grok Default evidence and pending switches separate across effort changes", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const { botId } = await q.createBot(db, { ownerId: "owner_1", name: "Grok", machineId: "machine_1", runtime: "grok" })
      const read = async () => (await q.listBotsForOwner(db, "owner_1")).find(bot => bot.id === botId)!
      const save = (modelName: string | null, reasoningEffort: "high" | "low" | null) =>
        q.updateBotRuntimeConfig(db, botId, "owner_1", { runtime: "grok", modelName, reasoningEffort })
      const initial = { agentId: botId, backendId: "grok", runtimeConfigRevision: 0, sessionInstanceId: "old", model: "default-model", source: "session" as const, observedAt: "2026-11-17T02:00:00.000Z" }
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", initial)).toBe("written")
      await save(null, "high")
      expect((await read()).modelObservation).toMatchObject({ ...initial, validThroughRevision: 1 })
      expect(await q.recordBotModelObservation(
        db, "owner_1", "machine_1", { ...initial, runtimeConfigRevision: 1, model: "unverified" },
      )).toBe("rejected")
      await save(null, "low")
      expect((await read()).modelObservation).toMatchObject({ ...initial, validThroughRevision: 2 })
      await save("chosen", "low")
      await save("chosen", null)
      expect((await read()).modelPending).toBe(true)
      expect((await read()).modelObservation).toBeUndefined()
      await save(null, null)
      await save(null, "high")
      expect((await read()).modelPending).toBe(true)
      expect((await read()).modelObservation).toBeUndefined()
      expect(await q.recordBotModelObservation(
        db, "owner_1", "machine_1", { ...initial, runtimeConfigRevision: 6 },
      )).toBe("rejected")
      expect(await q.recordBotModelObservation(
        db, "owner_1", "machine_1", { ...initial, source: "response", runtimeConfigRevision: 6, model: "actual" },
      )).toBe("written")
      expect((await read()).modelObservation?.model).toBe("actual")
    } finally { sqlite.close() }
  })

  it("never upgrades an unverified Grok setup snapshot by removing effort", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const { botId } = await q.createBot(db, { ownerId: "owner_1", name: "Grok", machineId: "machine_1", runtime: "grok", reasoningEffort: "high" })
      const legacy = { agentId: botId, machineId: "machine_1", backendId: "grok", runtimeConfigRevision: 0, sessionInstanceId: "legacy", model: "startup", source: "session", observedAt: "2026-11-17T02:00:00.000Z" }
      sqlite.prepare("UPDATE community_bot_binding SET model_observation=? WHERE user_id=?").run(JSON.stringify(legacy), botId)
      const read = async () => (await q.listBotsForOwner(db, "owner_1")).find(bot => bot.id === botId)!
      expect((await read()).modelPending).toBe(true)
      await q.updateBotRuntimeConfig(db, botId, "owner_1", { runtime: "grok", modelName: null, reasoningEffort: null })
      expect((await read()).modelPending).toBe(true)
      expect((await read()).modelObservation).toBeUndefined()
    } finally { sqlite.close() }
  })

  it("does not let an older Grok daemon confirm startup defaults after configuration", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const { botId } = await q.createBot(db, { ownerId: "owner_1", name: "Grok", machineId: "machine_1", runtime: "grok" })
      const report = { agentId: botId, backendId: "grok", runtimeConfigRevision: 0, sessionInstanceId: "old", model: "initial", source: "session" as const, observedAt: "2026-11-17T02:00:00.000Z" }
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", report)).toBe("written")
      await q.updateBotRuntimeConfig(db, botId, "owner_1", { runtime: "grok", modelName: "chosen", reasoningEffort: null })
      const current = { ...report, runtimeConfigRevision: 1, sessionInstanceId: "new" }
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", current)).toBe("rejected")
      expect(await q.recordBotModelObservation(
        db, "owner_1", "machine_1", { ...current, afterSetup: true, model: "fallback" },
      )).toBe("written")
      expect((await q.listBotsForOwner(db, "owner_1"))[0]?.modelObservation?.model).toBe("fallback")
    } finally { sqlite.close() }
  })

  it("applies the additive migration, preserves requested intent, and rejects older or foreign observations atomically", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const { botId } = await q.createBot(db, { ownerId: "owner_1", name: "observed", description: "", machineId: "machine_1", runtime: "codex", modelName: "requested" })
      expect(sqlite.prepare("SELECT model_observation FROM community_bot_binding WHERE user_id=?").get(botId)).toEqual({ model_observation: null })
      const report = { agentId: botId, backendId: "codex", runtimeConfigRevision: 0, sessionInstanceId: "epoch", model: "served", provider: "upstream", source: "response" as const, responseId: "reply", observedAt: "2026-11-17T10:00:00.000+08:00" }
      await q.recordBotModelObservation(db, "owner_1", "machine_1", report)
      const stored = () => sqlite.prepare("SELECT model_name,model_observation FROM community_bot_binding WHERE user_id=?").get(botId) as { model_name: string; model_observation: string }
      expect(stored().model_name).toBe("requested")
      expect(JSON.parse(stored().model_observation)).toEqual({ ...report, machineId: "machine_1", observedAt: "2026-11-17T02:00:00.000Z" })
      for (const [owner, machine, payload] of [
        ["owner_2", "machine_1", report], ["owner_1", "machine_2", report],
        ["owner_1", "machine_1", report],
        ["owner_1", "machine_1", { ...report, backendId: "claude" }],
        ["owner_1", "machine_1", { ...report, observedAt: "2026-11-17T01:59:59.000Z" }],
      ] as const) await q.recordBotModelObservation(db, owner, machine, { ...payload, model: "must-not-win" })
      expect(JSON.parse(stored().model_observation).model).toBe("served")
      const mine = await q.listBotsForOwner(db, "owner_1")
      expect(mine.find(bot => bot.id === botId)?.modelObservation?.model).toBe("served")
      expect(await q.listBotsForOwner(db, "owner_2")).toEqual([])
      sqlite.prepare("UPDATE community_bot_binding SET is_active=0 WHERE user_id=?").run(botId)
      await q.recordBotModelObservation(db, "owner_1", "machine_1", { ...report, model: "inactive", observedAt: "2026-11-17T02:01:00.000Z" })
      expect(JSON.parse(stored().model_observation).model).toBe("served")
      sqlite.prepare("UPDATE community_bot_binding SET runtime='claude' WHERE user_id=?").run(botId)
      expect((await q.listBotsForOwner(db, "owner_1"))[0]?.modelObservation).toBeUndefined()
    } finally { sqlite.close() }
  })

  it("skips no-op model_observation writes when only observedAt advances and writes on semantic diff", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const { botId } = await q.createBot(db, {
        ownerId: "owner_1", name: "dedupe", description: "", machineId: "machine_1", runtime: "codex",
      })
      const base = {
        agentId: botId,
        backendId: "codex",
        runtimeConfigRevision: 0,
        sessionInstanceId: "epoch",
        model: "gpt-5.4",
        provider: "openai",
        source: "session" as const,
        observedAt: "2026-11-17T02:00:00.000Z",
      }
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", base)).toBe("written")
      // Newer observedAt with identical semantic fields -> unchanged (0 row writes, safe to cache).
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", {
        ...base,
        observedAt: "2026-11-17T02:05:00.000Z",
      })).toBe("unchanged")
      // Stale T1 <= T2 with a DIFFERENT model -> rejected (must NOT poison dedupe cache).
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", {
        ...base,
        model: "stale-model",
        observedAt: "2026-11-17T01:59:00.000Z",
      })).toBe("rejected")
      // Semantic upgrades (source, provider, afterSetup, model) with newer observedAt -> written.
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", {
        ...base,
        source: "response",
        observedAt: "2026-11-17T02:06:00.000Z",
      })).toBe("written")
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", {
        ...base,
        source: "response",
        provider: "azure",
        observedAt: "2026-11-17T02:07:00.000Z",
      })).toBe("written")
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", {
        ...base,
        source: "response",
        provider: "azure",
        afterSetup: true,
        observedAt: "2026-11-17T02:08:00.000Z",
      })).toBe("written")
      const exactMatch = {
        ...base,
        source: "response" as const,
        provider: "azure",
        afterSetup: true as const,
        observedAt: "2026-11-17T02:09:00.000Z",
      }
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", exactMatch)).toBe("unchanged")
      // Soft-deleted bot or inactive binding must return "rejected" even on exact semantic match.
      sqlite.prepare("UPDATE user SET deletedAt='2026-11-17T02:10:00.000Z' WHERE id=?").run(botId)
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", exactMatch)).toBe("rejected")
      sqlite.prepare("UPDATE user SET deletedAt=NULL WHERE id=?").run(botId)
      sqlite.prepare("UPDATE community_bot_binding SET is_active=0 WHERE user_id=?").run(botId)
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", exactMatch)).toBe("rejected")
      // Omitted optional source (undefined) must never emit invalid SQL and must return "unchanged" in 1 SQL.
      sqlite.prepare("UPDATE community_bot_binding SET is_active=1 WHERE user_id=?").run(botId)
      const omittedSource = {
        agentId: botId,
        backendId: "codex",
        runtimeConfigRevision: 0,
        sessionInstanceId: "epoch",
        model: "gpt-5.4-omit",
        observedAt: "2026-11-17T02:11:00.000Z",
      } as unknown as Parameters<typeof q.recordBotModelObservation>[3]
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", omittedSource)).toBe("written")
      const prepareSpy = vi.spyOn(sqlite, "prepare")
      expect(await q.recordBotModelObservation(db, "owner_1", "machine_1", omittedSource)).toBe("unchanged")
      expect(prepareSpy).toHaveBeenCalledTimes(1)
      prepareSpy.mockRestore()
    } finally { sqlite.close() }
  })

  it("reads bot bio from community_user_profile.about_me across listBotsForOwner and getBotOwnedBy", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const { botId } = await q.createBot(db, {
        ownerId: "owner_1",
        name: "bio-bot",
        description: "initial bio",
        machineId: "machine_1",
        runtime: "codex-cli",
      })
      sqlite.prepare("UPDATE community_bot_binding SET instruction = 'stale instruction' WHERE user_id = ?").run(botId)
      sqlite.prepare("UPDATE community_user_profile SET about_me = 'canonical bio' WHERE user_id = ?").run(botId)

      expect((await q.listBotsForOwner(db, "owner_1")).find(bot => bot.id === botId)?.description).toBe("canonical bio")
      expect((await q.getBotOwnedBy(db, botId, "owner_1"))?.description).toBe("canonical bio")

      sqlite.prepare("DELETE FROM community_user_profile WHERE user_id = ?").run(botId)
      expect((await q.listBotsForOwner(db, "owner_1")).find(bot => bot.id === botId)?.description).toBe("")
      expect((await q.getBotOwnedBy(db, botId, "owner_1"))?.description).toBe("")
    } finally { sqlite.close() }
  })

  it("atomically bumps avatarVersion, clears avatarObjectKey, and returns previous avatar metadata on updateBot image edits", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const { botId } = await q.createBot(db, {
        ownerId: "owner_1",
        name: "avatar-bot",
        description: "initial bio",
        machineId: "machine_1",
        runtime: "codex-cli",
      })
      const published = await q.publishOwnedBotAvatar(db, botId, "owner_1", {
        objectKey: `bot-avatar/${botId}/objects/obj-1`,
        stableUrl: `/api/community/bots/${botId}/avatar`,
      })
      expect(published?.current).toMatchObject({
        image: `/api/community/bots/${botId}/avatar`,
        avatarVersion: 1,
        avatarObjectKey: `bot-avatar/${botId}/objects/obj-1`,
      })

      // Name-only update leaves avatarVersion and avatarObjectKey untouched.
      const renamed = await q.updateBot(db, botId, "owner_1", { name: "renamed-bot" })
      expect(renamed).toMatchObject({
        name: "renamed-bot",
        image: `/api/community/bots/${botId}/avatar`,
        avatarVersion: 1,
        previousImage: null,
        previousAvatarObjectKey: null,
      })
      expect(sqlite.prepare("SELECT avatarVersion, avatarObjectKey FROM user WHERE id = ?").get(botId)).toEqual({
        avatarVersion: 1,
        avatarObjectKey: `bot-avatar/${botId}/objects/obj-1`,
      })

      // Switching from uploaded R2 avatar to preset bumps avatarVersion, clears avatarObjectKey, and reports previous R2 key.
      const preset = await q.updateBot(db, botId, "owner_1", { image: "avatar:sunset" })
      expect(preset).toMatchObject({
        image: "avatar:sunset",
        avatarVersion: 2,
        previousImage: `/api/community/bots/${botId}/avatar`,
        previousAvatarObjectKey: `bot-avatar/${botId}/objects/obj-1`,
      })
      expect(sqlite.prepare("SELECT image, avatarVersion, avatarObjectKey FROM user WHERE id = ?").get(botId)).toEqual({
        image: "avatar:sunset",
        avatarVersion: 2,
        avatarObjectKey: null,
      })

      // Clearing to null alongside a bio update also bumps avatarVersion and clears image to null.
      const cleared = await q.updateBot(db, botId, "owner_1", { description: "updated bio", image: null })
      expect(cleared).toMatchObject({
        description: "updated bio",
        image: null,
        avatarVersion: 3,
        previousImage: "avatar:sunset",
        previousAvatarObjectKey: null,
      })
      expect(sqlite.prepare("SELECT image, avatarVersion, avatarObjectKey FROM user WHERE id = ?").get(botId)).toEqual({
        image: null,
        avatarVersion: 3,
        avatarObjectKey: null,
      })

      // Cross-owner image update is a no-op.
      expect(await q.updateBot(db, botId, "owner_2", { image: "avatar:stolen" })).toBeNull()
      expect(sqlite.prepare("SELECT image, avatarVersion FROM user WHERE id = ?").get(botId)).toEqual({
        image: null,
        avatarVersion: 3,
      })
    } finally { sqlite.close() }
  })

  it("resolves getBotWakeContexts across ready, inactive, unbound, deleted, human, and missing ids", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      await db.insert(user).values([
        { id: "bot_ready", name: "Ready", email: "r@bots.test", isBot: true, ownerUserId: "owner_1", discriminator: "1001" },
        { id: "bot_inactive", name: "Inactive", email: "i@bots.test", isBot: true, ownerUserId: "owner_1", discriminator: "1002" },
        { id: "bot_unbound", name: "Unbound", email: "u@bots.test", isBot: true, ownerUserId: "owner_1", discriminator: "1003" },
        { id: "bot_deleted", name: "Deleted", email: "d@bots.test", isBot: true, ownerUserId: "owner_1", discriminator: "1004", deletedAt: "2026-01-02" },
      ]).run()
      await db.insert(communityBotBinding).values([
        { userId: "bot_ready", machineId: "machine_1", runtime: "codex", modelName: "gpt-5", reasoningEffort: "high", runtimeConfigRevision: 3, isActive: true, createdAt: "2026-01-01" },
        { userId: "bot_inactive", machineId: "machine_1", runtime: "codex", isActive: false, createdAt: "2026-01-01" },
        { userId: "bot_deleted", machineId: "machine_1", runtime: "codex", isActive: true, createdAt: "2026-01-01" },
      ]).run()

      expect(await q.getBotWakeContexts(db, [])).toEqual(new Map())
      const single = await q.getBotWakeContext(db, "bot_ready")
      expect(single).toMatchObject({
        state: "ready",
        botUserId: "bot_ready",
        machineId: "machine_1",
        runtime: "codex",
        modelName: "gpt-5",
        reasoningEffort: "high",
        runtimeConfigRevision: 3,
        ownerUserId: "owner_1",
      })
      const batch = await q.getBotWakeContexts(db, [
        "bot_ready", "bot_inactive", "bot_unbound", "bot_deleted", "owner_1", "ghost", "bot_ready", "",
      ])
      expect(batch.get("bot_ready")).toEqual(single)
      expect(batch.get("bot_inactive")).toEqual({ state: "bot_inactive" })
      expect(batch.get("bot_unbound")).toEqual({ state: "bot_unbound" })
      expect(batch.get("bot_deleted")).toEqual({ state: "bot_deleted" })
      expect(batch.get("owner_1")).toEqual({ state: "bot_missing" })
      expect(batch.get("ghost")).toEqual({ state: "bot_missing" })
      expect(batch.has("")).toBe(false)
    } finally { sqlite.close() }
  })

  it("enforces owner-scoped updateBotAllowRemoteMachines and listAllowedRemoteBotIdsForMachine", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      await db.insert(user).values([
        { id: "owner_2", name: "Other", email: "o2@example.test" },
        { id: "bot_remote_ok", name: "Ok", email: "b1@bots.test", isBot: true, ownerUserId: "owner_1", discriminator: "1001" },
        { id: "bot_same_machine", name: "Same", email: "b2@bots.test", isBot: true, ownerUserId: "owner_1", discriminator: "1002" },
        { id: "bot_disabled", name: "Off", email: "b3@bots.test", isBot: true, ownerUserId: "owner_1", discriminator: "1003" },
        { id: "bot_inactive", name: "Inact", email: "b4@bots.test", isBot: true, ownerUserId: "owner_1", discriminator: "1004" },
        { id: "bot_deleted", name: "Del", email: "b5@bots.test", isBot: true, ownerUserId: "owner_1", discriminator: "1005", deletedAt: "2026-01-02" },
        { id: "bot_other_owner", name: "Oth", email: "b6@bots.test", isBot: true, ownerUserId: "owner_2", discriminator: "1006" },
      ]).run()
      await db.insert(communityBotBinding).values([
        { userId: "bot_remote_ok", machineId: "machine_1", runtime: "codex", isActive: true, allowRemoteMachines: true, createdAt: "2026-01-01" },
        { userId: "bot_disabled", machineId: "machine_1", runtime: "codex", isActive: true, allowRemoteMachines: false, createdAt: "2026-01-01" },
        { userId: "bot_inactive", machineId: "machine_1", runtime: "codex", isActive: false, allowRemoteMachines: true, createdAt: "2026-01-01" },
        { userId: "bot_deleted", machineId: "machine_1", runtime: "codex", isActive: true, allowRemoteMachines: true, createdAt: "2026-01-01" },
        { userId: "bot_other_owner", machineId: "machine_1", runtime: "codex", isActive: true, allowRemoteMachines: true, createdAt: "2026-01-01" },
      ]).run()

      expect(await q.listAllowedRemoteBotIdsForMachine(db, "owner_1", "machine_1")).toEqual([])
      expect(await q.listAllowedRemoteBotIdsForMachine(db, "owner_1", "cm_B")).toEqual(["bot_remote_ok"])
      expect(await q.updateBotAllowRemoteMachines(db, "bot_remote_ok", "owner_2", false)).toBe(false)
      expect(await q.updateBotAllowRemoteMachines(db, "bot_remote_ok", "owner_1", false)).toBe(true)
      expect(await q.listAllowedRemoteBotIdsForMachine(db, "owner_1", "cm_B")).toEqual([])
      expect(await q.updateBotAllowRemoteMachines(db, "bot_remote_ok", "owner_1", true)).toBe(true)
      expect(await q.listAllowedRemoteBotIdsForMachine(db, "owner_1", "cm_B")).toEqual(["bot_remote_ok"])
    } finally { sqlite.close() }
  })

  it("softDeleteBot removes schedules, private inbox, and Group DM memberships while preserving 1:1 DMs", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const nowMs = 1_700_000_000_000
      const nowIso = "2026-12-28T00:00:00.000Z"
      await db.insert(user).values([
        { id: "peer_u", name: "Peer", email: "peer@example.test", discriminator: "2001" },
        {
          id: "bot_del",
          name: "DelBot",
          email: "del@bots.test",
          isBot: true,
          ownerUserId: "owner_1",
          discriminator: "2002",
        },
        {
          id: "bot_keep",
          name: "KeepBot",
          email: "keep@bots.test",
          isBot: true,
          ownerUserId: "owner_1",
          discriminator: "2003",
        },
      ]).run()
      await db.insert(communityBotBinding).values([
        { userId: "bot_del", machineId: "machine_1", runtime: "codex", isActive: true, createdAt: nowIso },
        { userId: "bot_keep", machineId: "machine_1", runtime: "codex", isActive: true, createdAt: nowIso },
      ]).run()
      sqlite.exec(`
        INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text) VALUES
          ('bot_del', 'Del bio', '⚡', 'Working'),
          ('bot_keep', 'Keep bio', '💭', 'Thinking');
        INSERT INTO community_channel (id, server_id, name, type, position, creator_id, created_at) VALUES
          ('ch_dm_1', NULL, NULL, 'dm', 0, 'owner_1', '${nowIso}'),
          ('ch_gdm_1', NULL, 'Team', 'group_dm', 0, 'owner_1', '${nowIso}');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('cm_dm_owner', 'ch_dm_1', 'owner_1', 'access', '${nowIso}'),
          ('cm_dm_bot', 'ch_dm_1', 'bot_del', 'access', '${nowIso}'),
          ('cm_gdm_owner', 'ch_gdm_1', 'owner_1', 'access', '${nowIso}'),
          ('cm_gdm_peer', 'ch_gdm_1', 'peer_u', 'access', '${nowIso}'),
          ('cm_gdm_del', 'ch_gdm_1', 'bot_del', 'access', '${nowIso}'),
          ('cm_gdm_keep', 'ch_gdm_1', 'bot_keep', 'access', '${nowIso}');
        INSERT INTO community_schedule_event (
          id, owner_user_id, created_by_user_id, title, start_at_ms, time_zone,
          next_run_at_ms, source_message_id, source_channel_id, created_at_ms, updated_at_ms
        ) VALUES
          (
            'sch_del', 'owner_1', 'bot_del', 'Del job', ${nowMs}, 'UTC',
            ${nowMs}, 'm1', 'ch_dm_1', ${nowMs}, ${nowMs}
          ),
          (
            'sch_keep', 'owner_1', 'bot_keep', 'Keep job', ${nowMs}, 'UTC',
            ${nowMs}, 'm2', 'ch_dm_1', ${nowMs}, ${nowMs}
          );
        INSERT INTO community_schedule_run (
          id, owner_user_id, event_id, event_version, bot_user_id, scheduled_at_ms,
          source_message_id, source_channel_id, title_snapshot, description_snapshot,
          status, created_at_ms, updated_at_ms
        ) VALUES
          (
            'sr_del', 'owner_1', 'sch_del', 1, 'bot_del', ${nowMs},
            'm1', 'ch_dm_1', 'Del job', '', 'pending', ${nowMs}, ${nowMs}
          ),
          (
            'sr_keep', 'owner_1', 'sch_keep', 1, 'bot_keep', ${nowMs},
            'm2', 'ch_dm_1', 'Keep job', '', 'pending', ${nowMs}, ${nowMs}
          );
        INSERT INTO community_bot_private_inbox (
          id, owner_user_id, bot_user_id, source_kind, source_id, event_type, summary,
          prompt_text, status, created_at_ms
        ) VALUES
          (
            'bpi_del', 'owner_1', 'bot_del', 'schedule', 'sch_del',
            'schedule.triggered', 'Del', '', 'pending', ${nowMs}
          ),
          (
            'bpi_keep', 'owner_1', 'bot_keep', 'schedule', 'sch_keep',
            'schedule.triggered', 'Keep', '', 'pending', ${nowMs}
          );
      `)

      expect(await q.listBotScheduleEventIds(db, "bot_del", "owner_1")).toEqual(["sch_del"])
      expect(await q.listBotScheduleEventIds(db, "bot_del", "other_owner")).toEqual([])

      expect(await q.softDeleteBot(db, "bot_del", "owner_1")).toBe(true)

      const remainingSchedules = sqlite.prepare("SELECT id FROM community_schedule_event").all()
      expect(remainingSchedules).toEqual([{ id: "sch_keep" }])
      const remainingRuns = sqlite.prepare("SELECT id FROM community_schedule_run").all()
      expect(remainingRuns).toEqual([{ id: "sr_keep" }])
      const remainingInbox = sqlite.prepare("SELECT id FROM community_bot_private_inbox").all()
      expect(remainingInbox).toEqual([{ id: "bpi_keep" }])
      const gdmMembers = sqlite
        .prepare("SELECT user_id FROM community_channel_member WHERE channel_id = 'ch_gdm_1' ORDER BY user_id")
        .all()
      expect(gdmMembers).toEqual([{ user_id: "bot_keep" }, { user_id: "owner_1" }, { user_id: "peer_u" }])
      const dmMembers = sqlite
        .prepare("SELECT user_id FROM community_channel_member WHERE channel_id = 'ch_dm_1' ORDER BY user_id")
        .all()
      expect(dmMembers).toEqual([{ user_id: "bot_del" }, { user_id: "owner_1" }])
      const profiles = sqlite
        .prepare("SELECT user_id, status_emoji, status_text FROM community_user_profile ORDER BY user_id")
        .all()
      expect(profiles).toEqual([
        { user_id: "bot_del", status_emoji: null, status_text: null },
        { user_id: "bot_keep", status_emoji: "💭", status_text: "Thinking" },
      ])
    } finally { sqlite.close() }
  })

  it(
    "softDeleteBot clears friendships in both directions and non-DM channel memberships with owner scoping",
    async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const nowIso = "2026-12-28T00:00:00.000Z"
      await db.insert(user).values([
        { id: "peer_u", name: "Peer", email: "peer@example.test", discriminator: "3001" },
        { id: "peer_u2", name: "Peer2", email: "peer2@example.test", discriminator: "3005" },
        { id: "other_owner", name: "Other", email: "other@example.test", discriminator: "3002" },
        {
          id: "bot_del",
          name: "DelBot",
          email: "del2@bots.test",
          isBot: true,
          ownerUserId: "owner_1",
          discriminator: "3003",
        },
        {
          id: "bot_keep",
          name: "KeepBot",
          email: "keep2@bots.test",
          isBot: true,
          ownerUserId: "owner_1",
          discriminator: "3004",
        },
      ]).run()
      sqlite.exec(`
        INSERT INTO community_server (id, name, owner_id, created_at) VALUES
          ('srv_1', 'Srv', 'owner_1', '${nowIso}');
        INSERT INTO community_channel (id, server_id, name, type, position, creator_id, created_at) VALUES
          ('ch_dm', NULL, NULL, 'dm', 0, 'owner_1', '${nowIso}'),
          ('ch_gdm', NULL, 'Team', 'group_dm', 0, 'owner_1', '${nowIso}'),
          ('ch_text', 'srv_1', 'priv', 'text', 0, 'owner_1', '${nowIso}'),
          ('ch_forum', 'srv_1', 'ideas', 'forum', 1, 'owner_1', '${nowIso}'),
          ('ch_thread', 'srv_1', 't1', 'thread', 2, 'owner_1', '${nowIso}');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('cm_dm', 'ch_dm', 'bot_del', 'access', '${nowIso}'),
          ('cm_gdm', 'ch_gdm', 'bot_del', 'access', '${nowIso}'),
          ('cm_text', 'ch_text', 'bot_del', 'access', '${nowIso}'),
          ('cm_forum', 'ch_forum', 'bot_del', 'perm_read', '${nowIso}'),
          ('cm_thread_del', 'ch_thread', 'bot_del', 'notify', '${nowIso}'),
          ('cm_thread_keep', 'ch_thread', 'bot_keep', 'notify', '${nowIso}');
        INSERT INTO community_friendship (
          id, requester_id, addressee_id, status, needs_owner_approval, created_at, updated_at
        ) VALUES
          ('fr_req_acc', 'bot_del', 'peer_u', 'accepted', NULL, '${nowIso}', '${nowIso}'),
          ('fr_addr_pend', 'peer_u2', 'bot_del', 'pending', 'owner_1', '${nowIso}', '${nowIso}'),
          ('fr_keep', 'bot_keep', 'peer_u', 'accepted', NULL, '${nowIso}', '${nowIso}');
        INSERT INTO community_attachment (
          id, uploader_id, r2_key, filename, content_type, size, created_at
        ) VALUES
          ('att_pw', 'peer_u', 'attachments/pw.md', 'pw.md', 'text/markdown', 16, '${nowIso}');
        INSERT INTO community_page (
          id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at
        ) VALUES
          ('pg_pw', 'art_pw', 'att_pw', 'peer_u', 'peer_u', 'docs', 'Shared Doc', '${nowIso}');
        INSERT INTO community_page_writer (page_id, user_id, granted_by, created_at) VALUES
          ('pg_pw', 'bot_del', 'peer_u', '${nowIso}'),
          ('pg_pw', 'bot_keep', 'peer_u', '${nowIso}');
      `)

      // Cross-owner call must return false and leave every friendship, membership & page writer untouched.
      expect(await q.softDeleteBot(db, "bot_del", "other_owner")).toBe(false)
      expect(
        sqlite.prepare("SELECT id FROM community_friendship ORDER BY id").all(),
      ).toEqual([{ id: "fr_addr_pend" }, { id: "fr_keep" }, { id: "fr_req_acc" }])
      expect(
        sqlite.prepare("SELECT id FROM community_channel_member WHERE user_id = 'bot_del'").all(),
      ).toHaveLength(5)
      expect(
        sqlite.prepare("SELECT user_id FROM community_page_writer WHERE page_id = 'pg_pw' ORDER BY user_id").all(),
      ).toEqual([{ user_id: "bot_del" }, { user_id: "bot_keep" }])

      // Owner softDeleteBot removes bot_del friendships, non-DM memberships, and page writer grants.
      expect(await q.softDeleteBot(db, "bot_del", "owner_1")).toBe(true)
      expect(
        sqlite.prepare("SELECT id FROM community_friendship ORDER BY id").all(),
      ).toEqual([{ id: "fr_keep" }])
      expect(
        sqlite.prepare("SELECT channel_id, user_id FROM community_channel_member ORDER BY id").all(),
      ).toEqual([
        { channel_id: "ch_dm", user_id: "bot_del" },
        { channel_id: "ch_thread", user_id: "bot_keep" },
      ])
      expect(
        sqlite.prepare("SELECT user_id FROM community_page_writer WHERE page_id = 'pg_pw' ORDER BY user_id").all(),
      ).toEqual([{ user_id: "bot_keep" }])
    } finally { sqlite.close() }
  })

  it("migration 0192 persists & returns profileOwnerAuth in createBot/updateBot/listBotsForMachine and ownerSecurity in getMachineForOwner", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const sampleProof = {
        v: 1 as const,
        alg: "ed25519" as const,
        keyId: "A".repeat(22),
        pubKey: "B".repeat(43),
        ownerUserId: "owner_1",
        machineId: "machine_1",
        scope: "bot:bind" as const,
        nonce: "n".repeat(22),
        iat: 1_750_000_000_000,
        exp: 1_750_000_120_000,
        payloadHash: "a".repeat(64),
        sig: "S".repeat(86),
      }
      const nextProof = { ...sampleProof, iat: 1_750_000_010_000, exp: 1_750_000_130_000, payloadHash: "b".repeat(64) }

      sqlite.prepare("UPDATE community_machine SET metadata = ? WHERE id = 'machine_1'").run(
        JSON.stringify({ ownerSecurity: { ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true } }),
      )
      const machine = await q.getMachineForOwner(db, "machine_1", "owner_1")
      expect(machine?.ownerSecurity).toEqual({
        ownerSig: true,
        ownerSigEnforced: true,
        ownerMsgSig: true,
      })

      const created = await q.createBot(db, {
        botId: "bot_proof_1",
        ownerId: "owner_1",
        name: "ProofBot",
        description: "Initial bio",
        machineId: "machine_1",
        runtime: "codex",
        profileOwnerAuth: sampleProof,
      })
      const createdNoProof = await q.createBot(db, {
        botId: "bot_plain_1",
        ownerId: "owner_1",
        name: "PlainBot",
        machineId: "machine_1",
        runtime: "codex",
      })
      expect(created.botId).toBe("bot_proof_1")
      expect(createdNoProof.botId).toBe("bot_plain_1")

      const listed = await q.listBotsForMachine(db, "machine_1")
      expect(listed.find((b) => b.id === "bot_proof_1")?.profileOwnerAuth).toEqual(sampleProof)
      expect(listed.find((b) => b.id === "bot_plain_1")?.profileOwnerAuth).toBeUndefined()

      // Cross-owner updateBot with profileOwnerAuth must NOT mutate profile_owner_auth
      expect(
        await q.updateBot(db, "bot_proof_1", "owner_other", { name: "Hijacked", profileOwnerAuth: nextProof }),
      ).toBeNull()
      expect((await q.listBotsForMachine(db, "machine_1")).find((b) => b.id === "bot_proof_1")?.profileOwnerAuth)
        .toEqual(sampleProof)

      // Owner updateBot atomically updates name + profileOwnerAuth
      const updated = await q.updateBot(db, "bot_proof_1", "owner_1", {
        name: "ProofBotRenamed",
        profileOwnerAuth: nextProof,
      })
      expect(updated?.name).toBe("ProofBotRenamed")
      const after = await q.listBotsForMachine(db, "machine_1")
      expect(after.find((b) => b.id === "bot_proof_1")).toMatchObject({
        name: "ProofBotRenamed",
        profileOwnerAuth: nextProof,
      })
    } finally { sqlite.close() }
  })

  it("projects needsProfileOwnerAuthBackfill, enforces atomic persistBotProfileOwnerAuthIfMissing, and never clears profile_owner_auth", async () => {
    const { sqlite, db } = createMigratedDatabase()
    try {
      const proof1 = {
        v: 1 as const,
        alg: "ed25519" as const,
        keyId: "A".repeat(22),
        pubKey: "B".repeat(43),
        ownerUserId: "owner_1",
        machineId: "machine_1",
        scope: "bot:bind" as const,
        nonce: "n".repeat(22),
        iat: 1_750_000_000_000,
        exp: 1_750_000_120_000,
        payloadHash: "a".repeat(64),
        sig: "S".repeat(86),
      }
      const proof2 = { ...proof1, iat: 1_750_000_020_000, payloadHash: "c".repeat(64) }

      await q.createBot(db, {
        botId: "bot_enf_null_active",
        ownerId: "owner_1",
        name: "EnfNullActive",
        machineId: "machine_1",
        runtime: "codex",
      })
      await q.createBot(db, {
        botId: "bot_enf_null_inactive",
        ownerId: "owner_1",
        name: "EnfNullInactive",
        machineId: "machine_1",
        runtime: "codex",
      })
      await q.setBotActive(db, "bot_enf_null_inactive", "owner_1", false)
      await q.createBot(db, {
        botId: "bot_enf_populated",
        ownerId: "owner_1",
        name: "EnfPopulated",
        machineId: "machine_1",
        runtime: "codex",
        profileOwnerAuth: proof1,
      })

      // Unpinned machine (ownerSigEnforced: false) -> never flags needsProfileOwnerAuthBackfill
      sqlite.prepare("UPDATE community_machine SET metadata = ? WHERE id = 'machine_1'").run(
        JSON.stringify({ ownerSecurity: { ownerSig: true, ownerSigEnforced: false, ownerMsgSig: true } }),
      )
      for (const row of await q.listBotsForOwner(db, "owner_1")) {
        expect(row.needsProfileOwnerAuthBackfill).toBeUndefined()
      }

      // Enforced machine -> flags active & inactive NULL-proof bots only, never leaks metadata/proof
      sqlite.prepare("UPDATE community_machine SET metadata = ? WHERE id = 'machine_1'").run(
        JSON.stringify({ ownerSecurity: { ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true } }),
      )
      const listed = await q.listBotsForOwner(db, "owner_1")
      const byId = new Map(listed.map((b) => [b.id, b]))
      expect(byId.get("bot_enf_null_active")?.needsProfileOwnerAuthBackfill).toBe(true)
      expect(byId.get("bot_enf_null_inactive")?.needsProfileOwnerAuthBackfill).toBe(true)
      expect(byId.get("bot_enf_populated")?.needsProfileOwnerAuthBackfill).toBeUndefined()
      for (const row of listed) {
        expect("machineMetadata" in row).toBe(false)
        expect("hasProfileOwnerAuth" in row).toBe(false)
        expect("profileOwnerAuth" in row).toBe(false)
      }

      expect((await q.getBotOwnedBy(db, "bot_enf_null_active", "owner_1"))?.hasProfileOwnerAuth).toBeUndefined()
      expect((await q.getBotOwnedBy(db, "bot_enf_populated", "owner_1"))?.hasProfileOwnerAuth).toBe(true)

      // Atomic persistBotProfileOwnerAuthIfMissing: cross-owner rejected, first owner succeeds, second is no-op
      expect(await q.persistBotProfileOwnerAuthIfMissing(db, "bot_enf_null_active", "owner_other", proof1)).toBe(false)
      expect(await q.persistBotProfileOwnerAuthIfMissing(db, "bot_enf_null_active", "owner_1", proof1)).toBe(true)
      expect(await q.persistBotProfileOwnerAuthIfMissing(db, "bot_enf_null_active", "owner_1", proof2)).toBe(false)

      const afterBackfill = await q.listBotsForOwner(db, "owner_1")
      expect(afterBackfill.find((b) => b.id === "bot_enf_null_active")?.needsProfileOwnerAuthBackfill).toBeUndefined()
      expect((await q.getBotOwnedBy(db, "bot_enf_null_active", "owner_1"))?.hasProfileOwnerAuth).toBe(true)

      // Non-clearable invariant: unrelated mutations must never clear profile_owner_auth back to NULL
      await q.updateBot(db, "bot_enf_null_active", "owner_1", { description: "Bio untouched proof" })
      await q.setBotActive(db, "bot_enf_null_active", "owner_1", false)
      await q.setBotActive(db, "bot_enf_null_active", "owner_1", true)
      await q.updateBotRuntimeConfig(db, "bot_enf_null_active", "owner_1", {
        runtime: "codex",
        modelName: "gpt-5",
        reasoningEffort: "high",
      })
      await q.updateBotAllowRemoteMachines(db, "bot_enf_null_active", "owner_1", false)
      const syncedAfter = await q.listBotsForMachine(db, "machine_1")
      expect(syncedAfter.find((b) => b.id === "bot_enf_null_active")?.profileOwnerAuth).toEqual(proof1)
    } finally { sqlite.close() }
  })

  it("listOwnedBotIdentities returns minimal bound bots and survives pre-migration binding schema", async () => {
    const { db, sqlite } = createMigratedDatabase()
    try {
      sqlite.exec(`
        INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator)
          VALUES ('owner_2','Owner2','owner2@example.test',1,'2026-01-01','2026-01-01',0,NULL,'8888');
        INSERT INTO community_machine
          (id,user_id,display_name,hostname,platform,arch,available_runtimes,status,created_at,updated_at)
          VALUES ('machine_2','owner_2','Other Mac','host2','darwin','arm64','[]','online','2026-01-01','2026-01-01');
      `)
      await q.createBot(db, {
        botId: "bot_a", ownerId: "owner_1", name: "Alpha", machineId: "machine_1", runtime: "codex",
      })
      await q.createBot(db, {
        botId: "bot_deleted", ownerId: "owner_1", name: "Deleted", machineId: "machine_1", runtime: "codex",
      })
      await q.createBot(db, {
        botId: "bot_other", ownerId: "owner_2", name: "Other", machineId: "machine_2", runtime: "codex",
      })
      sqlite.prepare("UPDATE user SET image = ?, avatarVersion = 3 WHERE id = 'bot_a'")
        .run("/api/community/bots/bot_a/avatar")
      sqlite.prepare("UPDATE user SET deletedAt = '2027-01-01T00:00:00.000Z' WHERE id = 'bot_deleted'").run()
      // Unbound bot user without a community_bot_binding row must be excluded
      sqlite.prepare(
        `INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator)
          VALUES ('bot_unbound','Unbound','unbound@bots.alook.local',1,'2026-01-01','2026-01-01',1,'owner_1','7777')`,
      ).run()

      expect(await q.listOwnedBotIdentities(db, "owner_1")).toEqual([
        { id: "bot_a", name: "Alpha", image: "/api/community/bots/bot_a/avatar", avatarVersion: 3 },
      ])

      // Simulate rolling deploy where queue-worker rolls out before additive binding column migration
      sqlite.exec("ALTER TABLE community_bot_binding DROP COLUMN profile_owner_auth")
      const bindingCols = (sqlite.pragma("table_info(community_bot_binding)") as Array<{ name: string }>)
        .map((col) => col.name)
      expect(bindingCols).not.toContain("profile_owner_auth")
      expect(await q.listOwnedBotIdentities(db, "owner_1")).toEqual([
        { id: "bot_a", name: "Alpha", image: "/api/community/bots/bot_a/avatar", avatarVersion: 3 },
      ])
    } finally { sqlite.close() }
  })
})
