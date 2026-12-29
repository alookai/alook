import { and, eq, gt, lt, sql } from "drizzle-orm";
import {
  MOBILE_HANDOFF_CONFIRM_GRACE_MS,
  MOBILE_HANDOFF_MAX_FAILED_ATTEMPTS,
  MOBILE_HANDOFF_SCAN_TTL_MS,
  type MobileHandoffDeviceHint,
} from "../../lib/mobile-handoff-contract";
import { mobileSigninHandoff } from "../schema";
import type { Database } from "..";

const RETENTION_MS = 24 * 60 * 60 * 1000;

export type MobileSigninHandoffRow = typeof mobileSigninHandoff.$inferSelect;

export async function createHandoff(
  db: Database,
  data: { id: string; userId: string; qrTokenHash: string; codeHash: string },
  now = Date.now(),
): Promise<MobileSigninHandoffRow> {
  const cleanupBefore = now - RETENTION_MS;
  const terminalCleanup = db
    .select({ id: mobileSigninHandoff.id })
    .from(mobileSigninHandoff)
    .where(and(
      sql`${mobileSigninHandoff.status} IN ('consumed', 'rejected', 'cancelled', 'replaced', 'failed')`,
      lt(mobileSigninHandoff.updatedAt, cleanupBefore),
    ))
    .limit(100);
  const expiredCleanup = db
    .select({ id: mobileSigninHandoff.id })
    .from(mobileSigninHandoff)
    .where(lt(mobileSigninHandoff.expiresAt, cleanupBefore))
    .limit(100);
  const cleanup = db.delete(mobileSigninHandoff).where(
    sql`${mobileSigninHandoff.id} in (
      select "id" from (${terminalCleanup}) union all select "id" from (${expiredCleanup}) limit 100
    )`,
  );
  const replacePrior = db
    .update(mobileSigninHandoff)
    .set({ status: "replaced", ottCiphertext: null, replacedAt: now, updatedAt: now })
    .where(and(
      eq(mobileSigninHandoff.userId, data.userId),
      sql`${mobileSigninHandoff.status} IN ('pending', 'scanned', 'approved', 'exchanging')`,
    ));
  const insert = db
    .insert(mobileSigninHandoff)
    .values({
      ...data,
      status: "pending",
      failedAttempts: 0,
      expiresAt: now + MOBILE_HANDOFF_SCAN_TTL_MS,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  const results = await db.batch([cleanup, replacePrior, insert]);
  const row = (results[2] as MobileSigninHandoffRow[])[0];
  if (!row) throw new Error("mobile handoff creation did not return a row");
  return row;
}

export async function getDesktopHandoff(
  db: Database,
  data: { sessionId: string; userId: string },
): Promise<MobileSigninHandoffRow | null> {
  const rows = await db
    .select()
    .from(mobileSigninHandoff)
    .where(and(eq(mobileSigninHandoff.id, data.sessionId), eq(mobileSigninHandoff.userId, data.userId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function claimPendingHandoff(
  db: Database,
  data: ({ qrTokenHash: string } | { codeHash: string }) & {
    claimChallenge: string;
    deviceHint: MobileHandoffDeviceHint;
    sessionId?: string;
  },
  now = Date.now(),
): Promise<MobileSigninHandoffRow | null> {
  const secretMatch = "qrTokenHash" in data
    ? eq(mobileSigninHandoff.qrTokenHash, data.qrTokenHash)
    : eq(mobileSigninHandoff.codeHash, data.codeHash);
  const baseWhere = and(
    secretMatch,
    sql`${mobileSigninHandoff.status} = 'pending'`,
    gt(mobileSigninHandoff.expiresAt, now),
  );
  const rows = await db
    .update(mobileSigninHandoff)
    .set({
      status: "scanned",
      claimChallenge: data.claimChallenge,
      deviceHint: data.deviceHint,
      scannedAt: now,
      confirmExpiresAt: sql<number>`max(${mobileSigninHandoff.expiresAt}, ${now + MOBILE_HANDOFF_CONFIRM_GRACE_MS})`,
      updatedAt: now,
    })
    .where(data.sessionId ? and(baseWhere, eq(mobileSigninHandoff.id, data.sessionId)) : baseWhere)
    .returning();
  return rows[0] ?? null;
}

export async function recordFailedAttempt(
  db: Database,
  sessionId: string,
  now = Date.now(),
): Promise<MobileSigninHandoffRow | null> {
  const cap = MOBILE_HANDOFF_MAX_FAILED_ATTEMPTS;
  const rows = await db
    .update(mobileSigninHandoff)
    .set({
      failedAttempts: sql<number>`${mobileSigninHandoff.failedAttempts} + 1`,
      status: sql<MobileSigninHandoffRow["status"]>`case
        when ${mobileSigninHandoff.failedAttempts} + 1 >= ${cap} then 'failed'
        else ${mobileSigninHandoff.status} end`,
      ottCiphertext: sql<string | null>`case
        when ${mobileSigninHandoff.failedAttempts} + 1 >= ${cap} then NULL
        else ${mobileSigninHandoff.ottCiphertext} end`,
      failedAt: sql<number | null>`case
        when ${mobileSigninHandoff.failedAttempts} + 1 >= ${cap} then ${now}
        else ${mobileSigninHandoff.failedAt} end`,
      updatedAt: now,
    })
    .where(and(
      eq(mobileSigninHandoff.id, sessionId),
      sql`${mobileSigninHandoff.status} IN ('pending', 'scanned', 'approved')`,
      lt(mobileSigninHandoff.failedAttempts, cap),
    ))
    .returning();
  return rows[0] ?? null;
}

export async function approveHandoff(
  db: Database,
  data: { sessionId: string; userId: string; claimChallenge: string; ottCiphertext: string; ottHash: string },
  now = Date.now(),
): Promise<MobileSigninHandoffRow | null> {
  const rows = await db
    .update(mobileSigninHandoff)
    .set({
      status: "approved",
      ottCiphertext: data.ottCiphertext,
      ottHash: data.ottHash,
      approvedAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(mobileSigninHandoff.id, data.sessionId),
      eq(mobileSigninHandoff.userId, data.userId),
      eq(mobileSigninHandoff.status, "scanned"),
      eq(mobileSigninHandoff.claimChallenge, data.claimChallenge),
      gt(mobileSigninHandoff.confirmExpiresAt, now),
    ))
    .returning();
  return rows[0] ?? null;
}

export async function rejectHandoff(
  db: Database,
  data: { sessionId: string; userId: string },
  now = Date.now(),
): Promise<MobileSigninHandoffRow | null> {
  const rows = await db
    .update(mobileSigninHandoff)
    .set({ status: "rejected", ottCiphertext: null, rejectedAt: now, updatedAt: now })
    .where(and(
      eq(mobileSigninHandoff.id, data.sessionId),
      eq(mobileSigninHandoff.userId, data.userId),
      sql`${mobileSigninHandoff.status} IN ('pending', 'scanned')`,
    ))
    .returning();
  return rows[0] ?? null;
}

export async function getExchangeCandidate(
  db: Database,
  claimId: string,
): Promise<MobileSigninHandoffRow | null> {
  const rows = await db
    .select()
    .from(mobileSigninHandoff)
    .where(eq(mobileSigninHandoff.id, claimId))
    .limit(1);
  return rows[0] ?? null;
}

export async function claimExchange(
  db: Database,
  data: { claimId: string; claimChallenge: string },
  now = Date.now(),
): Promise<MobileSigninHandoffRow | null> {
  const rows = await db
    .update(mobileSigninHandoff)
    .set({ status: "exchanging", updatedAt: now })
    .where(and(
      eq(mobileSigninHandoff.id, data.claimId),
      eq(mobileSigninHandoff.status, "approved"),
      eq(mobileSigninHandoff.claimChallenge, data.claimChallenge),
      gt(mobileSigninHandoff.confirmExpiresAt, now),
    ))
    .returning();
  return rows[0] ?? null;
}

export async function finalizeExchange(
  db: Database,
  claimId: string,
  outcome: "consumed" | "failed",
  now = Date.now(),
): Promise<MobileSigninHandoffRow | null> {
  const patch = outcome === "consumed"
    ? { status: "consumed" as const, ottCiphertext: null, consumedAt: now, updatedAt: now }
    : { status: "failed" as const, ottCiphertext: null, failedAt: now, updatedAt: now };
  const rows = await db
    .update(mobileSigninHandoff)
    .set(patch)
    .where(and(eq(mobileSigninHandoff.id, claimId), eq(mobileSigninHandoff.status, "exchanging")))
    .returning();
  return rows[0] ?? null;
}
