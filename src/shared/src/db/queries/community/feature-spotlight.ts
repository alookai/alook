import { asc, desc, eq, sql } from "drizzle-orm"
import type { FeatureSpotlightDismissAction, FeatureSpotlightStatus } from "../../../community/feature-spotlight"
import { communityMessage } from "../../community-schema"
import {
  communityUserSpotlightDismissal,
  featureSpotlights,
  type CommunityUserSpotlightDismissalRow,
  type FeatureSpotlightRow,
} from "../../feature-spotlight-schema"
import { user } from "../../schema"
import type { Database } from "../.."

export const MAX_ACTIVE_FEATURE_SPOTLIGHTS = 20
export const MAX_USER_SPOTLIGHT_DISMISSALS = 64

export interface UpsertFeatureSpotlightInput {
  readonly id: string; readonly releaseVersion: string; readonly status: FeatureSpotlightStatus
  readonly priority: number; readonly payloadJson: string; readonly publishedAt: string
  readonly expiresAt: string; readonly now: string
}

export interface UpsertUserSpotlightDismissalInput {
  readonly userId: string; readonly spotlightId: string
  readonly action: FeatureSpotlightDismissAction; readonly dismissedAt: string
}

export interface UserSpotlightState {
  readonly dismissedIds: string[]; readonly accountCreatedAt: string | null; readonly hasSentMessage: boolean
}

const clampLimit = (limit: number, max: number) => Math.min(Math.max(1, Math.trunc(limit)), max)

export async function listActiveFeatureSpotlights(
  db: Database,
  limit = MAX_ACTIVE_FEATURE_SPOTLIGHTS,
): Promise<FeatureSpotlightRow[]> {
  return db
    .select()
    .from(featureSpotlights)
    .where(eq(featureSpotlights.status, "active"))
    .orderBy(desc(featureSpotlights.priority), desc(featureSpotlights.publishedAt), asc(featureSpotlights.id))
    .limit(clampLimit(limit, MAX_ACTIVE_FEATURE_SPOTLIGHTS))
}

export async function getFeatureSpotlightById(db: Database, id: string): Promise<FeatureSpotlightRow | null> {
  const [row] = await db.select().from(featureSpotlights).where(eq(featureSpotlights.id, id)).limit(1)
  return row ?? null
}

export async function upsertFeatureSpotlight(
  db: Database,
  input: UpsertFeatureSpotlightInput,
): Promise<FeatureSpotlightRow> {
  const [row] = await db
    .insert(featureSpotlights)
    .values({
      id: input.id, releaseVersion: input.releaseVersion, status: input.status, priority: input.priority,
      schemaVersion: 1, payloadJson: input.payloadJson, publishedAt: input.publishedAt,
      expiresAt: input.expiresAt, version: 1, createdAt: input.now, updatedAt: input.now,
    })
    .onConflictDoUpdate({
      target: featureSpotlights.id,
      set: {
        releaseVersion: input.releaseVersion, status: input.status, priority: input.priority,
        schemaVersion: 1, payloadJson: input.payloadJson, publishedAt: input.publishedAt,
        expiresAt: input.expiresAt, version: sql`${featureSpotlights.version} + 1`, updatedAt: input.now,
      },
    })
    .returning()
  return row!
}

export async function getUserSpotlightState(
  db: Database,
  userId: string,
  dismissalLimit = MAX_USER_SPOTLIGHT_DISMISSALS,
): Promise<UserSpotlightState> {
  const safeLimit = clampLimit(dismissalLimit, MAX_USER_SPOTLIGHT_DISMISSALS)
  const [userRows, dismissalRows, messageRows] = await db.batch([
    db.select({ createdAt: user.createdAt }).from(user).where(eq(user.id, userId)).limit(1),
    db
      .select({ spotlightId: communityUserSpotlightDismissal.spotlightId })
      .from(communityUserSpotlightDismissal)
      .where(eq(communityUserSpotlightDismissal.userId, userId))
      .orderBy(desc(communityUserSpotlightDismissal.dismissedAt), asc(communityUserSpotlightDismissal.spotlightId))
      .limit(safeLimit),
    db
      .select({ authorId: communityMessage.authorId })
      .from(communityMessage)
      .where(eq(communityMessage.authorId, userId))
      .limit(1),
  ])
  return {
    dismissedIds: dismissalRows.map((row) => row.spotlightId),
    accountCreatedAt: userRows[0]?.createdAt ?? null,
    hasSentMessage: messageRows.length > 0,
  }
}

export async function upsertUserSpotlightDismissal(
  db: Database,
  input: UpsertUserSpotlightDismissalInput,
): Promise<CommunityUserSpotlightDismissalRow> {
  const [row] = await db
    .insert(communityUserSpotlightDismissal)
    .values({
      userId: input.userId, spotlightId: input.spotlightId, action: input.action, dismissedAt: input.dismissedAt,
    })
    .onConflictDoUpdate({
      target: [communityUserSpotlightDismissal.userId, communityUserSpotlightDismissal.spotlightId],
      set: { action: input.action, dismissedAt: input.dismissedAt },
    })
    .returning()
  return row!
}
