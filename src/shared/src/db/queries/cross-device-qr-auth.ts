import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import {
  QR_SIGNIN_CONFIRM_GRACE_MS,
  QR_SIGNIN_MAX_FAILED_ATTEMPTS,
  QR_SIGNIN_SCAN_TTL_MS,
  type QrSigninClientType,
  type QrSigninDeviceHint,
  type QrSigninScannerClientType,
} from "../../lib/cross-device-qr-auth-values";
import { qrSigninSession } from "../schema";
import type { Database } from "..";

export {
  approveHandoff,
  claimExchange,
  claimPendingHandoff,
  createHandoff,
  finalizeExchange,
  getDesktopHandoff,
  getExchangeCandidate,
  recordFailedAttempt,
  rejectHandoff,
  type MobileSigninHandoffRow,
} from "./mobile-handoff";

const RETENTION_MS = 24 * 60 * 60 * 1000;

export type QrSigninSessionRow = typeof qrSigninSession.$inferSelect;

export async function createQrSigninSession(
  db: Database,
  data: {
    id: string;
    qrTokenHash: string;
    pkceChallenge: string;
    clientType: QrSigninClientType;
    deviceHint: QrSigninDeviceHint;
    locationHint?: string | null;
    requesterCountry?: string | null;
    requesterCityHash?: string | null;
    requesterAsnHash?: string | null;
    challengeCode: string;
    redirectPath: string;
  },
  now = Date.now(),
): Promise<QrSigninSessionRow> {
  const cleanupBefore = now - RETENTION_MS;
  const terminalCleanup = db
    .select({ id: qrSigninSession.id })
    .from(qrSigninSession)
    .where(and(
      sql`${qrSigninSession.status} IN ('consumed', 'rejected', 'cancelled', 'failed')`,
      lt(qrSigninSession.updatedAt, cleanupBefore),
    ))
    .limit(100);
  const expiredCleanup = db
    .select({ id: qrSigninSession.id })
    .from(qrSigninSession)
    .where(lt(qrSigninSession.expiresAt, cleanupBefore))
    .limit(100);
  const cleanup = db.delete(qrSigninSession).where(
    sql`${qrSigninSession.id} in (
      select "id" from (${terminalCleanup}) union all select "id" from (${expiredCleanup}) limit 100
    )`,
  );
  const insert = db
    .insert(qrSigninSession)
    .values({
      id: data.id,
      qrTokenHash: data.qrTokenHash,
      pkceChallenge: data.pkceChallenge,
      status: "pending",
      clientType: data.clientType,
      deviceHint: data.deviceHint,
      locationHint: data.locationHint ?? null,
      requesterCountry: data.requesterCountry ?? null,
      requesterCityHash: data.requesterCityHash ?? null,
      requesterAsnHash: data.requesterAsnHash ?? null,
      challengeCode: data.challengeCode,
      requireNumberMatch: 0,
      redirectPath: data.redirectPath,
      failedAttempts: 0,
      expiresAt: now + QR_SIGNIN_SCAN_TTL_MS,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  const results = await db.batch([cleanup, insert]);
  const row = (results[1] as QrSigninSessionRow[])[0];
  if (!row) throw new Error("qr signin session creation did not return a row");
  return row;
}

export async function getQrSigninByTokenHash(
  db: Database,
  qrTokenHash: string,
): Promise<QrSigninSessionRow | null> {
  const rows = await db
    .select()
    .from(qrSigninSession)
    .where(eq(qrSigninSession.qrTokenHash, qrTokenHash))
    .limit(1);
  return rows[0] ?? null;
}

export async function scanPendingQrSignin(
  db: Database,
  data: {
    qrTokenHash: string;
    userId: string;
    scannerClientType: QrSigninScannerClientType;
    requireNumberMatch: boolean;
  },
  now = Date.now(),
): Promise<QrSigninSessionRow | null> {
  const rows = await db
    .update(qrSigninSession)
    .set({
      status: "scanned",
      userId: data.userId,
      scannerClientType: data.scannerClientType,
      requireNumberMatch: data.requireNumberMatch ? 1 : 0,
      scannedAt: now,
      confirmExpiresAt: sql<number>`max(${qrSigninSession.expiresAt}, ${now + QR_SIGNIN_CONFIRM_GRACE_MS})`,
      updatedAt: now,
    })
    .where(and(
      eq(qrSigninSession.qrTokenHash, data.qrTokenHash),
      sql`${qrSigninSession.status} = 'pending'`,
      gt(qrSigninSession.expiresAt, now),
    ))
    .returning();
  return rows[0] ?? null;
}

export async function getQrSigninForRequester(
  db: Database,
  sessionId: string,
): Promise<QrSigninSessionRow | null> {
  const rows = await db
    .select()
    .from(qrSigninSession)
    .where(eq(qrSigninSession.id, sessionId))
    .limit(1);
  return rows[0] ?? null;
}

export async function getQrSigninForScanner(
  db: Database,
  data: { sessionId: string; userId: string },
): Promise<QrSigninSessionRow | null> {
  const rows = await db
    .select()
    .from(qrSigninSession)
    .where(and(eq(qrSigninSession.id, data.sessionId), eq(qrSigninSession.userId, data.userId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function approveQrSignin(
  db: Database,
  data: {
    sessionId: string;
    userId: string;
    pkceChallenge: string;
    ottCiphertext: string;
    ottHash: string;
  },
  now = Date.now(),
): Promise<QrSigninSessionRow | null> {
  const rows = await db
    .update(qrSigninSession)
    .set({
      status: "approved",
      ottCiphertext: data.ottCiphertext,
      ottHash: data.ottHash,
      approvedAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(qrSigninSession.id, data.sessionId),
      eq(qrSigninSession.userId, data.userId),
      eq(qrSigninSession.status, "scanned"),
      eq(qrSigninSession.pkceChallenge, data.pkceChallenge),
      gt(qrSigninSession.confirmExpiresAt, now),
    ))
    .returning();
  return rows[0] ?? null;
}

export async function rejectQrSignin(
  db: Database,
  data: { sessionId: string; userId: string },
  now = Date.now(),
): Promise<QrSigninSessionRow | null> {
  const rows = await db
    .update(qrSigninSession)
    .set({ status: "rejected", ottCiphertext: null, rejectedAt: now, updatedAt: now })
    .where(and(
      eq(qrSigninSession.id, data.sessionId),
      eq(qrSigninSession.userId, data.userId),
      eq(qrSigninSession.status, "scanned"),
    ))
    .returning();
  return rows[0] ?? null;
}

// Single wrong 2-digit number tap kills the scanned session immediately.
export async function failQrSigninNumberMatch(
  db: Database,
  data: { sessionId: string; userId: string },
  now = Date.now(),
): Promise<QrSigninSessionRow | null> {
  const cap = QR_SIGNIN_MAX_FAILED_ATTEMPTS;
  const rows = await db
    .update(qrSigninSession)
    .set({
      status: "failed",
      failedAttempts: sql<number>`${qrSigninSession.failedAttempts} + 1`,
      ottCiphertext: null,
      failedAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(qrSigninSession.id, data.sessionId),
      eq(qrSigninSession.userId, data.userId),
      eq(qrSigninSession.status, "scanned"),
      eq(qrSigninSession.requireNumberMatch, 1),
      lt(qrSigninSession.failedAttempts, cap),
    ))
    .returning();
  return rows[0] ?? null;
}

export async function cancelQrSignin(
  db: Database,
  data: { sessionId: string; pkceChallenge: string },
  now = Date.now(),
): Promise<QrSigninSessionRow | null> {
  const rows = await db
    .update(qrSigninSession)
    .set({ status: "cancelled", ottCiphertext: null, cancelledAt: now, updatedAt: now })
    .where(and(
      eq(qrSigninSession.id, data.sessionId),
      eq(qrSigninSession.pkceChallenge, data.pkceChallenge),
      sql`${qrSigninSession.status} IN ('pending', 'scanned')`,
    ))
    .returning();
  return rows[0] ?? null;
}

export async function claimQrSigninExchange(
  db: Database,
  data: { sessionId: string; pkceChallenge: string },
  now = Date.now(),
): Promise<QrSigninSessionRow | null> {
  const rows = await db
    .update(qrSigninSession)
    .set({ status: "exchanging", updatedAt: now })
    .where(and(
      eq(qrSigninSession.id, data.sessionId),
      eq(qrSigninSession.status, "approved"),
      eq(qrSigninSession.pkceChallenge, data.pkceChallenge),
      gt(qrSigninSession.confirmExpiresAt, now),
    ))
    .returning();
  return rows[0] ?? null;
}

export async function finalizeQrSigninExchange(
  db: Database,
  sessionId: string,
  outcome: "consumed" | "failed",
  now = Date.now(),
): Promise<QrSigninSessionRow | null> {
  const patch = outcome === "consumed"
    ? { status: "consumed" as const, ottCiphertext: null, consumedAt: now, updatedAt: now }
    : { status: "failed" as const, ottCiphertext: null, failedAt: now, updatedAt: now };
  const rows = await db
    .update(qrSigninSession)
    .set(patch)
    .where(and(eq(qrSigninSession.id, sessionId), eq(qrSigninSession.status, "exchanging")))
    .returning();
  return rows[0] ?? null;
}

export async function failQrSigninExchange(
  db: Database,
  sessionId: string,
  now = Date.now(),
): Promise<QrSigninSessionRow | null> {
  return finalizeQrSigninExchange(db, sessionId, "failed", now);
}

// Atomically latches timeout_reported_at once so repeated or concurrent expired /poll calls emit <= 1 timeout metric.
export async function claimQrSigninExpiredTimeout(
  db: Database,
  data: { sessionId: string; pkceChallenge: string },
  now = Date.now(),
): Promise<boolean> {
  const rows = await db
    .update(qrSigninSession)
    .set({ timeoutReportedAt: now, updatedAt: now })
    .where(and(
      eq(qrSigninSession.id, data.sessionId),
      eq(qrSigninSession.pkceChallenge, data.pkceChallenge),
      isNull(qrSigninSession.timeoutReportedAt),
      sql`(
        (${qrSigninSession.status} = 'pending' AND ${qrSigninSession.expiresAt} <= ${now})
        OR (
          ${qrSigninSession.status} IN ('scanned', 'approved', 'exchanging')
          AND coalesce(${qrSigninSession.confirmExpiresAt}, ${qrSigninSession.expiresAt}) <= ${now}
        )
      )`,
    ))
    .returning({ id: qrSigninSession.id });
  return rows.length === 1;
}

// Guards failed_attempts < 5 in WHERE so rapid retries never violate the SQLite CHECK constraint.
export async function recordQrSigninFailedAttempt(
  db: Database,
  sessionId: string,
  now = Date.now(),
): Promise<QrSigninSessionRow | null> {
  const cap = QR_SIGNIN_MAX_FAILED_ATTEMPTS;
  const rows = await db
    .update(qrSigninSession)
    .set({
      failedAttempts: sql<number>`${qrSigninSession.failedAttempts} + 1`,
      status: sql<QrSigninSessionRow["status"]>`case
        when ${qrSigninSession.failedAttempts} + 1 >= ${cap} then 'failed'
        else ${qrSigninSession.status} end`,
      ottCiphertext: sql<string | null>`case
        when ${qrSigninSession.failedAttempts} + 1 >= ${cap} then NULL
        else ${qrSigninSession.ottCiphertext} end`,
      failedAt: sql<number | null>`case
        when ${qrSigninSession.failedAttempts} + 1 >= ${cap} then ${now}
        else ${qrSigninSession.failedAt} end`,
      updatedAt: now,
    })
    .where(and(
      eq(qrSigninSession.id, sessionId),
      sql`${qrSigninSession.status} IN ('pending', 'scanned', 'approved')`,
      lt(qrSigninSession.failedAttempts, cap),
    ))
    .returning();
  return rows[0] ?? null;
}
