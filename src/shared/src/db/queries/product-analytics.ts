import { and, eq, isNull, sql } from "drizzle-orm";
import {
  userAttribution,
  type ProductFunnelConversationType,
  type UserAttributionClientType,
  type UserAttributionEntrySource,
  type UserAttributionSignupMethod,
} from "../product-analytics-schema";
import { user } from "../schema";
import type { Database } from "..";

const ATTRIBUTION_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function recordSignupBaseline(
  db: Database,
  input: {
    userId: string;
    signupMethod: UserAttributionSignupMethod;
    appVersion: string;
    entrySource?: UserAttributionEntrySource;
    clientType?: UserAttributionClientType;
    now?: string;
  },
): Promise<void> {
  await db
    .insert(userAttribution)
    .values({
      userId: input.userId,
      entrySource: input.entrySource ?? "web_direct",
      clientType: input.clientType ?? "web",
      signupMethod: input.signupMethod,
      signupAppVersion: input.appVersion,
      createdAt: input.now ?? new Date().toISOString(),
    })
    .onConflictDoNothing({ target: userAttribution.userId });
}

export async function enrichUserAttribution(
  db: Database,
  input: {
    userId: string;
    entrySource: UserAttributionEntrySource;
    clientType: UserAttributionClientType;
    appVersion: string;
    signupMethod?: UserAttributionSignupMethod;
    firstLandingPage?: string | null;
    firstReferrerHost?: string | null;
    utmSource?: string | null;
    utmMedium?: string | null;
    utmCampaign?: string | null;
    utmContent?: string | null;
    utmTerm?: string | null;
    firstTouchAt?: string | null;
    maxAccountAgeMs?: number;
    now?: string;
  },
): Promise<{ updated: boolean }> {
  const now = input.now ?? new Date().toISOString();
  const [owner] = await db
    .select({ id: user.id, createdAt: user.createdAt, isBot: user.isBot, deletedAt: user.deletedAt })
    .from(user)
    .where(eq(user.id, input.userId))
    .limit(1);
  if (!owner || owner.isBot || owner.deletedAt !== null) return { updated: false };

  const maxAgeMs =
    typeof input.maxAccountAgeMs === "number"
    && Number.isFinite(input.maxAccountAgeMs)
    && input.maxAccountAgeMs >= 0
      ? Math.min(input.maxAccountAgeMs, ATTRIBUTION_WINDOW_MS)
      : ATTRIBUTION_WINDOW_MS;
  const nowMs = Date.parse(now);
  const createdMs = Date.parse(owner.createdAt);
  if (Number.isFinite(nowMs) && Number.isFinite(createdMs) && nowMs - createdMs > maxAgeMs) {
    return { updated: false };
  }

  const fields = {
    entrySource: input.entrySource,
    clientType: input.clientType,
    firstLandingPage: input.firstLandingPage ?? null,
    firstReferrerHost: input.firstReferrerHost ?? null,
    utmSource: input.utmSource ?? null,
    utmMedium: input.utmMedium ?? null,
    utmCampaign: input.utmCampaign ?? null,
    utmContent: input.utmContent ?? null,
    utmTerm: input.utmTerm ?? null,
    firstTouchAt: input.firstTouchAt ?? null,
    attributedAt: now,
  };
  const rows = await db
    .insert(userAttribution)
    .values({ ...fields, userId: input.userId, signupMethod: input.signupMethod ?? "unknown", signupAppVersion: input.appVersion, createdAt: owner.createdAt })
    .onConflictDoUpdate({
      target: userAttribution.userId,
      set: {
        ...fields,
        ...(input.signupMethod && input.signupMethod !== "unknown"
          ? { signupMethod: sql<UserAttributionSignupMethod>`CASE WHEN ${userAttribution.signupMethod} = 'unknown' THEN ${input.signupMethod} ELSE ${userAttribution.signupMethod} END` }
          : {}),
      },
      setWhere: isNull(userAttribution.attributedAt),
    })
    .returning({ userId: userAttribution.userId });
  return { updated: rows.length === 1 };
}

export function buildGetPendingFirstHumanMessageQuery(db: Database, userId: string) {
  return db
    .select({ entrySource: userAttribution.entrySource })
    .from(userAttribution)
    .where(and(eq(userAttribution.userId, userId), isNull(userAttribution.firstHumanMessageAt)))
    .limit(1);
}

export async function getPendingFirstHumanMessage(
  db: Database,
  userId: string,
): Promise<{ entrySource: UserAttributionEntrySource } | null> {
  const rows = await buildGetPendingFirstHumanMessageQuery(db, userId);
  return rows[0] ?? null;
}

export async function recordFirstHumanMessage(
  db: Database,
  input: { userId: string; conversationType: ProductFunnelConversationType; appVersion: string; now?: string },
): Promise<{ recorded: boolean }> {
  const rows = await db
    .update(userAttribution)
    .set({
      firstHumanMessageAt: input.now ?? new Date().toISOString(),
      firstHumanMessageSurface: input.conversationType,
      firstHumanMessageAppVersion: input.appVersion,
    })
    .where(and(eq(userAttribution.userId, input.userId), isNull(userAttribution.firstHumanMessageAt)))
    .returning({ userId: userAttribution.userId });
  return { recorded: rows.length === 1 };
}

export async function recordFirstCheckout(
  db: Database,
  input: { userId: string; planId: string; appVersion: string; now?: string },
): Promise<{ recorded: boolean }> {
  const rows = await db
    .update(userAttribution)
    .set({
      firstCheckoutAt: input.now ?? new Date().toISOString(),
      firstCheckoutPlanId: input.planId,
      firstCheckoutAppVersion: input.appVersion,
    })
    .where(and(eq(userAttribution.userId, input.userId), isNull(userAttribution.firstCheckoutAt)))
    .returning({ userId: userAttribution.userId });
  return { recorded: rows.length === 1 };
}
