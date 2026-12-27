import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type Sqlite from "better-sqlite3"
import { getTableConfig } from "drizzle-orm/sqlite-core"
import { z } from "zod"
import * as productPlanQuery from "../../src/db/queries/product-plan"
import {
  productPlan,
  productPlanEntitlement,
  userProductPlan,
} from "../../src/db/product-plan-schema"
import { createMigratedDb } from "../helpers/migrated-db"
import {
  seedCategories,
  seedChannelMembers,
  seedChannels,
  seedMessages,
  seedReadStates,
  seedServerMembers,
  seedServers,
} from "../helpers/community-fixtures"

function createDatabase() {
  const { sqlite, db } = createMigratedDb()
  sqlite.exec(`
    DELETE FROM user_product_plan;
    DELETE FROM product_plan_entitlement;
    DELETE FROM product_plan;
  `)
  return { sqlite, db }
}

function seedPlan(sqlite: Sqlite.Database, input: {
  id: string
  displayName?: string
  isDefault?: boolean
  isActive?: boolean
  botsMax?: string
}) {
  sqlite.prepare(`
    INSERT INTO product_plan (id, display_name, is_default, is_active)
    VALUES (?, ?, ?, ?)
  `).run(
    input.id,
    input.displayName ?? input.id,
    input.isDefault ? 1 : 0,
    input.isActive === false ? 0 : 1,
  )
  if (input.botsMax !== undefined) {
    sqlite.prepare(`
      INSERT INTO product_plan_entitlement (plan_id, entitlement_key, value_json)
      VALUES (?, 'bots.max', ?)
    `).run(input.id, input.botsMax)
  }
  sqlite.prepare("INSERT INTO product_plan_entitlement (plan_id, entitlement_key, value_json) VALUES (?, 'machines.max', '10')").run(input.id)
}

function seedHuman(sqlite: Sqlite.Database, id: string, planId?: string) {
  sqlite.prepare(`
    INSERT INTO user (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, '2026-01-01', '2026-01-01')
  `).run(id, id, `${id}@test.local`)
  if (planId) {
    sqlite.prepare(`INSERT INTO user_product_plan (user_id, plan_id) VALUES (?, ?)`).run(id, planId)
  }
}

function seedBot(
  sqlite: Sqlite.Database,
  ownerId: string,
  id: string,
  createdAt: string,
  active = true,
) {
  sqlite.prepare(`
    INSERT INTO user (id, name, email, isBot, ownerUserId, createdAt, updatedAt)
    VALUES (?, ?, ?, 1, ?, ?, ?)
  `).run(id, id, `${id}@test.local`, ownerId, createdAt, createdAt)
  sqlite.prepare(`
    INSERT OR IGNORE INTO community_machine (id, user_id, display_name, created_at, updated_at)
    VALUES ('machine_1', ?, 'Machine 1', '2026-01-01', '2026-01-01')
  `).run(ownerId)
  sqlite.prepare(`
    INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
    VALUES (?, 'machine_1', 'codex', ?, '2026-01-01')
  `).run(id, active ? 1 : 0)
}

describe("generic product plan entitlement queries", () => {
  let sqlite: Sqlite.Database
  let db: ReturnType<typeof createDatabase>["db"]

  beforeEach(() => ({ sqlite, db } = createDatabase()))
  afterEach(() => sqlite.close())

  it("keeps runtime defaults, foreign keys, and indexes available in the Drizzle schema", () => {
    const planConfig = getTableConfig(productPlan)
    const entitlementConfig = getTableConfig(productPlanEntitlement)
    const assignmentConfig = getTableConfig(userProductPlan)

    expect(planConfig.indexes.map((index) => index.config.name)).toContain(
      "uq_product_plan_active_default",
    )
    expect(entitlementConfig.indexes.map((index) => index.config.name)).toContain(
      "idx_product_plan_entitlement_key",
    )
    expect(assignmentConfig.indexes.map((index) => index.config.name)).toContain(
      "idx_user_product_plan_plan",
    )
    expect(entitlementConfig.foreignKeys[0]?.reference().foreignTable).toBe(productPlan)
    expect(assignmentConfig.foreignKeys.map((key) => key.reference().foreignTable)).toEqual([
      expect.anything(),
      productPlan,
    ])

    for (const column of [
      productPlan.createdAt,
      productPlan.updatedAt,
      productPlanEntitlement.createdAt,
      productPlanEntitlement.updatedAt,
      userProductPlan.assignedAt,
      userProductPlan.updatedAt,
    ]) {
      expect(column.defaultFn?.()).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    }
  })

  it("uses the active default without an assignment and lets an explicit assignment override it", async () => {
    seedPlan(sqlite, { id: "default-plan", displayName: "Default", isDefault: true, botsMax: "3" })
    seedPlan(sqlite, { id: "larger-plan", displayName: "Larger", botsMax: "11" })
    seedHuman(sqlite, "unassigned")
    seedHuman(sqlite, "assigned", "larger-plan")

    await expect(productPlanQuery.resolveBotsMaxForUser(db as never, "unassigned")).resolves.toEqual({
      plan: { id: "default-plan", displayName: "Default" },
      value: 3,
      isFounder: false,
    })
    await expect(productPlanQuery.resolveBotsMaxForUser(db as never, "assigned")).resolves.toEqual({
      plan: { id: "larger-plan", displayName: "Larger" },
      value: 11,
      isFounder: false,
    })
  })

  it("resolves a newly inserted plan and structured entitlement without application branching", async () => {
    seedPlan(sqlite, { id: "new-tier", displayName: "New Tier", botsMax: "17" })
    seedHuman(sqlite, "owner", "new-tier")
    sqlite.prepare(`
      INSERT INTO product_plan_entitlement (plan_id, entitlement_key, value_json)
      VALUES ('new-tier', 'feature.workflow', '{"enabled":true,"modes":["fast"]}')
    `).run()
    sqlite.prepare(`
      INSERT INTO product_plan_entitlement (plan_id, entitlement_key, value_json)
      VALUES ('new-tier', 'feature.optional', 'null')
    `).run()

    await expect(productPlanQuery.resolveBotsMaxForUser(db as never, "owner")).resolves.toMatchObject({
      plan: { id: "new-tier" },
      value: 17,
    })
    await expect(productPlanQuery.resolveEntitlementForUser(
      db as never,
      "owner",
      "feature.workflow",
      z.object({ enabled: z.boolean(), modes: z.array(z.string()) }),
    )).resolves.toMatchObject({ value: { enabled: true, modes: ["fast"] } })
    await expect(productPlanQuery.resolveEntitlementForUser(
      db as never,
      "owner",
      "feature.optional",
      z.null(),
    )).resolves.toMatchObject({ value: null })
  })

  it("fails closed for missing, malformed, and inactive catalog data", async () => {
    seedPlan(sqlite, { id: "missing", isDefault: true })
    seedHuman(sqlite, "owner", "missing")

    await expect(productPlanQuery.resolveBotsMaxForUser(db as never, "owner")).rejects.toMatchObject({
      reason: "entitlement_missing",
    })

    sqlite.prepare(`
      INSERT INTO product_plan_entitlement (plan_id, entitlement_key, value_json)
      VALUES ('missing', 'bots.max', '"3"')
    `).run()
    await expect(productPlanQuery.resolveBotsMaxForUser(db as never, "owner")).rejects.toMatchObject({
      reason: "entitlement_malformed",
    })

    sqlite.prepare(`UPDATE product_plan SET is_active = 0 WHERE id = 'missing'`).run()
    await expect(productPlanQuery.resolveBotsMaxForUser(db as never, "owner")).rejects.toMatchObject({
      reason: "plan_unavailable",
    })
  })

  it("counts all live owned bots for creation capacity while counting Active separately", async () => {
    seedPlan(sqlite, { id: "free", displayName: "Free", isDefault: true, botsMax: "3" })
    seedHuman(sqlite, "owner")
    seedBot(sqlite, "owner", "active", "2026-01-01", true)
    seedBot(sqlite, "owner", "inactive", "2026-01-02", false)
    seedBot(sqlite, "owner", "deleted", "2026-01-03", true)
    sqlite.prepare(`UPDATE user SET deletedAt = '2026-02-01' WHERE id = 'deleted'`).run()

    await expect(productPlanQuery.getBotCapacitySummary(db as never, "owner")).resolves.toEqual({
      plan: { id: "free", displayName: "Free" },
      limit: 3,
      ownedCount: 2,
      activeCount: 1,
      isFounder: false,
    })
  })

  it("leaves assignment and active bots unchanged when the owner was deleted", async () => {
    seedPlan(sqlite, { id: "large", botsMax: "3" })
    seedPlan(sqlite, { id: "small", botsMax: "1" })
    seedHuman(sqlite, "owner", "large")
    seedBot(sqlite, "owner", "bot_a", "2026-01-01", true)
    seedBot(sqlite, "owner", "bot_b", "2026-01-02", true)
    seedBot(sqlite, "owner", "bot_c", "2026-01-03", true)
    sqlite.prepare("UPDATE user SET deletedAt = '2026-02-01' WHERE id = 'owner'").run()
    const beforePlan = sqlite.prepare("SELECT * FROM user_product_plan WHERE user_id = 'owner'").get()
    const beforeBots = sqlite.prepare("SELECT * FROM community_bot_binding ORDER BY user_id").all()

    await expect(productPlanQuery.assignUserPlan(db as never, "owner", "small"))
      .rejects.toThrow("PLAN_ASSIGNMENT_PROTECTED")

    expect(sqlite.prepare("SELECT * FROM user_product_plan WHERE user_id = 'owner'").get()).toEqual(beforePlan)
    expect(sqlite.prepare("SELECT * FROM community_bot_binding ORDER BY user_id").all()).toEqual(beforeBots)
  })

  it("keeps Founder on the referenced plan and follows its changing entitlements", async () => {
    seedPlan(sqlite, { id: "free", displayName: "Free", isDefault: true, botsMax: "3" })
    seedPlan(sqlite, { id: "house", displayName: "House", botsMax: "40" })
    seedHuman(sqlite, "owner", "house")
    sqlite.prepare("UPDATE user_product_plan SET is_founder=1 WHERE user_id='owner'").run()
    await expect(productPlanQuery.assignUserPlan(db as never, "owner", "free"))
      .rejects.toThrow("PLAN_ASSIGNMENT_PROTECTED")
    sqlite.prepare("UPDATE product_plan_entitlement SET value_json='50' WHERE plan_id='house' AND entitlement_key='bots.max'").run()
    await expect(productPlanQuery.getBotCapacitySummary(db as never, "owner")).resolves.toMatchObject({
      plan: { id: "house" }, isFounder: true, limit: 50,
    })
  })

  it("downgrades deterministically without deletion, while an upgrade never reactivates", async () => {
    seedPlan(sqlite, { id: "small", displayName: "Small", isDefault: true, botsMax: "2" })
    seedPlan(sqlite, { id: "large", displayName: "Large", botsMax: "5" })
    seedHuman(sqlite, "owner", "large")
    seedBot(sqlite, "owner", "bot_b", "2026-01-01", true)
    seedBot(sqlite, "owner", "bot_a", "2026-01-01", true)
    seedBot(sqlite, "owner", "bot_c", "2026-01-02", true)

    await expect(productPlanQuery.assignUserPlan(db as never, "owner", "small")).resolves.toMatchObject({
      plan: { id: "small", displayName: "Small" },
      limit: 2,
      deactivatedBotIds: ["bot_c"],
    })
    expect(sqlite.prepare(`
      SELECT u.id, b.is_active AS isActive
      FROM user u JOIN community_bot_binding b ON b.user_id = u.id
      WHERE u.ownerUserId = 'owner' ORDER BY u.id
    `).all()).toEqual([
      { id: "bot_a", isActive: 1 },
      { id: "bot_b", isActive: 1 },
      { id: "bot_c", isActive: 0 },
    ])

    await productPlanQuery.assignUserPlan(db as never, "owner", "large")
    expect(sqlite.prepare(`SELECT is_active FROM community_bot_binding WHERE user_id = 'bot_c'`).get())
      .toEqual({ is_active: 0 })
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM user WHERE ownerUserId = 'owner'`).get())
      .toEqual({ n: 3 })
  })

  it("reactivates atomically after advancing every participating non-empty scope to its execution-time latest message", async () => {
    seedPlan(sqlite, { id: "free", displayName: "Free", isDefault: true, botsMax: "5" })
    seedHuman(sqlite, "owner")
    seedBot(sqlite, "owner", "bot", "2026-01-01", false)
    seedHuman(sqlite, "peer")
    await seedServers(db, [{ id: "server", ownerId: "owner" }])
    await seedCategories(db, [{ id: "private_category", serverId: "server", private: 1 }])
    await seedChannels(db, [
      { id: "public", serverId: "server", type: "text" },
      { id: "thread_parent", serverId: "server", type: "text" },
      { id: "empty", serverId: "server", type: "text" },
      { id: "private", serverId: "server", categoryId: "private_category", type: "text" },
      { id: "thread", serverId: "server", type: "thread", parentChannelId: "thread_parent" },
      { id: "dm", type: "dm" },
    ])
    await seedServerMembers(db, [{ id: "sm_bot", serverId: "server", userId: "bot" }])
    await seedChannelMembers(db, [
      { id: "private_access", channelId: "private", userId: "bot", relation: "access" },
      { id: "private_owner", channelId: "private", userId: "owner", relation: "access" },
      { id: "thread_notify", channelId: "thread", userId: "bot", relation: "notify" },
      { id: "dm_bot", channelId: "dm", userId: "bot", relation: "access" },
      { id: "dm_peer", channelId: "dm", userId: "peer", relation: "access" },
    ])
    await seedMessages(db, [
      { id: "public_1", authorId: "owner", createdAt: "2026-02-01T00:00:01Z", channelId: "public", seq: 1 },
      { id: "public_2", authorId: "owner", createdAt: "2026-02-01T00:00:02Z", channelId: "public", seq: 2 },
      { id: "private_4", authorId: "owner", createdAt: "2026-02-01T00:00:04Z", channelId: "private", seq: 4 },
      { id: "thread_3", authorId: "owner", createdAt: "2026-02-01T00:00:03Z", channelId: "thread", seq: 3 },
      { id: "dm_7", authorId: "peer", createdAt: "2026-02-01T00:00:07Z", channelId: "dm", seq: 7 },
    ])
    await seedReadStates(db, [
      { id: "old_public_cursor", userId: "bot", channelId: "public", lastReadAt: "2026-02-01T00:00:01Z", lastReadMessageId: "public_1", lastReadSeq: 1 },
    ])

    await expect(productPlanQuery.getBotCapacitySummary(db as never, "owner")).resolves.toMatchObject({
      limit: 5,
      activeCount: 0,
    })
    const result = await import("../../src/db/queries/community/bot").then(({ setBotActive }) =>
      setBotActive(db as never, "bot", "owner", true),
    )
    expect(result).toMatchObject({ state: "updated", bot: { id: "bot", isActive: true } })
    expect(sqlite.prepare(`
      SELECT channel_id AS channelId, read_message_id AS messageId, read_seq AS seq
      FROM account_channel_cursor WHERE account_id = 'bot' AND read_message_id IS NOT NULL ORDER BY channel_id
    `).all()).toEqual([
      { channelId: "dm", messageId: "dm_7", seq: 7 },
      { channelId: "private", messageId: "private_4", seq: 4 },
      { channelId: "public", messageId: "public_2", seq: 2 },
      { channelId: "thread", messageId: "thread_3", seq: 3 },
    ])
    expect(sqlite.prepare(`SELECT revision FROM community_read_state_revision WHERE user_id = 'bot'`).get())
      .toEqual({ revision: 1 })
    expect(sqlite.prepare(`SELECT is_active FROM community_bot_binding WHERE user_id = 'bot'`).get())
      .toEqual({ is_active: 1 })

    sqlite.prepare(`
      INSERT INTO community_message (id, author_id, created_at, channel_id, seq)
      VALUES ('public_3', 'owner', '2026-02-01T00:00:08Z', 'public', 3)
    `).run()
    expect(sqlite.prepare(`
      SELECT read_seq AS last_read_seq FROM account_channel_cursor
      WHERE account_id = 'bot' AND channel_id = 'public'
    `).get()).toEqual({ last_read_seq: 2 })
  })

  it("fails closed when plan-targeted mutations cannot resolve a valid bots.max", async () => {
    seedPlan(sqlite, { id: "inactive", isActive: false, botsMax: "3" })
    seedPlan(sqlite, { id: "missing" })
    seedPlan(sqlite, { id: "active", botsMax: '"bad"' })
    seedHuman(sqlite, "owner")

    await expect(productPlanQuery.assignUserPlan(db as never, "owner", "inactive"))
      .rejects.toMatchObject({ reason: "plan_unavailable" })
    await expect(productPlanQuery.assignUserPlan(db as never, "owner", "missing"))
      .rejects.toMatchObject({ reason: "entitlement_missing" })
    await expect(productPlanQuery.assignUserPlan(db as never, "owner", "active"))
      .rejects.toMatchObject({ reason: "entitlement_malformed" })
  })

  it("keeps activation owner-scoped and deactivation idempotent", async () => {
    const { setBotActive } = await import("../../src/db/queries/community/bot")
    seedPlan(sqlite, { id: "free", isDefault: true, botsMax: "3" })
    seedHuman(sqlite, "owner")
    seedHuman(sqlite, "other_owner")
    seedBot(sqlite, "owner", "bot", "2026-01-01", true)

    await expect(setBotActive(db as never, "bot", "other_owner", false)).resolves.toEqual({
      state: "not_found",
    })
    expect(sqlite.prepare(`SELECT is_active FROM community_bot_binding WHERE user_id = 'bot'`).get())
      .toEqual({ is_active: 1 })

    await expect(setBotActive(db as never, "bot", "owner", false)).resolves.toMatchObject({
      state: "updated",
      bot: { id: "bot", isActive: false },
    })
    await expect(setBotActive(db as never, "bot", "owner", false)).resolves.toMatchObject({
      state: "unchanged",
      bot: { id: "bot", isActive: false },
    })
  })

  it("returns the raced state when a deactivation loses its final ownership predicate", async () => {
    const { setBotActive } = await import("../../src/db/queries/community/bot")
    seedPlan(sqlite, { id: "free", isDefault: true, botsMax: "3" })
    seedHuman(sqlite, "owner")
    seedBot(sqlite, "owner", "bot", "2026-01-01", true)
    const update = db.update.bind(db)
    let injectedRace = false
    db.update = ((table: Parameters<typeof update>[0]) => {
      if (!injectedRace) {
        injectedRace = true
        sqlite.prepare(`UPDATE community_bot_binding SET is_active = 0 WHERE user_id = 'bot'`).run()
      }
      return update(table)
    }) as typeof db.update

    await expect(setBotActive(db as never, "bot", "owner", false)).resolves.toMatchObject({
      state: "unchanged",
      bot: { id: "bot", isActive: false },
    })
  })

  it("returns capacity before activation cursor work when every active slot is occupied", async () => {
    const { setBotActive } = await import("../../src/db/queries/community/bot")
    seedPlan(sqlite, { id: "free", displayName: "Free", isDefault: true, botsMax: "2" })
    seedHuman(sqlite, "owner")
    seedBot(sqlite, "owner", "active", "2026-01-01", true)
    seedBot(sqlite, "owner", "target", "2026-01-02", false)
    sqlite.exec("UPDATE product_plan_entitlement SET value_json = '1' WHERE plan_id = 'free' AND entitlement_key = 'bots.max'")

    await expect(setBotActive(db as never, "target", "owner", true)).resolves.toMatchObject({
      state: "capacity",
      capacity: { limit: 1, activeCount: 1 },
    })
  })

  it("returns the raced state when another writer activates the target first", async () => {
    const { setBotActive } = await import("../../src/db/queries/community/bot")
    seedPlan(sqlite, { id: "free", isDefault: true, botsMax: "3" })
    seedHuman(sqlite, "owner")
    seedBot(sqlite, "owner", "bot", "2026-01-01", false)
    const executeBatch = db.batch.bind(db)
    db.batch = (async (statements: Parameters<typeof db.batch>[0]) => {
      sqlite.prepare(`UPDATE community_bot_binding SET is_active = 1 WHERE user_id = 'bot'`).run()
      return executeBatch(statements)
    }) as unknown as typeof db.batch

    await expect(setBotActive(db as never, "bot", "owner", true)).resolves.toMatchObject({
      state: "unchanged",
      bot: { id: "bot", isActive: true },
    })
  })

  it("rethrows an unexpected activation batch failure", async () => {
    const { setBotActive } = await import("../../src/db/queries/community/bot")
    seedPlan(sqlite, { id: "free", isDefault: true, botsMax: "3" })
    seedHuman(sqlite, "owner")
    seedBot(sqlite, "owner", "bot", "2026-01-01", false)
    db.batch = async () => { throw new Error("unexpected batch failure") }

    await expect(setBotActive(db as never, "bot", "owner", true))
      .rejects.toThrow("unexpected batch failure")
  })

  it("rolls cursor catch-up back when a concurrent activation consumes the final slot", async () => {
    const { setBotActive } = await import("../../src/db/queries/community/bot")
    seedPlan(sqlite, { id: "free", displayName: "Free", isDefault: true, botsMax: "2" })
    seedHuman(sqlite, "owner")
    seedBot(sqlite, "owner", "target", "2026-01-01", false)
    seedBot(sqlite, "owner", "racer", "2026-01-02", false)
    sqlite.exec("UPDATE product_plan_entitlement SET value_json = '1' WHERE plan_id = 'free' AND entitlement_key = 'bots.max'")
    await seedServers(db, [{ id: "server", ownerId: "owner" }])
    await seedChannels(db, [{ id: "public", serverId: "server", type: "text" }])
    await seedServerMembers(db, [{ id: "sm", serverId: "server", userId: "target" }])
    await seedMessages(db, [{ id: "message_1", authorId: "owner", createdAt: "2026-02-01T00:00:01Z", channelId: "public", seq: 1 }])
    const executeBatch = db.batch.bind(db)
    let injectedRace = false
    db.batch = (async (statements: Parameters<typeof db.batch>[0]) => {
      if (!injectedRace) {
        injectedRace = true
        sqlite.prepare(`UPDATE community_bot_binding SET is_active = 1 WHERE user_id = 'racer'`).run()
      }
      return executeBatch(statements)
    }) as unknown as typeof db.batch

    await expect(setBotActive(db as never, "target", "owner", true)).resolves.toEqual({
      state: "capacity",
      capacity: {
        plan: { id: "free", displayName: "Free" },
        limit: 1,
        ownedCount: 2,
        activeCount: 1,
        isFounder: false,
      },
    })
    expect(sqlite.prepare(`SELECT is_active FROM community_bot_binding WHERE user_id = 'target'`).get())
      .toEqual({ is_active: 0 })
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM account_channel_cursor WHERE account_id = 'target'`).get())
      .toEqual({ n: 0 })
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM community_read_state_revision WHERE user_id = 'target'`).get())
      .toEqual({ n: 0 })
  })
})
