import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  communityUserSpotlightDismissal,
  featureSpotlights,
} from "../../src/db/feature-spotlight-schema"
import { queries } from "../../src/db/exports"
import {
  getFeatureSpotlightById,
  getUserSpotlightState,
  listActiveFeatureSpotlights,
  MAX_ACTIVE_FEATURE_SPOTLIGHTS,
  upsertFeatureSpotlight,
  upsertUserSpotlightDismissal,
} from "../../src/db/queries/community/feature-spotlight"
import {
  assertMigratedTableConstraints,
  createMigratedDb,
  type MigratedDbHandle,
} from "../helpers/migrated-db"
import {
  assertNoBusinessTableScans,
  queryPlan,
  type BoundQuery,
} from "../helpers/query-plan"

const migration0191 = readFileSync(
  new URL("../../../web/migrations/0191_feature_spotlights.sql", import.meta.url),
  "utf8",
)

const SAMPLE_PAYLOAD_JSON = JSON.stringify({
  schemaVersion: 1,
  platforms: ["web", "desktop"],
  minAccountAgeHours: 24,
  allowIfSentMessage: true,
  slides: [
    {
      headline: { en: "Server Themes" },
      summary: { en: "Switch workspaces into curated themes." },
      visual: { kind: "scene_bundle", assetKey: "rel-2612/1111111111111111.html", alt: { en: "Theme preview" } },
      cta: { type: "none" },
    },
  ],
})

function seedUser(handle: MigratedDbHandle, id: string, createdAt: string): void {
  handle.sqlite
    .prepare(
      `INSERT INTO user (id, name, email, createdAt, updatedAt, isBot, discriminator)
       VALUES (?, ?, ?, ?, ?, 0, '1001')`,
    )
    .run(id, `User ${id}`, `${id}@example.test`, createdAt, createdAt)
}

function seedMessage(handle: MigratedDbHandle, authorId: string): void {
  handle.sqlite
    .prepare(
      `INSERT INTO community_channel (id, type, name, created_at)
       VALUES ('ch_spot_1', 'dm', 'dm', '2026-12-30T00:00:00.000Z')`,
    )
    .run()
  handle.sqlite
    .prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, created_at, seq)
       VALUES ('msg_spot_1', 'ch_spot_1', ?, 'hello', '2026-12-30T00:01:00.000Z', 1)`,
    )
    .run(authorId)
}

describe("feature_spotlights migration 0191 and indexed D1 queries", () => {
  let handle: MigratedDbHandle
  let loggedQueries: BoundQuery[]

  beforeEach(() => {
    loggedQueries = []
    handle = createMigratedDb({
      logQuery(sql, params) {
        loggedQueries.push({ sql, params })
      },
    })
  })

  afterEach(() => {
    handle.sqlite.close()
  })

  it("matches Drizzle metadata, index sort order, and re-runs migration 0191 idempotently", async () => {
    assertMigratedTableConstraints(handle.sqlite, featureSpotlights, {
      expectedForeignKeyCount: 0,
      expectedIndexes: ["idx_feature_spotlights_status_priority"],
      verifyIndexColumns: false,
    })
    assertMigratedTableConstraints(handle.sqlite, communityUserSpotlightDismissal, {
      expectedForeignKeyCount: 2,
      expectedIndexes: ["idx_spotlight_dismissal_user_time", "idx_spotlight_dismissal_spotlight"],
      verifyIndexColumns: false,
    })

    const idxCols = handle.sqlite.pragma("index_xinfo(idx_feature_spotlights_status_priority)") as Array<{
      name: string | null; desc: number; key: number
    }>
    expect(idxCols.filter((c) => c.key === 1).map((c) => [c.name, c.desc])).toEqual([
      ["status", 0],
      ["priority", 1],
      ["published_at", 1],
      ["id", 0],
    ])

    const inserted = await queries.communityFeatureSpotlight.upsertFeatureSpotlight(handle.db, {
      id: "rel-2612",
      releaseVersion: "26.12",
      status: "active",
      priority: 200,
      payloadJson: SAMPLE_PAYLOAD_JSON,
      publishedAt: "2026-12-30T00:00:00.000Z",
      expiresAt: "2027-01-15T00:00:00.000Z",
      now: "2026-12-30T00:00:00.000Z",
    })
    expect(inserted.version).toBe(1)

    expect(() => handle.sqlite.exec(migration0191)).not.toThrow()
    expect(await getFeatureSpotlightById(handle.db, "rel-2612")).toEqual(inserted)
  })

  it("streams active spotlights via idx_feature_spotlights_status_priority with 0 SCAN TABLE and 0 TEMP B-TREE", async () => {
    const now = "2026-12-30T00:00:00.000Z"
    const seeds = [
      { id: "rel-draft", status: "draft" as const, priority: 999, publishedAt: "2026-12-30T00:00:00.000Z" },
      { id: "rel-archived", status: "archived" as const, priority: 999, publishedAt: "2026-12-30T00:00:00.000Z" },
      { id: "rel-low", status: "active" as const, priority: 50, publishedAt: "2026-12-30T00:00:00.000Z" },
      { id: "rel-high-older", status: "active" as const, priority: 200, publishedAt: "2026-12-28T00:00:00.000Z" },
      { id: "rel-high-b", status: "active" as const, priority: 200, publishedAt: "2026-12-30T00:00:00.000Z" },
      { id: "rel-high-a", status: "active" as const, priority: 200, publishedAt: "2026-12-30T00:00:00.000Z" },
    ]
    for (const s of seeds) {
      await upsertFeatureSpotlight(handle.db, {
        ...s,
        releaseVersion: "26.12",
        payloadJson: SAMPLE_PAYLOAD_JSON,
        expiresAt: "2027-01-15T00:00:00.000Z",
        now,
      })
    }

    loggedQueries.length = 0
    const listed = await listActiveFeatureSpotlights(handle.db)
    expect(listed.map((r) => r.id)).toEqual(["rel-high-a", "rel-high-b", "rel-high-older", "rel-low"])
    expect(loggedQueries).toHaveLength(1)

    const listQuery = loggedQueries[0]!
    assertNoBusinessTableScans(handle.sqlite, listQuery)
    for (const stage of ["before", "after"] as const) {
      if (stage === "after") handle.sqlite.exec("ANALYZE")
      const plan = queryPlan(handle.sqlite, listQuery)
      expect(plan.some((r) => r.detail.includes("idx_feature_spotlights_status_priority"))).toBe(true)
      expect(plan.some((r) => r.detail.includes("USE TEMP B-TREE"))).toBe(false)
    }

    loggedQueries.length = 0
    const limited = await listActiveFeatureSpotlights(handle.db, MAX_ACTIVE_FEATURE_SPOTLIGHTS + 99)
    expect(limited).toHaveLength(4)
    expect(loggedQueries[0]!.params).toContain(MAX_ACTIVE_FEATURE_SPOTLIGHTS)

    // Atomic version increment on upsert
    const updated = await upsertFeatureSpotlight(handle.db, {
      id: "rel-low",
      releaseVersion: "26.12.1",
      status: "active",
      priority: 300,
      payloadJson: SAMPLE_PAYLOAD_JSON,
      publishedAt: "2026-12-30T00:00:00.000Z",
      expiresAt: "2027-01-20T00:00:00.000Z",
      now: "2026-12-31T00:00:00.000Z",
    })
    expect(updated.version).toBe(2)
    expect(await getFeatureSpotlightById(handle.db, "missing-id")).toBeNull()
  })

  it("reads user spotlight state via covering indexes, upserts dismissals idempotently, and cascades on user delete", async () => {
    seedUser(handle, "usr_alpha", "2026-12-01T00:00:00.000Z")
    await upsertFeatureSpotlight(handle.db, {
      id: "rel-a",
      releaseVersion: "26.12",
      status: "active",
      priority: 100,
      payloadJson: SAMPLE_PAYLOAD_JSON,
      publishedAt: "2026-12-20T00:00:00.000Z",
      expiresAt: "2027-01-20T00:00:00.000Z",
      now: "2026-12-20T00:00:00.000Z",
    })
    await upsertFeatureSpotlight(handle.db, {
      id: "rel-b",
      releaseVersion: "26.12.1",
      status: "active",
      priority: 200,
      payloadJson: SAMPLE_PAYLOAD_JSON,
      publishedAt: "2026-12-25T00:00:00.000Z",
      expiresAt: "2027-01-25T00:00:00.000Z",
      now: "2026-12-25T00:00:00.000Z",
    })

    const initial = await getUserSpotlightState(handle.db, "usr_alpha")
    expect(initial).toEqual({
      dismissedIds: [],
      accountCreatedAt: "2026-12-01T00:00:00.000Z",
      hasSentMessage: false,
    })

    await upsertUserSpotlightDismissal(handle.db, {
      userId: "usr_alpha",
      spotlightId: "rel-a",
      action: "dismissed",
      dismissedAt: "2026-12-29T00:00:00.000Z",
    })
    const upgraded = await upsertUserSpotlightDismissal(handle.db, {
      userId: "usr_alpha",
      spotlightId: "rel-a",
      action: "cta_clicked",
      dismissedAt: "2026-12-30T00:00:00.000Z",
    })
    expect(upgraded.action).toBe("cta_clicked")
    await upsertUserSpotlightDismissal(handle.db, {
      userId: "usr_alpha",
      spotlightId: "rel-b",
      action: "completed",
      dismissedAt: "2026-12-31T00:00:00.000Z",
    })
    seedMessage(handle, "usr_alpha")

    loggedQueries.length = 0
    const state = await getUserSpotlightState(handle.db, "usr_alpha")
    expect(state).toEqual({
      dismissedIds: ["rel-b", "rel-a"],
      accountCreatedAt: "2026-12-01T00:00:00.000Z",
      hasSentMessage: true,
    })

    handle.sqlite.exec("ANALYZE")
    for (const q of loggedQueries) {
      assertNoBusinessTableScans(handle.sqlite, q)
      const plan = queryPlan(handle.sqlite, q)
      expect(plan.some((r) => r.detail.includes("USE TEMP B-TREE"))).toBe(false)
    }
    const msgQuery = loggedQueries.find((q) => q.sql.includes("community_message"))!
    expect(
      queryPlan(handle.sqlite, msgQuery).some((r) =>
        r.detail.includes("idx_community_message_author_id_lookup"),
      ),
    ).toBe(true)

    // Missing user returns null accountCreatedAt
    expect(await getUserSpotlightState(handle.db, "usr_unknown")).toEqual({
      dismissedIds: [],
      accountCreatedAt: null,
      hasSentMessage: false,
    })

    // ON DELETE CASCADE cleans dismissals when user is deleted
    handle.sqlite.prepare("DELETE FROM community_message WHERE author_id = ?").run("usr_alpha")
    handle.sqlite.prepare("DELETE FROM user WHERE id = ?").run("usr_alpha")
    const remaining = handle.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM community_user_spotlight_dismissal WHERE user_id = ?")
      .get("usr_alpha") as { cnt: number }
    expect(remaining.cnt).toBe(0)
  })

  it("enforces DB CHECK constraints including UTF-8 byte cap on payload_json", () => {
    const stmt = handle.sqlite.prepare(`
      INSERT INTO feature_spotlights (
        id, release_version, status, priority, schema_version,
        payload_json, published_at, expires_at, version, created_at, updated_at
      ) VALUES (
        @id, @release_version, @status, @priority, @schema_version,
        @payload_json, @published_at, @expires_at, @version, @created_at, @updated_at
      )
    `)
    const base = {
      id: "rel-2612",
      release_version: "26.12",
      status: "draft",
      priority: 100,
      schema_version: 1,
      payload_json: "{}",
      published_at: "2026-12-30T00:00:00.000Z",
      expires_at: "2027-01-15T00:00:00.000Z",
      version: 1,
      created_at: "2026-12-30T00:00:00.000Z",
      updated_at: "2026-12-30T00:00:00.000Z",
    }
    const invalid: Array<Partial<typeof base>> = [
      { id: "" },
      { id: "123456" },
      { id: "InvalidUpper" },
      { id: "-bad" },
      { id: "a".repeat(49) },
      { release_version: "" },
      { release_version: "26.12!" },
      { status: "published" },
      { priority: -1 },
      { priority: 10001 },
      { schema_version: 2 },
      { payload_json: "{" },
      { payload_json: "a".repeat(16385) },
      { payload_json: "😀".repeat(4097) },
      { published_at: "short" },
      { expires_at: "2026-12-30T00:00:00.000Z" },
      { expires_at: "2026-12-29T00:00:00.000Z" },
      { version: 0 },
    ]
    for (const override of invalid) {
      expect(() => stmt.run({ ...base, ...override })).toThrow(/CHECK/)
    }

    // Exact 16,384-byte UTF-8 boundary succeeds
    expect(() =>
      stmt.run({ ...base, id: "a".repeat(48), payload_json: `{${" ".repeat(16382)}}` }),
    ).not.toThrow()

    // Invalid dismissal action rejected by CHECK
    seedUser(handle, "usr_chk", "2026-12-01T00:00:00.000Z")
    expect(() =>
      handle.sqlite
        .prepare(
          `INSERT INTO community_user_spotlight_dismissal (user_id, spotlight_id, action, dismissed_at)
           VALUES ('usr_chk', ?, 'invalid', '2026-12-30T00:00:00.000Z')`,
        )
        .run("a".repeat(48)),
    ).toThrow(/CHECK/)
  })
})
