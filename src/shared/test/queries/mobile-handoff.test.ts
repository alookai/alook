import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import {
  MOBILE_HANDOFF_CONFIRM_GRACE_MS,
  MOBILE_HANDOFF_SCAN_TTL_MS,
} from "../../src/lib/mobile-handoff-contract";
import * as handoffQueries from "../../src/db/queries/mobile-handoff";
import { mobileSigninHandoff } from "../../src/db/schema";
import { createMigratedDb } from "../helpers/migrated-db";

const NOW = 1_790_000_000_000;
const SESSION_A = "handoff_session_aaaa11112222";
const SESSION_B = "handoff_session_bbbb11112222";
const QR_HASH_A = "a".repeat(64);
const QR_HASH_B = "b".repeat(64);
const CODE_HASH_A = "1".repeat(64);
const CODE_HASH_B = "2".repeat(64);
const CHALLENGE = "c".repeat(43);
const OTT_HASH = "e".repeat(64);
const OTT_CIPHER = `v1.${"x".repeat(16)}.${"y".repeat(32)}`;

describe("mobile_signin_handoff migration and queries", () => {
  it("enforces migration 0182 indexes, single live session per user, and bounded cleanup", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const indexes = (
        sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'mobile_signin_handoff' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(indexes).toEqual([
        "idx_mobile_signin_handoff_expires_at",
        "idx_mobile_signin_handoff_terminal_cleanup",
        "idx_mobile_signin_handoff_user_status",
        "uq_mobile_signin_handoff_active_code",
        "uq_mobile_signin_handoff_qr_hash",
        "uq_mobile_signin_handoff_user_live",
      ]);
      const drizzleConfig = getTableConfig(mobileSigninHandoff);
      expect(drizzleConfig.indexes.map((idx) => idx.config.name).sort()).toEqual(indexes);
      expect(drizzleConfig.checks.length).toBe(5);

      const oldTime = NOW - 25 * 60 * 60 * 1000;
      await handoffQueries.createHandoff(
        db,
        { id: "old_expired_session_12345678", userId: "u_old", qrTokenHash: "9".repeat(64), codeHash: "8".repeat(64) },
        oldTime,
      );

      const first = await handoffQueries.createHandoff(
        db,
        { id: SESSION_A, userId: "user_1", qrTokenHash: QR_HASH_A, codeHash: CODE_HASH_A },
        NOW,
      );
      expect(first.status).toBe("pending");
      expect(first.expiresAt).toBe(NOW + MOBILE_HANDOFF_SCAN_TTL_MS);

      const second = await handoffQueries.createHandoff(
        db,
        { id: SESSION_B, userId: "user_1", qrTokenHash: QR_HASH_B, codeHash: CODE_HASH_B },
        NOW + 1_000,
      );
      expect(second.status).toBe("pending");

      const replaced = await handoffQueries.getDesktopHandoff(db, {
        sessionId: SESSION_A,
        userId: "user_1",
      });
      expect(replaced?.status).toBe("replaced");
      expect(replaced?.ottCiphertext).toBeNull();

      const oldStillThere = await handoffQueries.getExchangeCandidate(db, "old_expired_session_12345678");
      expect(oldStillThere).toBeNull();

      const wrongOwner = await handoffQueries.getDesktopHandoff(db, {
        sessionId: SESSION_B,
        userId: "user_other",
      });
      expect(wrongOwner).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("claims by QR or 6-digit code (with and without sessionId) and grants +30s confirm grace", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await handoffQueries.createHandoff(
        db,
        { id: SESSION_A, userId: "user_1", qrTokenHash: QR_HASH_A, codeHash: CODE_HASH_A },
        NOW,
      );
      // Scan late at +55s: confirm grace extends deadline to +85s (min +30s from scan).
      const lateScan = NOW + 55_000;
      const scanned = await handoffQueries.claimPendingHandoff(
        db,
        { qrTokenHash: QR_HASH_A, claimChallenge: CHALLENGE, deviceHint: "iPhone" },
        lateScan,
      );
      expect(scanned?.status).toBe("scanned");
      expect(scanned?.confirmExpiresAt).toBe(lateScan + MOBILE_HANDOFF_CONFIRM_GRACE_MS);

      // Replaying same QR or code fails atomically.
      await expect(
        handoffQueries.claimPendingHandoff(
          db,
          { qrTokenHash: QR_HASH_A, claimChallenge: CHALLENGE, deviceHint: "iPhone", sessionId: SESSION_A },
          lateScan + 1_000,
        ),
      ).resolves.toBeNull();

      // Early scan via 6-digit code preserves full 60s window.
      await handoffQueries.createHandoff(
        db,
        { id: SESSION_B, userId: "user_2", qrTokenHash: QR_HASH_B, codeHash: CODE_HASH_B },
        NOW,
      );
      const earlyScan = NOW + 10_000;
      const byCode = await handoffQueries.claimPendingHandoff(
        db,
        { codeHash: CODE_HASH_B, claimChallenge: CHALLENGE, deviceHint: "Android phone", sessionId: SESSION_B },
        earlyScan,
      );
      expect(byCode?.status).toBe("scanned");
      expect(byCode?.confirmExpiresAt).toBe(NOW + MOBILE_HANDOFF_SCAN_TTL_MS);

      // Cover sessionId-free code claim and sessionId-pinned QR claim branches.
      const s3 = "handoff_session_cccc11112222";
      await handoffQueries.createHandoff(
        db,
        { id: s3, userId: "user_3", qrTokenHash: "3".repeat(64), codeHash: "4".repeat(64) },
        NOW,
      );
      const byCodeNoId = await handoffQueries.claimPendingHandoff(
        db,
        { codeHash: "4".repeat(64), claimChallenge: CHALLENGE, deviceHint: "iPad" },
        NOW + 5_000,
      );
      expect(byCodeNoId?.id).toBe(s3);

      const s4 = "handoff_session_dddd11112222";
      await handoffQueries.createHandoff(
        db,
        { id: s4, userId: "user_4", qrTokenHash: "5".repeat(64), codeHash: "6".repeat(64) },
        NOW,
      );
      const byQrWithId = await handoffQueries.claimPendingHandoff(
        db,
        { qrTokenHash: "5".repeat(64), claimChallenge: CHALLENGE, deviceHint: "Mobile browser", sessionId: s4 },
        NOW + 5_000,
      );
      expect(byQrWithId?.id).toBe(s4);
    } finally {
      sqlite.close();
    }
  });

  it("handles approve, single-use exchange, secret wipe on consume/fail, reject, and >=5 auto-revoke", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await handoffQueries.createHandoff(
        db,
        { id: SESSION_A, userId: "user_1", qrTokenHash: QR_HASH_A, codeHash: CODE_HASH_A },
        NOW,
      );
      await handoffQueries.claimPendingHandoff(
        db,
        { qrTokenHash: QR_HASH_A, claimChallenge: CHALLENGE, deviceHint: "iPhone" },
        NOW + 50_000,
      );
      const approved = await handoffQueries.approveHandoff(
        db,
        {
          sessionId: SESSION_A,
          userId: "user_1",
          claimChallenge: CHALLENGE,
          ottCiphertext: OTT_CIPHER,
          ottHash: OTT_HASH,
        },
        NOW + 65_000,
      );
      expect(approved?.status).toBe("approved");
      expect(approved?.ottCiphertext).toBe(OTT_CIPHER);

      const locked = await handoffQueries.claimExchange(
        db,
        { claimId: SESSION_A, claimChallenge: CHALLENGE },
        NOW + 70_000,
      );
      expect(locked?.status).toBe("exchanging");
      // Concurrent replay returns null.
      await expect(
        handoffQueries.claimExchange(
          db,
          { claimId: SESSION_A, claimChallenge: CHALLENGE },
          NOW + 70_001,
        ),
      ).resolves.toBeNull();

      const consumed = await handoffQueries.finalizeExchange(db, SESSION_A, "consumed", NOW + 71_000);
      expect(consumed?.status).toBe("consumed");
      expect(consumed?.ottCiphertext).toBeNull();

      // finalizeExchange("failed") wipes ottCiphertext.
      await handoffQueries.createHandoff(
        db,
        { id: SESSION_B, userId: "user_2", qrTokenHash: QR_HASH_B, codeHash: CODE_HASH_B },
        NOW,
      );
      await handoffQueries.claimPendingHandoff(
        db,
        { qrTokenHash: QR_HASH_B, claimChallenge: CHALLENGE, deviceHint: "iPhone" },
        NOW + 10_000,
      );
      await handoffQueries.approveHandoff(
        db,
        {
          sessionId: SESSION_B,
          userId: "user_2",
          claimChallenge: CHALLENGE,
          ottCiphertext: OTT_CIPHER,
          ottHash: OTT_HASH,
        },
        NOW + 11_000,
      );
      await handoffQueries.claimExchange(db, { claimId: SESSION_B, claimChallenge: CHALLENGE }, NOW + 12_000);
      const failed = await handoffQueries.finalizeExchange(db, SESSION_B, "failed", NOW + 13_000);
      expect(failed?.status).toBe("failed");
      expect(failed?.ottCiphertext).toBeNull();

      // rejectHandoff transitions scanned -> rejected.
      const sReject = "handoff_session_rej111112222";
      await handoffQueries.createHandoff(
        db,
        { id: sReject, userId: "user_3", qrTokenHash: "7".repeat(64), codeHash: "f".repeat(64) },
        NOW,
      );
      const rejected = await handoffQueries.rejectHandoff(db, { sessionId: sReject, userId: "user_3" }, NOW + 5_000);
      expect(rejected?.status).toBe("rejected");

      // 5 failed attempts auto-revokes approved session and wipes ottCiphertext.
      const sRevoke = "handoff_session_rev111112222";
      await handoffQueries.createHandoff(
        db,
        { id: sRevoke, userId: "user_4", qrTokenHash: "e".repeat(64), codeHash: "d".repeat(64) },
        NOW,
      );
      await handoffQueries.claimPendingHandoff(
        db,
        { qrTokenHash: "e".repeat(64), claimChallenge: CHALLENGE, deviceHint: "iPhone" },
        NOW + 5_000,
      );
      await handoffQueries.approveHandoff(
        db,
        {
          sessionId: sRevoke,
          userId: "user_4",
          claimChallenge: CHALLENGE,
          ottCiphertext: OTT_CIPHER,
          ottHash: OTT_HASH,
        },
        NOW + 6_000,
      );
      for (let i = 1; i <= 4; i += 1) {
        const res = await handoffQueries.recordFailedAttempt(db, sRevoke, NOW + 6_000 + i);
        expect(res?.failedAttempts).toBe(i);
        expect(res?.status).toBe("approved");
      }
      const fifth = await handoffQueries.recordFailedAttempt(db, sRevoke, NOW + 7_000);
      expect(fifth?.failedAttempts).toBe(5);
      expect(fifth?.status).toBe("failed");
      expect(fifth?.ottCiphertext).toBeNull();
      await expect(handoffQueries.recordFailedAttempt(db, sRevoke, NOW + 7_001)).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });
});
