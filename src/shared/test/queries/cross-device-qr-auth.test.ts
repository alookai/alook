import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import {
  QR_SIGNIN_CONFIRM_GRACE_MS,
  QR_SIGNIN_MAX_LIFETIME_MS,
  QR_SIGNIN_SCAN_TTL_MS,
} from "../../src/lib/cross-device-qr-auth-values";
import * as qrAuthQueries from "../../src/db/queries/cross-device-qr-auth";
import * as handoffQueries from "../../src/db/queries/mobile-handoff";
import { qrSigninSession } from "../../src/db/schema";
import { createMigratedDb } from "../helpers/migrated-db";

const NOW = 1_790_000_000_000;
const SESSION_A = "qrsignin_session_aaa11112222";
const SESSION_B = "qrsignin_session_bbb11112222";
const SESSION_C = "qrsignin_session_ccc11112222";
const SESSION_D = "qrsignin_session_ddd11112222";
const SESSION_E = "qrsignin_session_eee11112222";
const QR_HASH_A = "a".repeat(64);
const QR_HASH_B = "b".repeat(64);
const QR_HASH_C = "c".repeat(64);
const QR_HASH_D = "d".repeat(64);
const QR_HASH_E = "e".repeat(64);
const CITY_HASH = "1".repeat(64);
const ASN_HASH = "2".repeat(64);
const PKCE = "p".repeat(43);
const OTT_HASH = "f".repeat(64);
const OTT_CIPHER = `v1.${"x".repeat(16)}.${"y".repeat(32)}`;

function makeCreateInput(overrides?: Partial<Parameters<typeof qrAuthQueries.createQrSigninSession>[1]>) {
  return {
    id: SESSION_A,
    qrTokenHash: QR_HASH_A,
    pkceChallenge: PKCE,
    clientType: "desktop" as const,
    deviceHint: "Alook Desktop (macOS)" as const,
    locationHint: "San Francisco, US",
    requesterCountry: "US",
    requesterCityHash: CITY_HASH,
    requesterAsnHash: ASN_HASH,
    challengeCode: "47",
    redirectPath: "/c/me",
    ...overrides,
  };
}

describe("qr_signin_session migration 0189 and unified queries", () => {
  it("matches migration 0189 indexes/checks, enforces SQL CHECK constraints, and runs 24h cleanup", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const indexes = (
        sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'qr_signin_session' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(indexes).toEqual([
        "idx_qr_signin_session_expires_at",
        "idx_qr_signin_session_terminal_cleanup",
        "idx_qr_signin_session_user_status",
        "uq_qr_signin_session_qr_hash",
      ]);

      const drizzleConfig = getTableConfig(qrSigninSession);
      expect(drizzleConfig.indexes.map((idx) => idx.config.name).sort()).toEqual(indexes);
      expect(drizzleConfig.checks.length).toBe(5);

      const oldTime = NOW - 25 * 60 * 60 * 1000;
      await qrAuthQueries.createQrSigninSession(
        db,
        makeCreateInput({ id: "qrsignin_expired_old_12345678", qrTokenHash: "9".repeat(64) }),
        oldTime,
      );
      const oldConsumed = await qrAuthQueries.createQrSigninSession(
        db,
        makeCreateInput({ id: "qrsignin_terminal_old_1234567", qrTokenHash: "8".repeat(64) }),
        oldTime,
      );
      await qrAuthQueries.cancelQrSignin(
        db,
        { sessionId: oldConsumed.id, pkceChallenge: PKCE },
        oldTime + 1_000,
      );

      const created = await qrAuthQueries.createQrSigninSession(db, makeCreateInput(), NOW);
      expect(created.status).toBe("pending");
      expect(created.userId).toBeNull();
      expect(created.requireNumberMatch).toBe(0);
      expect(created.expiresAt).toBe(NOW + QR_SIGNIN_SCAN_TTL_MS);

      expect(await qrAuthQueries.getQrSigninForRequester(db, "qrsignin_expired_old_12345678")).toBeNull();
      expect(await qrAuthQueries.getQrSigninForRequester(db, oldConsumed.id)).toBeNull();

      const byHash = await qrAuthQueries.getQrSigninByTokenHash(db, QR_HASH_A);
      expect(byHash?.id).toBe(SESSION_A);
      expect(await qrAuthQueries.getQrSigninByTokenHash(db, "0".repeat(64))).toBeNull();

      // Verify SQLite CHECK constraints reject invalid TTL, failed_attempts > 5, and invalid state.
      const insertRaw = sqlite.prepare(
        `INSERT INTO qr_signin_session (
          id, qr_token_hash, pkce_challenge, status, client_type, device_hint,
          challenge_code, require_number_match, redirect_path, failed_attempts,
          expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      expect(() =>
        insertRaw.run(
          "qrsignin_bad_ttl_1111222233", "7".repeat(64), PKCE, "pending", "web", "Chrome (macOS)",
          "12", 0, "/c/me", 0, NOW + 60_000, NOW, NOW,
        ),
      ).toThrow();
      expect(() =>
        insertRaw.run(
          "qrsignin_bad_att_1111222233", "6".repeat(64), PKCE, "pending", "web", "Chrome (macOS)",
          "12", 0, "/c/me", 6, NOW + QR_SIGNIN_SCAN_TTL_MS, NOW, NOW,
        ),
      ).toThrow();
      expect(() =>
        insertRaw.run(
          "qrsignin_bad_match_11122233", "5".repeat(64), PKCE, "pending", "web", "Chrome (macOS)",
          "12", 1, "/c/me", 0, NOW + QR_SIGNIN_SCAN_TTL_MS, NOW, NOW,
        ),
      ).toThrow();
      expect(() =>
        insertRaw.run(
          "qrsignin_bad_redir_11122233", "4".repeat(64), PKCE, "pending", "web", "Chrome (macOS)",
          "12", 0, "https://evil.example", 0, NOW + QR_SIGNIN_SCAN_TTL_MS, NOW, NOW,
        ),
      ).toThrow();
    } finally {
      sqlite.close();
    }
  });

  it("scans pending sessions with 90s+30s<=120s grace, binds userId, and blocks replay/expired scans", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await qrAuthQueries.createQrSigninSession(db, makeCreateInput(), NOW);

      // Late scan at +80s grants +30s grace -> +110s (within 120s lifetime cap).
      const lateScan = NOW + 80_000;
      const scanned = await qrAuthQueries.scanPendingQrSignin(
        db,
        { qrTokenHash: QR_HASH_A, userId: "user_1", scannerClientType: "mobile_app", requireNumberMatch: true },
        lateScan,
      );
      expect(scanned?.status).toBe("scanned");
      expect(scanned?.userId).toBe("user_1");
      expect(scanned?.scannerClientType).toBe("mobile_app");
      expect(scanned?.requireNumberMatch).toBe(1);
      expect(scanned?.confirmExpiresAt).toBe(lateScan + QR_SIGNIN_CONFIRM_GRACE_MS);
      expect((scanned?.confirmExpiresAt ?? 0) - NOW).toBeLessThanOrEqual(QR_SIGNIN_MAX_LIFETIME_MS);

      // Second scanner cannot re-scan the locked QR.
      await expect(
        qrAuthQueries.scanPendingQrSignin(
          db,
          { qrTokenHash: QR_HASH_A, userId: "user_2", scannerClientType: "mobile_web", requireNumberMatch: false },
          lateScan + 500,
        ),
      ).resolves.toBeNull();

      // Early scan at +15s keeps the full 90s window.
      await qrAuthQueries.createQrSigninSession(
        db,
        makeCreateInput({ id: SESSION_B, qrTokenHash: QR_HASH_B, clientType: "web", deviceHint: "Chrome (macOS)" }),
        NOW,
      );
      const early = await qrAuthQueries.scanPendingQrSignin(
        db,
        { qrTokenHash: QR_HASH_B, userId: "user_2", scannerClientType: "mobile_web", requireNumberMatch: false },
        NOW + 15_000,
      );
      expect(early?.confirmExpiresAt).toBe(NOW + QR_SIGNIN_SCAN_TTL_MS);
      expect(early?.requireNumberMatch).toBe(0);

      // Scanner lookup enforces userId ownership.
      expect((await qrAuthQueries.getQrSigninForScanner(db, { sessionId: SESSION_B, userId: "user_2" }))?.id).toBe(
        SESSION_B,
      );
      expect(await qrAuthQueries.getQrSigninForScanner(db, { sessionId: SESSION_B, userId: "user_other" })).toBeNull();

      // Expired pending session rejects scan at exact 90s boundary.
      await qrAuthQueries.createQrSigninSession(
        db,
        makeCreateInput({ id: SESSION_C, qrTokenHash: QR_HASH_C }),
        NOW,
      );
      await expect(
        qrAuthQueries.scanPendingQrSignin(
          db,
          { qrTokenHash: QR_HASH_C, userId: "user_3", scannerClientType: "mobile_app", requireNumberMatch: false },
          NOW + QR_SIGNIN_SCAN_TTL_MS,
        ),
      ).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("handles approve, concurrent exchanging loser observation, consume/fail secret wipe, reject, cancel", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await qrAuthQueries.createQrSigninSession(db, makeCreateInput(), NOW);
      await qrAuthQueries.scanPendingQrSignin(
        db,
        { qrTokenHash: QR_HASH_A, userId: "user_1", scannerClientType: "mobile_app", requireNumberMatch: false },
        NOW + 70_000,
      );

      // Wrong user cannot approve.
      await expect(
        qrAuthQueries.approveQrSignin(
          db,
          {
            sessionId: SESSION_A,
            userId: "user_other",
            pkceChallenge: PKCE,
            ottCiphertext: OTT_CIPHER,
            ottHash: OTT_HASH,
          },
          NOW + 75_000,
        ),
      ).resolves.toBeNull();

      const approved = await qrAuthQueries.approveQrSignin(
        db,
        { sessionId: SESSION_A, userId: "user_1", pkceChallenge: PKCE, ottCiphertext: OTT_CIPHER, ottHash: OTT_HASH },
        NOW + 75_000,
      );
      expect(approved?.status).toBe("approved");
      expect(approved?.ottCiphertext).toBe(OTT_CIPHER);

      // Atomic approved -> exchanging lock; concurrent /poll loser receives null and observes 'exchanging'.
      const winner = await qrAuthQueries.claimQrSigninExchange(
        db,
        { sessionId: SESSION_A, pkceChallenge: PKCE },
        NOW + 76_000,
      );
      expect(winner?.status).toBe("exchanging");
      await expect(
        qrAuthQueries.claimQrSigninExchange(
          db,
          { sessionId: SESSION_A, pkceChallenge: PKCE },
          NOW + 76_001,
        ),
      ).resolves.toBeNull();
      const loserView = await qrAuthQueries.getQrSigninForRequester(db, SESSION_A);
      expect(loserView?.status).toBe("exchanging");

      const consumed = await qrAuthQueries.finalizeQrSigninExchange(db, SESSION_A, "consumed", NOW + 76_500);
      expect(consumed?.status).toBe("consumed");
      expect(consumed?.ottCiphertext).toBeNull();
      expect(consumed?.consumedAt).toBe(NOW + 76_500);

      // failQrSigninExchange wipes ottCiphertext cleanly.
      await qrAuthQueries.createQrSigninSession(db, makeCreateInput({ id: SESSION_B, qrTokenHash: QR_HASH_B }), NOW);
      await qrAuthQueries.scanPendingQrSignin(
        db,
        { qrTokenHash: QR_HASH_B, userId: "user_2", scannerClientType: "mobile_web", requireNumberMatch: false },
        NOW + 10_000,
      );
      await qrAuthQueries.approveQrSignin(
        db,
        { sessionId: SESSION_B, userId: "user_2", pkceChallenge: PKCE, ottCiphertext: OTT_CIPHER, ottHash: OTT_HASH },
        NOW + 11_000,
      );
      await qrAuthQueries.claimQrSigninExchange(db, { sessionId: SESSION_B, pkceChallenge: PKCE }, NOW + 12_000);
      const exchangeFailed = await qrAuthQueries.failQrSigninExchange(db, SESSION_B, NOW + 12_500);
      expect(exchangeFailed?.status).toBe("failed");
      expect(exchangeFailed?.ottCiphertext).toBeNull();
      expect(exchangeFailed?.failedAt).toBe(NOW + 12_500);

      // Reject from scanned state.
      await qrAuthQueries.createQrSigninSession(db, makeCreateInput({ id: SESSION_C, qrTokenHash: QR_HASH_C }), NOW);
      await qrAuthQueries.scanPendingQrSignin(
        db,
        { qrTokenHash: QR_HASH_C, userId: "user_3", scannerClientType: "mobile_app", requireNumberMatch: false },
        NOW + 5_000,
      );
      const rejected = await qrAuthQueries.rejectQrSignin(
        db,
        { sessionId: SESSION_C, userId: "user_3" },
        NOW + 6_000,
      );
      expect(rejected?.status).toBe("rejected");
      expect(rejected?.rejectedAt).toBe(NOW + 6_000);

      // Cancel by requester with PKCE proof (and rejects wrong PKCE).
      await qrAuthQueries.createQrSigninSession(db, makeCreateInput({ id: SESSION_D, qrTokenHash: QR_HASH_D }), NOW);
      await expect(
        qrAuthQueries.cancelQrSignin(
          db,
          { sessionId: SESSION_D, pkceChallenge: "z".repeat(43) },
          NOW + 2_000,
        ),
      ).resolves.toBeNull();
      const cancelled = await qrAuthQueries.cancelQrSignin(
        db,
        { sessionId: SESSION_D, pkceChallenge: PKCE },
        NOW + 2_500,
      );
      expect(cancelled?.status).toBe("cancelled");
      expect(cancelled?.cancelledAt).toBe(NOW + 2_500);
    } finally {
      sqlite.close();
    }
  });

  it("kills session on 1 wrong 2-digit tap and safely caps failed_attempts at 5 without CHECK throw", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      // 1-strike wrong number tap kills scanned session immediately.
      await qrAuthQueries.createQrSigninSession(db, makeCreateInput({ id: SESSION_A, qrTokenHash: QR_HASH_A }), NOW);
      await qrAuthQueries.scanPendingQrSignin(
        db,
        { qrTokenHash: QR_HASH_A, userId: "user_1", scannerClientType: "mobile_app", requireNumberMatch: true },
        NOW + 5_000,
      );
      const killed = await qrAuthQueries.failQrSigninNumberMatch(
        db,
        { sessionId: SESSION_A, userId: "user_1" },
        NOW + 6_000,
      );
      expect(killed?.status).toBe("failed");
      expect(killed?.failedAttempts).toBe(1);
      expect(killed?.failedAt).toBe(NOW + 6_000);
      // Killed session cannot be approved or killed again.
      await expect(
        qrAuthQueries.approveQrSignin(
          db,
          { sessionId: SESSION_A, userId: "user_1", pkceChallenge: PKCE, ottCiphertext: OTT_CIPHER, ottHash: OTT_HASH },
          NOW + 6_500,
        ),
      ).resolves.toBeNull();
      await expect(
        qrAuthQueries.failQrSigninNumberMatch(db, { sessionId: SESSION_A, userId: "user_1" }, NOW + 6_600),
      ).resolves.toBeNull();

      // 5 failed /poll verifier attempts auto-fail an approved session and wipe ottCiphertext;
      // 6th+ attempt safely returns null without throwing SQLite CHECK violation.
      await qrAuthQueries.createQrSigninSession(db, makeCreateInput({ id: SESSION_E, qrTokenHash: QR_HASH_E }), NOW);
      await qrAuthQueries.scanPendingQrSignin(
        db,
        { qrTokenHash: QR_HASH_E, userId: "user_5", scannerClientType: "mobile_web", requireNumberMatch: false },
        NOW + 5_000,
      );
      await qrAuthQueries.approveQrSignin(
        db,
        { sessionId: SESSION_E, userId: "user_5", pkceChallenge: PKCE, ottCiphertext: OTT_CIPHER, ottHash: OTT_HASH },
        NOW + 6_000,
      );
      for (let i = 1; i <= 4; i += 1) {
        const step = await qrAuthQueries.recordQrSigninFailedAttempt(db, SESSION_E, NOW + 6_000 + i);
        expect(step?.failedAttempts).toBe(i);
        expect(step?.status).toBe("approved");
        expect(step?.ottCiphertext).toBe(OTT_CIPHER);
      }
      const fifth = await qrAuthQueries.recordQrSigninFailedAttempt(db, SESSION_E, NOW + 7_000);
      expect(fifth?.failedAttempts).toBe(5);
      expect(fifth?.status).toBe("failed");
      expect(fifth?.ottCiphertext).toBeNull();
      expect(fifth?.failedAt).toBe(NOW + 7_000);

      // 6th attempt returns null cleanly (WHERE failed_attempts < 5).
      await expect(
        qrAuthQueries.recordQrSigninFailedAttempt(db, SESSION_E, NOW + 7_001),
      ).resolves.toBeNull();

      // N-1 mobile-handoff shim parity check.
      const fwd = await handoffQueries.createHandoff(
        db,
        {
          id: "handoff_n1_shim_aaaa111122",
          userId: "user_n1",
          qrTokenHash: "a".repeat(64),
          codeHash: "b".repeat(64),
        },
        NOW,
      );
      expect(fwd.status).toBe("pending");
    } finally {
      sqlite.close();
    }
  });

  it("latches timeout_reported_at atomically once per expired session across all non-terminal statuses", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      // 1. Live pending session cannot be latched before expires_at; expired pending latches once.
      await qrAuthQueries.createQrSigninSession(db, makeCreateInput({ id: SESSION_A, qrTokenHash: QR_HASH_A }), NOW);
      await expect(
        qrAuthQueries.claimQrSigninExpiredTimeout(
          db,
          { sessionId: SESSION_A, pkceChallenge: PKCE },
          NOW + QR_SIGNIN_SCAN_TTL_MS - 1,
        ),
      ).resolves.toBe(false);
      await expect(
        qrAuthQueries.claimQrSigninExpiredTimeout(
          db,
          { sessionId: SESSION_A, pkceChallenge: "z".repeat(43) },
          NOW + QR_SIGNIN_SCAN_TTL_MS,
        ),
      ).resolves.toBe(false);
      await expect(
        qrAuthQueries.claimQrSigninExpiredTimeout(
          db,
          { sessionId: SESSION_A, pkceChallenge: PKCE },
          NOW + QR_SIGNIN_SCAN_TTL_MS,
        ),
      ).resolves.toBe(true);
      await expect(
        qrAuthQueries.claimQrSigninExpiredTimeout(
          db,
          { sessionId: SESSION_A, pkceChallenge: PKCE },
          NOW + QR_SIGNIN_SCAN_TTL_MS + 5_000,
        ),
      ).resolves.toBe(false);
      const latchedA = await qrAuthQueries.getQrSigninForRequester(db, SESSION_A);
      expect(latchedA?.status).toBe("pending");
      expect(latchedA?.timeoutReportedAt).toBe(NOW + QR_SIGNIN_SCAN_TTL_MS);

      // 2. Expired scanned session latches once after confirm_expires_at.
      await qrAuthQueries.createQrSigninSession(db, makeCreateInput({ id: SESSION_B, qrTokenHash: QR_HASH_B }), NOW);
      const scannedB = await qrAuthQueries.scanPendingQrSignin(
        db,
        { qrTokenHash: QR_HASH_B, userId: "user_2", scannerClientType: "mobile_app", requireNumberMatch: false },
        NOW + 80_000,
      );
      const confirmDeadline = scannedB!.confirmExpiresAt!;
      await expect(
        qrAuthQueries.claimQrSigninExpiredTimeout(
          db,
          { sessionId: SESSION_B, pkceChallenge: PKCE },
          confirmDeadline - 1,
        ),
      ).resolves.toBe(false);
      await expect(
        qrAuthQueries.claimQrSigninExpiredTimeout(
          db,
          { sessionId: SESSION_B, pkceChallenge: PKCE },
          confirmDeadline,
        ),
      ).resolves.toBe(true);
      await expect(
        qrAuthQueries.claimQrSigninExpiredTimeout(
          db,
          { sessionId: SESSION_B, pkceChallenge: PKCE },
          confirmDeadline + 1_000,
        ),
      ).resolves.toBe(false);

      // 3. Expired approved and exchanging sessions latch once.
      await qrAuthQueries.createQrSigninSession(db, makeCreateInput({ id: SESSION_C, qrTokenHash: QR_HASH_C }), NOW);
      await qrAuthQueries.scanPendingQrSignin(
        db,
        { qrTokenHash: QR_HASH_C, userId: "user_3", scannerClientType: "mobile_web", requireNumberMatch: false },
        NOW + 10_000,
      );
      await qrAuthQueries.approveQrSignin(
        db,
        { sessionId: SESSION_C, userId: "user_3", pkceChallenge: PKCE, ottCiphertext: OTT_CIPHER, ottHash: OTT_HASH },
        NOW + 12_000,
      );
      await expect(
        qrAuthQueries.claimQrSigninExpiredTimeout(
          db,
          { sessionId: SESSION_C, pkceChallenge: PKCE },
          NOW + QR_SIGNIN_SCAN_TTL_MS,
        ),
      ).resolves.toBe(true);
      await expect(
        qrAuthQueries.claimQrSigninExpiredTimeout(
          db,
          { sessionId: SESSION_C, pkceChallenge: PKCE },
          NOW + QR_SIGNIN_SCAN_TTL_MS + 500,
        ),
      ).resolves.toBe(false);

      await qrAuthQueries.createQrSigninSession(db, makeCreateInput({ id: SESSION_D, qrTokenHash: QR_HASH_D }), NOW);
      await qrAuthQueries.scanPendingQrSignin(
        db,
        { qrTokenHash: QR_HASH_D, userId: "user_4", scannerClientType: "mobile_app", requireNumberMatch: false },
        NOW + 10_000,
      );
      await qrAuthQueries.approveQrSignin(
        db,
        { sessionId: SESSION_D, userId: "user_4", pkceChallenge: PKCE, ottCiphertext: OTT_CIPHER, ottHash: OTT_HASH },
        NOW + 12_000,
      );
      await qrAuthQueries.claimQrSigninExchange(
        db,
        { sessionId: SESSION_D, pkceChallenge: PKCE },
        NOW + 13_000,
      );
      await expect(
        qrAuthQueries.claimQrSigninExpiredTimeout(
          db,
          { sessionId: SESSION_D, pkceChallenge: PKCE },
          NOW + QR_SIGNIN_SCAN_TTL_MS,
        ),
      ).resolves.toBe(true);
      await expect(
        qrAuthQueries.claimQrSigninExpiredTimeout(
          db,
          { sessionId: SESSION_D, pkceChallenge: PKCE },
          NOW + QR_SIGNIN_SCAN_TTL_MS + 500,
        ),
      ).resolves.toBe(false);

      // 4. Migration 0190 CHECK constraint rejects invalid timeout_reported_at values.
      expect(() =>
        sqlite.prepare("UPDATE qr_signin_session SET timeout_reported_at = -1 WHERE id = ?").run(SESSION_A),
      ).toThrow();
      expect(() =>
        sqlite.prepare("UPDATE qr_signin_session SET timeout_reported_at = 'bad' WHERE id = ?").run(SESSION_A),
      ).toThrow();
    } finally {
      sqlite.close();
    }
  });
});
