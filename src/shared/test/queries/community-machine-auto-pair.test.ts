import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import Sqlite from "better-sqlite3";
import { getTableName } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import { communityMachineDeviceClaim } from "../../src/db/community-machine-schema";
import {
  AUTO_PAIR_BOOTSTRAP_TTL_MS,
  AUTO_PAIR_RECOVERY_TTL_MS,
  createOrRecoverAutoPairClaim,
  exchangeAutoPairBootstrapToken,
} from "../../src/db/queries/community/machine-auto-pair";
import { createPairingToken, findActiveCredentialByBearer } from "../../src/db/queries/community/machine";
import { transitionMachineSessionEpoch } from "../../src/db/queries/community/machine-session-epoch";
import { MachineLimitReachedError } from "../../src/db/queries/product-plan";

const MIGRATION_DIR = resolve(import.meta.dirname, "../../../web/migrations");
const ALL_MIGRATIONS = readdirSync(MIGRATION_DIR)
  .filter((file) => file.endsWith(".sql"))
  .sort();
const BEFORE_0168 = ALL_MIGRATIONS.filter((file) => file < "0168_");
const MIGRATION_0168 = readFileSync(
  resolve(MIGRATION_DIR, "0168_community_machine_auto_pair.sql"),
  "utf8",
);

const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);
const FP_C = "c".repeat(64);
const PROOF_SECRET = "proof_secret_0123456789abcdef0123456789";
const WRONG_PROOF = "wrong_secret_0123456789abcdef0123456789";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function attachBatch(sqlite: Sqlite.Database, orm: ReturnType<typeof drizzle>): Database {
  const db = orm as unknown as Database;
  (db as unknown as { batch: (statements: unknown[]) => Promise<unknown[]> }).batch = async (
    statements: unknown[],
  ) =>
    sqlite.transaction(() =>
      statements.map((stmt) => {
        const s = stmt as {
          toSQL: () => { sql: string; params: unknown[] };
          all: () => unknown;
          run: () => unknown;
        };
        return sqlite.prepare(s.toSQL().sql).reader ? s.all() : s.run();
      }),
    )();
  return db;
}

describe("migration 0168_community_machine_auto_pair", () => {
  let sqlite: Sqlite.Database;

  beforeEach(() => {
    sqlite = new Sqlite(":memory:");
    sqlite.pragma("foreign_keys = ON");
    for (const file of BEFORE_0168) {
      sqlite.transaction(() => sqlite.exec(readFileSync(resolve(MIGRATION_DIR, file), "utf8")))();
    }
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, ownerUserId, discriminator) VALUES (?, ?, ?, 1, ?, ?, 0, NULL, ?)",
      )
      .run("u1", "Alice", "alice@example.test", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z", "0001");
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, ownerUserId, discriminator) VALUES (?, ?, ?, 1, ?, ?, 0, NULL, ?)",
      )
      .run("u2", "Bob", "bob@example.test", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z", "0002");
    sqlite.exec("UPDATE product_plan_entitlement SET value_json='10' WHERE entitlement_key='machines.max'");
  });

  afterEach(() => sqlite.close());

  it("backfills historical duplicate (user_id, device_fingerprint) rows deterministically and cascades on machine delete", () => {
    const insertMachine = sqlite.prepare(
      "INSERT INTO community_machine (id, user_id, display_name, hostname, status, device_fingerprint, available_runtimes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)",
    );
    // Duplicate (u1, FP_A): one offline newer, one online older -> backfill picks online deterministically.
    insertMachine.run("cm_old_online", "u1", "Mac Online", "mac1", "online", FP_A, "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z");
    insertMachine.run("cm_new_offline", "u1", "Mac Offline", "mac2", "offline", FP_A, "2026-12-03T00:00:00Z", "2026-12-04T00:00:00Z");
    // Empty or null fingerprints are ignored by backfill.
    insertMachine.run("cm_null_fp", "u1", "No FP", "host", "offline", null, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z");
    insertMachine.run("cm_empty_fp", "u1", "Empty FP", "host", "offline", "", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z");
    // Same FP_A for another user u2 gets its own independent claim row.
    insertMachine.run("cm_u2", "u2", "Bob Mac", "bobmac", "offline", FP_A, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z");

    sqlite.transaction(() => sqlite.exec(MIGRATION_0168))();
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);

    const claims = sqlite
      .prepare(
        "SELECT user_id, device_fingerprint, machine_id, operation_id FROM community_machine_device_claim ORDER BY user_id, device_fingerprint",
      )
      .all();
    expect(claims).toEqual([
      { user_id: "u1", device_fingerprint: FP_A, machine_id: "cm_old_online", operation_id: null },
      { user_id: "u2", device_fingerprint: FP_A, machine_id: "cm_u2", operation_id: null },
    ]);

    // Deleting the machine cascades its device claim, allowing clean re-pair.
    sqlite.prepare("DELETE FROM community_machine WHERE id = ?").run("cm_old_online");
    const remaining = sqlite
      .prepare("SELECT user_id, machine_id FROM community_machine_device_claim ORDER BY user_id")
      .all();
    expect(remaining).toEqual([{ user_id: "u2", machine_id: "cm_u2" }]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);

    // Drizzle schema matches migrated FKs and indexes 1:1.
    const config = getTableConfig(communityMachineDeviceClaim);
    const declaredFks = config.foreignKeys
      .map((fk) => {
        const ref = fk.reference();
        return {
          from: ref.columns[0]!.name,
          table: getTableName(ref.foreignTable),
          to: ref.foreignColumns[0]!.name,
          on_delete: fk.onDelete!.toUpperCase(),
        };
      })
      .sort((a, b) => a.from.localeCompare(b.from));
    const migratedFks = (sqlite.pragma("foreign_key_list(community_machine_device_claim)") as typeof declaredFks)
      .map(({ from, table, to, on_delete }) => ({ from, table, to, on_delete }))
      .sort((a, b) => a.from.localeCompare(b.from));
    expect(migratedFks).toEqual(declaredFks);
    expect(config.indexes.map((i) => i.config.name).sort()).toEqual([
      "idx_community_machine_device_claim_machine_id",
      "uq_community_machine_device_claim_bootstrap_hash",
      "uq_community_machine_device_claim_user_op",
    ]);
  });
});

describe("communityMachineAutoPair D1 queries on real migrated SQLite", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    sqlite = new Sqlite(":memory:");
    sqlite.pragma("foreign_keys = ON");
    for (const file of ALL_MIGRATIONS) {
      sqlite.transaction(() => sqlite.exec(readFileSync(resolve(MIGRATION_DIR, file), "utf8")))();
    }
    const orm = drizzle(sqlite);
    db = attachBatch(sqlite, orm);
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, ownerUserId, discriminator) VALUES (?, ?, ?, 1, ?, ?, 0, NULL, ?)",
      )
      .run("u1", "Alice", "alice@example.test", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z", "0001");
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, ownerUserId, discriminator) VALUES (?, ?, ?, 1, ?, ?, 0, NULL, ?)",
      )
      .run("u2", "Bob", "bob@example.test", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z", "0002");
  });

  afterEach(() => sqlite.close());

  it("creates claim atomically, preserves manual pending pairing tokens, exchanges single-use bootstrap token, and blocks replay", async () => {
    const manual = await createPairingToken(db, "u1");
    const nowMs = 1_760_000_000_000;
    const created = await createOrRecoverAutoPairClaim(db, {
      userId: "u1",
      operationId: "op_fresh_create_000001",
      deviceFingerprint: FP_A,
      recoveryProofHash: sha256Hex(PROOF_SECRET),
      name: "Alice Mac",
      platform: "darwin",
      arch: "arm64",
      nowMs,
    });

    expect(created.status).toBe("created");
    if (created.status !== "created") return;
    expect(created.bootstrapToken.startsWith("cmbp_")).toBe(true);
    expect(created.bootstrapToken.startsWith("cmk_")).toBe(false);

    // Manual pending token must remain untouched.
    const manualRow = sqlite
      .prepare("SELECT status FROM community_machine_token WHERE id = ?")
      .get(manual.tokenId) as { status: string };
    expect(manualRow.status).toBe("pending");

    // Zero credentials minted before exchange.
    const credsBefore = sqlite
      .prepare("SELECT COUNT(*) AS n FROM community_machine_credential WHERE machine_id = ?")
      .get(created.machineId) as { n: number };
    expect(credsBefore.n).toBe(0);

    // Wrong machineId or fingerprint fails closed with 401.
    expect(
      await exchangeAutoPairBootstrapToken(db, {
        machineId: "cm_wrong",
        bootstrapToken: created.bootstrapToken,
        deviceFingerprint: FP_A,
        nowMs: nowMs + 1_000,
      }),
    ).toMatchObject({ ok: false, status: 401, code: "invalid_bootstrap_token" });

    expect(
      await exchangeAutoPairBootstrapToken(db, {
        machineId: created.machineId,
        bootstrapToken: created.bootstrapToken,
        deviceFingerprint: FP_B,
        nowMs: nowMs + 1_000,
      }),
    ).toMatchObject({ ok: false, status: 401, code: "invalid_bootstrap_token" });

    // Expired token fails closed with 401.
    expect(
      await exchangeAutoPairBootstrapToken(db, {
        machineId: created.machineId,
        bootstrapToken: created.bootstrapToken,
        deviceFingerprint: FP_A,
        nowMs: nowMs + AUTO_PAIR_BOOTSTRAP_TTL_MS + 1,
      }),
    ).toMatchObject({ ok: false, status: 401, code: "bootstrap_expired" });

    // Valid exchange mints cmk_ credential and updates daemon metadata.
    const exchanged = await exchangeAutoPairBootstrapToken(db, {
      machineId: created.machineId,
      bootstrapToken: created.bootstrapToken,
      deviceFingerprint: FP_A,
      hostname: "alice-mbp.local",
      daemonVersion: "0.1.115",
      nowMs: nowMs + 2_000,
    });
    expect(exchanged.ok).toBe(true);
    if (!exchanged.ok) return;
    expect(exchanged.machineKey.startsWith("cmk_")).toBe(true);
    expect(exchanged.credential).toBe(exchanged.machineKey);
    expect(exchanged.ownerUserId).toBe("u1");

    // Minted credential authenticates via existing daemon credential lookup.
    const resolved = await findActiveCredentialByBearer(db, exchanged.machineKey);
    expect(resolved).toMatchObject({ userId: "u1", machineId: created.machineId });

    // Replaying the same bootstrap token fails closed with 409 and never mints a second credential.
    expect(
      await exchangeAutoPairBootstrapToken(db, {
        machineId: created.machineId,
        bootstrapToken: created.bootstrapToken,
        deviceFingerprint: FP_A,
        nowMs: nowMs + 3_000,
      }),
    ).toMatchObject({ ok: false, status: 409, code: "bootstrap_already_consumed" });

    const credsAfter = sqlite
      .prepare("SELECT COUNT(*) AS n FROM community_machine_credential WHERE machine_id = ?")
      .get(created.machineId) as { n: number };
    expect(credsAfter.n).toBe(1);
  });

  it("supports one-shot unclaimed recovery with valid proof and rejects second recovery, wrong proof, expired window, or active machine", async () => {
    const nowMs = 1_760_000_000_000;
    const opId = "op_recover_once_000001";
    const created = await createOrRecoverAutoPairClaim(db, {
      userId: "u1",
      operationId: opId,
      deviceFingerprint: FP_A,
      recoveryProofHash: sha256Hex(PROOF_SECRET),
      nowMs,
    });
    expect(created.status).toBe("created");
    if (created.status !== "created") return;

    // Missing proof or wrong proof returns conflict without rotating or consuming.
    expect(
      await createOrRecoverAutoPairClaim(db, {
        userId: "u1",
        operationId: opId,
        deviceFingerprint: FP_A,
        recoveryProofHash: sha256Hex(PROOF_SECRET),
        nowMs: nowMs + 1_000,
      }),
    ).toEqual({ status: "conflict", code: "device_already_paired", machineId: created.machineId });

    expect(
      await createOrRecoverAutoPairClaim(db, {
        userId: "u1",
        operationId: opId,
        deviceFingerprint: FP_A,
        recoveryProofHash: sha256Hex(PROOF_SECRET),
        recoveryProof: WRONG_PROOF,
        nowMs: nowMs + 1_000,
      }),
    ).toEqual({ status: "conflict", code: "device_already_paired", machineId: created.machineId });

    // Reusing same operationId for a different device returns operation_conflict.
    expect(
      await createOrRecoverAutoPairClaim(db, {
        userId: "u1",
        operationId: opId,
        deviceFingerprint: FP_B,
        recoveryProofHash: sha256Hex(PROOF_SECRET),
        recoveryProof: PROOF_SECRET,
        nowMs: nowMs + 1_000,
      }),
    ).toEqual({ status: "conflict", code: "operation_conflict", machineId: created.machineId });

    // Past 10m recovery window fails closed.
    expect(
      await createOrRecoverAutoPairClaim(db, {
        userId: "u1",
        operationId: opId,
        deviceFingerprint: FP_A,
        recoveryProofHash: sha256Hex(PROOF_SECRET),
        recoveryProof: PROOF_SECRET,
        nowMs: nowMs + AUTO_PAIR_RECOVERY_TTL_MS + 1,
      }),
    ).toEqual({ status: "conflict", code: "device_already_paired", machineId: created.machineId });

    // Valid one-shot recovery rotates bootstrapToken once.
    const recovered = await createOrRecoverAutoPairClaim(db, {
      userId: "u1",
      operationId: opId,
      deviceFingerprint: FP_A,
      recoveryProofHash: sha256Hex(PROOF_SECRET),
      recoveryProof: PROOF_SECRET,
      nowMs: nowMs + 5_000,
    });
    expect(recovered.status).toBe("recovered");
    if (recovered.status !== "recovered") return;
    expect(recovered.machineId).toBe(created.machineId);
    expect(recovered.bootstrapToken).not.toBe(created.bootstrapToken);

    // Second recovery attempt is rejected.
    expect(
      await createOrRecoverAutoPairClaim(db, {
        userId: "u1",
        operationId: opId,
        deviceFingerprint: FP_A,
        recoveryProofHash: sha256Hex(PROOF_SECRET),
        recoveryProof: PROOF_SECRET,
        nowMs: nowMs + 6_000,
      }),
    ).toEqual({ status: "conflict", code: "device_already_paired", machineId: created.machineId });

    // Prior bootstrapToken is invalidated; recovered token succeeds once.
    expect(
      await exchangeAutoPairBootstrapToken(db, {
        machineId: created.machineId,
        bootstrapToken: created.bootstrapToken,
        deviceFingerprint: FP_A,
        nowMs: nowMs + 7_000,
      }),
    ).toMatchObject({ ok: false, status: 401, code: "invalid_bootstrap_token" });

    const exchanged = await exchangeAutoPairBootstrapToken(db, {
      machineId: created.machineId,
      bootstrapToken: recovered.bootstrapToken,
      deviceFingerprint: FP_A,
      nowMs: nowMs + 7_000,
    });
    expect(exchanged.ok).toBe(true);
  });

  it("refuses recovery and exchange when machine is online or already has last_seen_at", async () => {
    const nowMs = 1_760_000_000_000;
    const opId = "op_online_guard_000001";
    const created = await createOrRecoverAutoPairClaim(db, {
      userId: "u1",
      operationId: opId,
      deviceFingerprint: FP_A,
      recoveryProofHash: sha256Hex(PROOF_SECRET),
      nowMs,
    });
    expect(created.status).toBe("created");
    if (created.status !== "created") return;

    sqlite
      .prepare("UPDATE community_machine SET status = 'online', last_seen_at = ? WHERE id = ?")
      .run("2026-12-23T00:00:00Z", created.machineId);

    expect(
      await createOrRecoverAutoPairClaim(db, {
        userId: "u1",
        operationId: opId,
        deviceFingerprint: FP_A,
        recoveryProofHash: sha256Hex(PROOF_SECRET),
        recoveryProof: PROOF_SECRET,
        nowMs: nowMs + 2_000,
      }),
    ).toEqual({ status: "conflict", code: "device_already_paired", machineId: created.machineId });

    expect(
      await exchangeAutoPairBootstrapToken(db, {
        machineId: created.machineId,
        bootstrapToken: created.bootstrapToken,
        deviceFingerprint: FP_A,
        nowMs: nowMs + 2_000,
      }),
    ).toMatchObject({ ok: false, status: 409, code: "machine_already_active" });
  });

  it("registers a claim on legacy activation, backfills unclaimed legacy rows, enforces plan limits, and isolates users", async () => {
    sqlite.exec("UPDATE product_plan_entitlement SET value_json='3' WHERE entitlement_key='machines.max'");

    // Legacy /activate inserts a fresh machine with FP_A and registers its device claim.
    const pair = await createPairingToken(db, "u1");
    const activated = await transitionMachineSessionEpoch(db, {
      type: "rotate",
      tokenId: pair.tokenId,
      metadata: {
        hostname: "legacy-mac",
        platform: "darwin",
        arch: "arm64",
        deviceFingerprint: FP_A,
      },
    });
    expect(activated.type).toBe("rotated");
    if (activated.type !== "rotated") return;

    // Auto-pair for the same device conflicts cleanly without rotating the legacy credential.
    const conflict = await createOrRecoverAutoPairClaim(db, {
      userId: "u1",
      operationId: "op_after_legacy_000001",
      deviceFingerprint: FP_A,
      recoveryProofHash: sha256Hex(PROOF_SECRET),
    });
    expect(conflict).toEqual({
      status: "conflict",
      code: "device_already_paired",
      machineId: activated.machineId,
    });
    expect(await findActiveCredentialByBearer(db, activated.credential)).toMatchObject({
      machineId: activated.machineId,
    });

    // Legacy machine row present without a claim row (rolling cutover safety net).
    sqlite
      .prepare(
        "INSERT INTO community_machine (id, user_id, display_name, hostname, status, device_fingerprint, available_runtimes, created_at, updated_at) VALUES (?, ?, ?, ?, 'offline', ?, '[]', ?, ?)",
      )
      .run("cm_cutover", "u1", "Cutover", "cutover", FP_B, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z");

    expect(
      await createOrRecoverAutoPairClaim(db, {
        userId: "u1",
        operationId: "op_cutover_00000000001",
        deviceFingerprint: FP_B,
        recoveryProofHash: sha256Hex(PROOF_SECRET),
      }),
    ).toEqual({
      status: "conflict",
      code: "device_already_paired",
      machineId: "cm_cutover",
    });

    // Another user u2 can independently auto-pair FP_A.
    const u2Created = await createOrRecoverAutoPairClaim(db, {
      userId: "u2",
      operationId: "op_u2_independent_0001",
      deviceFingerprint: FP_A,
      recoveryProofHash: sha256Hex(PROOF_SECRET),
    });
    expect(u2Created.status).toBe("created");

    // Enforcing free-plan limit (1 machine) fails closed without leaving orphan rows.
    sqlite.exec("UPDATE product_plan_entitlement SET value_json='1' WHERE entitlement_key='machines.max'");
    const countBefore = (
      sqlite.prepare("SELECT COUNT(*) AS n FROM community_machine WHERE user_id = 'u2'").get() as { n: number }
    ).n;
    await expect(
      createOrRecoverAutoPairClaim(db, {
        userId: "u2",
        operationId: "op_u2_over_limit_00001",
        deviceFingerprint: FP_C,
        recoveryProofHash: sha256Hex(PROOF_SECRET),
      }),
    ).rejects.toBeInstanceOf(MachineLimitReachedError);
    const countAfter = (
      sqlite.prepare("SELECT COUNT(*) AS n FROM community_machine WHERE user_id = 'u2'").get() as { n: number }
    ).n;
    expect(countAfter).toBe(countBefore);
  });

  it("rejects in-flight bootstrap exchange fail-closed for soft-deleted and bot owners without minting credentials or mutating machine", async () => {
    const nowMs = 1_760_000_000_000;

    // 1. Soft-deleted human owner after auto-pair, before exchange.
    const created = await createOrRecoverAutoPairClaim(db, {
      userId: "u1",
      operationId: "op_soft_delete_0000001",
      deviceFingerprint: FP_A,
      recoveryProofHash: sha256Hex(PROOF_SECRET),
      hostname: "before-hostname",
      daemonVersion: "0.1.114",
      nowMs,
    });
    expect(created.status).toBe("created");
    if (created.status !== "created") return;

    sqlite
      .prepare("UPDATE user SET deletedAt = ? WHERE id = ?")
      .run("2026-12-23T01:00:00Z", "u1");

    const deletedResult = await exchangeAutoPairBootstrapToken(db, {
      machineId: created.machineId,
      bootstrapToken: created.bootstrapToken,
      deviceFingerprint: FP_A,
      hostname: "mutated-hostname",
      daemonVersion: "0.1.115",
      nowMs: nowMs + 1_000,
    });
    expect(deletedResult).toEqual({
      ok: false,
      status: 401,
      code: "invalid_bootstrap_token",
      error: "Invalid bootstrap token",
    });

    const deletedCreds = sqlite
      .prepare("SELECT COUNT(*) AS n FROM community_machine_credential WHERE machine_id = ?")
      .get(created.machineId) as { n: number };
    expect(deletedCreds.n).toBe(0);

    const untouchedMachine = sqlite
      .prepare("SELECT hostname, daemon_version FROM community_machine WHERE id = ?")
      .get(created.machineId) as { hostname: string; daemon_version: string };
    expect(untouchedMachine).toEqual({
      hostname: "before-hostname",
      daemon_version: "0.1.114",
    });

    // 2. Bot user with an in-flight claim is also rejected fail-closed with 0 credentials.
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, ownerUserId, discriminator) VALUES (?, ?, ?, 1, ?, ?, 1, ?, ?)",
      )
      .run("bot_u", "HelperBot", "bot@example.test", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z", "u2", "0003");
    const botCreated = await createOrRecoverAutoPairClaim(db, {
      userId: "bot_u",
      operationId: "op_bot_owner_000000001",
      deviceFingerprint: FP_B,
      recoveryProofHash: sha256Hex(PROOF_SECRET),
      nowMs,
    });
    expect(botCreated.status).toBe("created");
    if (botCreated.status !== "created") return;

    const botResult = await exchangeAutoPairBootstrapToken(db, {
      machineId: botCreated.machineId,
      bootstrapToken: botCreated.bootstrapToken,
      deviceFingerprint: FP_B,
      nowMs: nowMs + 1_000,
    });
    expect(botResult).toEqual({
      ok: false,
      status: 401,
      code: "invalid_bootstrap_token",
      error: "Invalid bootstrap token",
    });
    const botCreds = sqlite
      .prepare("SELECT COUNT(*) AS n FROM community_machine_credential WHERE machine_id = ?")
      .get(botCreated.machineId) as { n: number };
    expect(botCreds.n).toBe(0);

    // 3. Soft-delete occurring in the race window between preflight lookup and atomic consume.
    const raceCreated = await createOrRecoverAutoPairClaim(db, {
      userId: "u2",
      operationId: "op_race_soft_del_00001",
      deviceFingerprint: FP_C,
      recoveryProofHash: sha256Hex(PROOF_SECRET),
      nowMs,
    });
    expect(raceCreated.status).toBe("created");
    if (raceCreated.status !== "created") return;

    const origUpdate = db.update.bind(db);
    let injected = false;
    const racingDb = Object.create(db) as Database;
    racingDb.update = ((table: unknown) => {
      if (!injected) {
        injected = true;
        sqlite
          .prepare("UPDATE user SET deletedAt = ? WHERE id = ?")
          .run("2026-12-23T01:05:00Z", "u2");
      }
      return origUpdate(table as never);
    }) as typeof db.update;

    const raceResult = await exchangeAutoPairBootstrapToken(racingDb, {
      machineId: raceCreated.machineId,
      bootstrapToken: raceCreated.bootstrapToken,
      deviceFingerprint: FP_C,
      nowMs: nowMs + 1_000,
    });
    expect(raceResult).toEqual({
      ok: false,
      status: 401,
      code: "invalid_bootstrap_token",
      error: "Invalid bootstrap token",
    });
    const raceCreds = sqlite
      .prepare("SELECT COUNT(*) AS n FROM community_machine_credential WHERE machine_id = ?")
      .get(raceCreated.machineId) as { n: number };
    expect(raceCreds.n).toBe(0);
  });
});
