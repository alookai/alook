import { asc, eq, sql } from "drizzle-orm"
import type { PartnerThemePackStatus } from "../../../community/partner-theme-pack"
import { partnerThemePacks, type PartnerThemePackRow } from "../../community-schema"
import type { Database } from "../.."

export const MAX_CATALOG_PARTNER_THEME_PACKS = 100

export interface UpsertPartnerThemePackInput {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly status: PartnerThemePackStatus
  readonly sortOrder: number
  readonly configJson: string
  readonly eligibleServerIdsJson: string | null
  readonly now: string
}

function clampCatalogLimit(limit: number): number {
  return Math.min(Math.max(1, Math.trunc(limit)), MAX_CATALOG_PARTNER_THEME_PACKS)
}

function buildStatusSliceSubquery(
  db: Database,
  status: "active" | "archived",
  safeLimit: number,
  aliasName: string,
) {
  return db
    .select()
    .from(partnerThemePacks)
    .where(eq(partnerThemePacks.status, status))
    .orderBy(asc(partnerThemePacks.sortOrder), asc(partnerThemePacks.id))
    .limit(safeLimit)
    .as(aliasName)
}

// Each status branch streams directly off idx_partner_theme_packs_status_sort
// with its own LIMIT so SQLite never falls back to a full-table scan or
// unbounded prefix seek when merging active and archived catalog entries.
export async function listCatalogPartnerThemePacks(
  db: Database,
  limit = MAX_CATALOG_PARTNER_THEME_PACKS,
): Promise<PartnerThemePackRow[]> {
  const safeLimit = clampCatalogLimit(limit)
  const activeSlice = buildStatusSliceSubquery(db, "active", safeLimit, "active_packs")
  const archivedSlice = buildStatusSliceSubquery(db, "archived", safeLimit, "archived_packs")
  return db
    .select()
    .from(activeSlice)
    .unionAll(db.select().from(archivedSlice))
    .orderBy(asc(activeSlice.sortOrder), asc(activeSlice.id))
    .limit(safeLimit)
}

export async function getPartnerThemePackById(
  db: Database,
  id: string,
): Promise<PartnerThemePackRow | null> {
  const [row] = await db
    .select()
    .from(partnerThemePacks)
    .where(eq(partnerThemePacks.id, id))
    .limit(1)
  return row ?? null
}

export async function upsertPartnerThemePack(
  db: Database,
  input: UpsertPartnerThemePackInput,
): Promise<PartnerThemePackRow> {
  const [row] = await db
    .insert(partnerThemePacks)
    .values({
      id: input.id,
      label: input.label,
      description: input.description,
      status: input.status,
      sortOrder: input.sortOrder,
      schemaVersion: 1,
      configJson: input.configJson,
      eligibleServerIdsJson: input.eligibleServerIdsJson,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .onConflictDoUpdate({
      target: partnerThemePacks.id,
      set: {
        label: input.label,
        description: input.description,
        status: input.status,
        sortOrder: input.sortOrder,
        schemaVersion: 1,
        configJson: input.configJson,
        eligibleServerIdsJson: input.eligibleServerIdsJson,
        version: sql`${partnerThemePacks.version} + 1`,
        updatedAt: input.now,
      },
    })
    .returning()
  return row!
}

export async function setPartnerThemePackStatus(
  db: Database,
  id: string,
  status: PartnerThemePackStatus,
  updatedAt: string,
): Promise<PartnerThemePackRow | null> {
  const [row] = await db
    .update(partnerThemePacks)
    .set({
      status,
      version: sql`${partnerThemePacks.version} + 1`,
      updatedAt,
    })
    .where(eq(partnerThemePacks.id, id))
    .returning()
  return row ?? null
}
