import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { partnerThemePacks } from "../../src/db/community-schema"
import { queries } from "../../src/db/exports"
import {
  MAX_CATALOG_PARTNER_THEME_PACKS,
  getPartnerThemePackById,
  listCatalogPartnerThemePacks,
  setPartnerThemePackStatus,
  upsertPartnerThemePack,
} from "../../src/db/queries/community/partner-theme-pack"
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

const migration0186 = readFileSync(
  new URL("../../../web/migrations/0186_partner_theme_packs.sql", import.meta.url),
  "utf8",
)

const SAMPLE_CONFIG_JSON = JSON.stringify({
  schemaVersion: 1,
  tokens: {
    light: {
      "--background": "#f4f3ef",
      "--foreground": "#0b0f2a",
      "--primary": "#2d2de6",
      "--primary-foreground": "#ffffff",
    },
    dark: {
      "--background": "#090b12",
      "--foreground": "#f4f5fb",
      "--primary": "#6372ff",
      "--primary-foreground": "#080a14",
    },
  },
  swatch: {
    light: {
      background: "#f4f3ef",
      sidebar: "#eae8e2",
      primary: "#2d2de6",
      accent: "#e4e3f6",
      foreground: "#0b0f2a",
    },
    dark: {
      background: "#090b12",
      sidebar: "#101322",
      primary: "#6372ff",
      accent: "#1c2240",
      foreground: "#f4f5fb",
    },
  },
  decoration: {
    sidebar: { type: "none" },
  },
})

describe("partner_theme_packs migration 0186 and bounded D1 queries", () => {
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

  it("matches Drizzle schema metadata, index columns, and re-runs migration 0186 idempotently", async () => {
    assertMigratedTableConstraints(handle.sqlite, partnerThemePacks, {
      expectedForeignKeyCount: 0,
      expectedIndexes: ["idx_partner_theme_packs_status_sort"],
      verifyIndexColumns: true,
    })

    const inserted = await queries.communityPartnerThemePack.upsertPartnerThemePack(handle.db, {
      id: "partner-idempotent",
      label: "Idempotent Pack",
      description: "Survives migration re-run",
      status: "active",
      sortOrder: 10,
      configJson: SAMPLE_CONFIG_JSON,
      eligibleServerIdsJson: null,
      now: "2026-12-30T00:00:00.000Z",
    })
    expect(inserted.version).toBe(1)

    expect(() => handle.sqlite.exec(migration0186)).not.toThrow()
    const after = await getPartnerThemePackById(handle.db, "partner-idempotent")
    expect(after).toEqual(inserted)
  })

  it(
    "lists active and archived packs ordered by sort_order, id via idx_partner_theme_packs_status_sort",
    async () => {
    const now = "2026-12-30T00:00:00.000Z"
    const seeds = [
      { id: "draft-pack", label: "Draft", status: "draft" as const, sortOrder: 1 },
      { id: "pack-b", label: "Pack B", status: "active" as const, sortOrder: 20 },
      { id: "pack-a", label: "Pack A", status: "active" as const, sortOrder: 20 },
      { id: "archived-early", label: "Archived Early", status: "archived" as const, sortOrder: 5 },
      { id: "pack-z", label: "Pack Z", status: "active" as const, sortOrder: 50 },
    ]
    for (const seed of seeds) {
      await upsertPartnerThemePack(handle.db, {
        ...seed,
        description: `${seed.label} description`,
        configJson: SAMPLE_CONFIG_JSON,
        eligibleServerIdsJson: null,
        now,
      })
    }

    loggedQueries.length = 0
    const catalog = await listCatalogPartnerThemePacks(handle.db)
    expect(catalog.map((row) => row.id)).toEqual([
      "archived-early",
      "pack-a",
      "pack-b",
      "pack-z",
    ])
    expect(loggedQueries).toHaveLength(1)

    const listQuery = loggedQueries[0]!
    assertNoBusinessTableScans(handle.sqlite, listQuery)
    const planBeforeAnalyze = queryPlan(handle.sqlite, listQuery)
    expect(
      planBeforeAnalyze.some((row) => row.detail.includes("idx_partner_theme_packs_status_sort")),
    ).toBe(true)

    // Verify plan stability after ANALYZE
    handle.sqlite.exec("ANALYZE")
    assertNoBusinessTableScans(handle.sqlite, listQuery)
    const planAfterAnalyze = queryPlan(handle.sqlite, listQuery)
    expect(
      planAfterAnalyze.some((row) => row.detail.includes("idx_partner_theme_packs_status_sort")),
    ).toBe(true)

    // Explicit limit and clamping bounds
    const limited = await listCatalogPartnerThemePacks(handle.db, 2)
    expect(limited.map((row) => row.id)).toEqual(["archived-early", "pack-a"])

    const floorClamped = await listCatalogPartnerThemePacks(handle.db, 0)
    expect(floorClamped.map((row) => row.id)).toEqual(["archived-early"])

    loggedQueries.length = 0
    await listCatalogPartnerThemePacks(handle.db, MAX_CATALOG_PARTNER_THEME_PACKS + 50)
    expect(loggedQueries[0]!.params).toContain(MAX_CATALOG_PARTNER_THEME_PACKS)
  })

  it("supports getPartnerThemePackById, atomic upsert version increments, and status updates", async () => {
    expect(await getPartnerThemePackById(handle.db, "missing-pack")).toBeNull()

    const created = await upsertPartnerThemePack(handle.db, {
      id: "partner-tokyo",
      label: "Tokyo Partner",
      description: "First version",
      status: "draft",
      sortOrder: 40,
      configJson: SAMPLE_CONFIG_JSON,
      eligibleServerIdsJson: '["srv_tokyo"]',
      now: "2026-12-30T01:00:00.000Z",
    })
    expect(created).toEqual({
      id: "partner-tokyo",
      label: "Tokyo Partner",
      description: "First version",
      status: "draft",
      sortOrder: 40,
      schemaVersion: 1,
      configJson: SAMPLE_CONFIG_JSON,
      eligibleServerIdsJson: '["srv_tokyo"]',
      version: 1,
      createdAt: "2026-12-30T01:00:00.000Z",
      updatedAt: "2026-12-30T01:00:00.000Z",
    })

    const updated = await upsertPartnerThemePack(handle.db, {
      id: "partner-tokyo",
      label: "Tokyo Partner v2",
      description: "Updated description",
      status: "active",
      sortOrder: 15,
      configJson: SAMPLE_CONFIG_JSON,
      eligibleServerIdsJson: null,
      now: "2026-12-30T02:00:00.000Z",
    })
    expect(updated).toEqual({
      id: "partner-tokyo",
      label: "Tokyo Partner v2",
      description: "Updated description",
      status: "active",
      sortOrder: 15,
      schemaVersion: 1,
      configJson: SAMPLE_CONFIG_JSON,
      eligibleServerIdsJson: null,
      version: 2,
      createdAt: "2026-12-30T01:00:00.000Z",
      updatedAt: "2026-12-30T02:00:00.000Z",
    })

    const archived = await setPartnerThemePackStatus(
      handle.db,
      "partner-tokyo",
      "archived",
      "2026-12-30T03:00:00.000Z",
    )
    expect(archived).toEqual({
      ...updated,
      status: "archived",
      version: 3,
      updatedAt: "2026-12-30T03:00:00.000Z",
    })

    expect(
      await setPartnerThemePackStatus(
        handle.db,
        "missing-pack",
        "active",
        "2026-12-30T03:00:00.000Z",
      ),
    ).toBeNull()

    const fetched = await getPartnerThemePackById(handle.db, "partner-tokyo")
    expect(fetched).toEqual(archived)
  })

  it("enforces DB CHECK constraints on slug, status, 8 KiB config_json, bounds, and version", () => {
    const stmt = handle.sqlite.prepare(`
      INSERT INTO partner_theme_packs (
        id, label, description, status, sort_order, schema_version,
        config_json, eligible_server_ids_json, version, created_at, updated_at
      ) VALUES (
        @id, @label, @description, @status, @sort_order, @schema_version,
        @config_json, @eligible_server_ids_json, @version, @created_at, @updated_at
      )
    `)

    const baseRow = {
      id: "valid-pack-1",
      label: "Valid Pack",
      description: "Desc",
      status: "draft",
      sort_order: 100,
      schema_version: 1,
      config_json: "{}",
      eligible_server_ids_json: null as string | null,
      version: 1,
      created_at: "2026-12-30T00:00:00.000Z",
      updated_at: "2026-12-30T00:00:00.000Z",
    }

    const invalidRows: Array<Partial<typeof baseRow>> = [
      { id: "" },
      { id: "a".repeat(65) },
      { id: "InvalidUpper" },
      { id: "-leading-dash" },
      { id: "_leading-underscore" },
      { id: "../traversal" },
      { label: "" },
      { label: "   " },
      { label: "x".repeat(65) },
      { description: "d".repeat(201) },
      { status: "retired" },
      { status: "published" },
      { sort_order: -1 },
      { sort_order: 10001 },
      { schema_version: 2 },
      { config_json: "{" },
      { config_json: "a".repeat(8193) },
      { config_json: "😀".repeat(2049) },
      { eligible_server_ids_json: "[" },
      { eligible_server_ids_json: "a".repeat(4097) },
      { version: 0 },
    ]

    for (const override of invalidRows) {
      expect(() => stmt.run({ ...baseRow, ...override })).toThrow(/CHECK/)
    }

    // Boundary valid row: exact 8192 bytes config_json & 4096 bytes eligible_server_ids_json
    expect(() =>
      stmt.run({
        ...baseRow,
        id: "a".repeat(64),
        config_json: `{${" ".repeat(8190)}}`,
        eligible_server_ids_json: `[${" ".repeat(4094)}]`,
      }),
    ).not.toThrow()
  })
})
