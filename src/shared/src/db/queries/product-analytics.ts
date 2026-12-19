import { eq, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { BillingPurchaseType } from "../billing-schema";
import {
  productFunnelEvent,
  userAttribution,
  type ProductFunnelConversationType,
  type UserAttributionClientType,
  type UserAttributionEntrySource,
  type UserAttributionSignupMethod,
} from "../product-analytics-schema";
import { user } from "../schema";
import type { Database } from "..";

const ATTRIBUTION_WINDOW_MS = 24 * 60 * 60 * 1000;

type BaseFunnelEvent = { userId: string; appVersion: string; sourceId: string; dedupeKey: string; now?: string };

export type ProductFunnelEventInput =
  | (BaseFunnelEvent & { eventName: "sign_up" | "runtime_connected" })
  | (BaseFunnelEvent & { eventName: "first_human_message"; conversationType: ProductFunnelConversationType })
  | (BaseFunnelEvent & { eventName: "begin_checkout"; planId: string; currency: string; valueMinor: number })
  | (BaseFunnelEvent & { eventName: "purchase"; planId: string; purchaseType: BillingPurchaseType; currency: string; valueMinor: number });

export function recordProductFunnelEventStatement(db: Database, input: ProductFunnelEventInput) {
  const isBilling = input.eventName === "begin_checkout" || input.eventName === "purchase";
  return db
    .insert(productFunnelEvent)
    .values({
      id: nanoid(),
      userId: input.userId,
      eventName: input.eventName,
      appVersion: input.appVersion,
      conversationType: input.eventName === "first_human_message" ? input.conversationType : null,
      planId: isBilling ? input.planId : null,
      purchaseType: input.eventName === "purchase" ? input.purchaseType : null,
      currency: isBilling ? input.currency.toUpperCase() : null,
      valueMinor: isBilling ? input.valueMinor : null,
      sourceId: input.sourceId,
      dedupeKey: input.dedupeKey,
      createdAt: input.now ?? new Date().toISOString(),
    })
    .onConflictDoNothing({ target: productFunnelEvent.dedupeKey });
}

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
  const now = input.now ?? new Date().toISOString();
  await db.batch([
    db
      .insert(userAttribution)
      .values({
        userId: input.userId,
        entrySource: input.entrySource ?? "web_direct",
        clientType: input.clientType ?? "web",
        signupMethod: input.signupMethod,
        signupAppVersion: input.appVersion,
        createdAt: now,
      })
      .onConflictDoNothing({ target: userAttribution.userId }),
    recordProductFunnelEventStatement(db, {
      eventName: "sign_up",
      userId: input.userId,
      appVersion: input.appVersion,
      sourceId: input.userId,
      dedupeKey: `sign_up:${input.userId}`,
      now,
    }),
  ]);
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

  const nowMs = Date.parse(now);
  const createdMs = Date.parse(owner.createdAt);
  if (Number.isFinite(nowMs) && Number.isFinite(createdMs) && nowMs - createdMs > ATTRIBUTION_WINDOW_MS) {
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
    .values({
      ...fields,
      userId: input.userId,
      signupMethod: input.signupMethod ?? "unknown",
      signupAppVersion: input.appVersion,
      createdAt: owner.createdAt,
    })
    .onConflictDoUpdate({
      target: userAttribution.userId,
      set: {
        ...fields,
        ...(input.signupMethod && input.signupMethod !== "unknown"
          ? {
              signupMethod: sql<UserAttributionSignupMethod>`CASE
                WHEN ${userAttribution.signupMethod} = 'unknown' THEN ${input.signupMethod}
                ELSE ${userAttribution.signupMethod}
              END`,
            }
          : {}),
      },
      setWhere: isNull(userAttribution.attributedAt),
    })
    .returning({ userId: userAttribution.userId });

  return { updated: rows.length === 1 };
}
