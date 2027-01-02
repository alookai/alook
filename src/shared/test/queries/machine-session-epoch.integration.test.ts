import type Sqlite from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import { hashCredential } from "../../src/db/queries/community/machine";
import {
  MACHINE_READY_LAST_SEEN_THROTTLE_MS,
  transitionMachineSessionEpoch,
} from "../../src/db/queries/community/machine-session-epoch";
import { createMigratedDb } from "../helpers/migrated-db";

const OLD_HASH = "a".repeat(64);
const OLD_DO = "a".repeat(32);

describe("machine session epoch SQL transaction", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }));
    seedCurrentEpoch();
  });

  afterEach(() => sqlite.close());

  function seedCurrentEpoch() {
    sqlite.prepare(`
      INSERT INTO community_machine
        (id, user_id, display_name, hostname, platform, arch, os_release,
         daemon_version, metadata, available_runtimes, status, last_seen_at,
         created_at, updated_at)
      VALUES
        ('cm_machine', 'u_1', 'old-host', 'old-host', 'darwin', 'arm64', '23',
         '0.1.0', NULL, '[]', 'online', '2026-08-18T00:00:00.000Z',
         '2026-08-18T00:00:00.000Z', '2026-08-18T00:00:00.000Z')
    `).run();
    sqlite.prepare(`
      INSERT INTO community_machine_token
        (id, user_id, machine_id, status, expires_at, created_at)
      VALUES ('cmt_rotate', 'u_1', 'cm_machine', 'pending', '9999-01-01', '2026-08-18')
    `).run();
    sqlite.prepare(`
      INSERT INTO community_machine_credential
        (id, user_id, machine_id, credential_hash, do_name, created_at)
      VALUES ('cred_old', 'u_1', 'cm_machine', ?, ?, '2026-08-18')
    `).run(OLD_HASH, OLD_DO);
    sqlite.prepare(`
      INSERT INTO community_agent_runner_key
        (id, user_id, machine_id, agent_id, runner_key_hash, do_name, created_at)
      VALUES ('runner_old', 'u_1', 'cm_machine', 'bot_1', ?, ?, '2026-08-18')
    `).run("b".repeat(64), "b".repeat(32));
  }

  async function rotate() {
    return transitionMachineSessionEpoch(db as never, {
      type: "rotate",
      tokenId: "cmt_rotate",
      expectedMachineId: "cm_machine",
      metadata: {
        hostname: "new-host",
        platform: "darwin",
        arch: "arm64",
        daemonVersion: "0.1.12",
        availableRuntimes: [],
      },
    });
  }

  it("preserves machine identity metadata on a catalog-only ready update", async () => {
    sqlite.prepare("UPDATE community_machine SET display_name = ? WHERE id = ?").run("My laptop", "cm_machine");
    const availableRuntimes = [{
      id: "codex",
      status: "healthy" as const,
      reasoning: {
        updateMode: "unsupported" as const,
        models: [{ id: "native-model", supportedReasoningEfforts: [] }],
      },
    }];
    const result = await transitionMachineSessionEpoch(db as any, {
      type: "ready", epoch: { userId: "u_1", machineId: "cm_machine", credentialHash: OLD_HASH }, metadata: { availableRuntimes },
    });
    expect(result.type).toBe("transitioned");
    if (result.type !== "transitioned") throw new Error("epoch not accepted");
    const stored = sqlite.prepare("SELECT display_name AS displayName, hostname, platform, arch, os_release AS osRelease, daemon_version AS daemonVersion, available_runtimes AS availableRuntimes FROM community_machine WHERE id = ?").get("cm_machine") as Record<string, string>;
    expect(stored).toMatchObject({ displayName: "My laptop", hostname: "old-host", platform: "darwin", arch: "arm64", osRelease: "23", daemonVersion: "0.1.0" });
    expect(JSON.parse(stored.availableRuntimes!)).toEqual(availableRuntimes);
  });

  it("commits credential, runner, and offline projection together and fences the old epoch", async () => {
    const result = await rotate();
    const newHash = await hashCredential(result.credential);

    expect(sqlite.prepare(`
      SELECT status, last_seen_at AS lastSeenAt, hostname
      FROM community_machine WHERE id = 'cm_machine'
    `).get()).toEqual({ status: "offline", lastSeenAt: null, hostname: "new-host" });
    expect(sqlite.prepare(`
      SELECT credential_hash AS credentialHash, revoked_at AS revokedAt
      FROM community_machine_credential ORDER BY id
    `).all()).toEqual(expect.arrayContaining([
      { credentialHash: OLD_HASH, revokedAt: expect.any(String) },
      { credentialHash: newHash, revokedAt: null },
    ]));
    expect(sqlite.prepare(`
      SELECT revoked_at AS revokedAt FROM community_agent_runner_key WHERE id = 'runner_old'
    `).get()).toEqual({ revokedAt: expect.any(String) });
    expect(sqlite.prepare(`
      SELECT status FROM community_machine_token WHERE id = 'cmt_rotate'
    `).get()).toEqual({ status: "revoked" });

    const oldEpoch = { userId: "u_1", machineId: "cm_machine", credentialHash: OLD_HASH };
    await expect(transitionMachineSessionEpoch(db as never, {
      type: "ready",
      epoch: oldEpoch,
      metadata: { hostname: "stale-host" },
    })).resolves.toEqual({ type: "stale_epoch" });

    const currentEpoch = { userId: "u_1", machineId: "cm_machine", credentialHash: newHash };
    await expect(transitionMachineSessionEpoch(db as never, {
      type: "ready",
      epoch: currentEpoch,
      metadata: { hostname: "current-host" },
    })).resolves.toMatchObject({ type: "transitioned", machine: { status: "online" } });
    for (const type of ["renew", "close", "expire"] as const) {
      await expect(transitionMachineSessionEpoch(db as never, {
        type,
        epoch: oldEpoch,
      })).resolves.toEqual({ type: "stale_epoch" });
    }
    expect(sqlite.prepare(`
      SELECT status, hostname FROM community_machine WHERE id = 'cm_machine'
    `).get()).toEqual({ status: "online", hostname: "current-host" });
  });

  it("uses a single SQL statement for steady-state online renew without touching updated_at", async () => {
    const capturedQueries: string[] = [];
    const loggedDb = drizzle(sqlite, {
      logger: {
        logQuery(query) {
          capturedQueries.push(query);
        },
      },
    });
    const result = await transitionMachineSessionEpoch(loggedDb as never, {
      type: "renew",
      epoch: { userId: "u_1", machineId: "cm_machine", credentialHash: OLD_HASH },
    });
    expect(result.type).toBe("transitioned");
    if (result.type !== "transitioned") throw new Error("renew not accepted");
    expect(result.priorStatus).toBe("online");
    expect(result.priorLastSeenAt).toBeNull();
    expect(capturedQueries).toHaveLength(1);
    expect(capturedQueries[0]).toMatch(/^update "community_machine" set "last_seen_at" = \? where /i);

    const stored = sqlite.prepare(`
      SELECT status, last_seen_at AS lastSeenAt, updated_at AS updatedAt
      FROM community_machine WHERE id = 'cm_machine'
    `).get() as { status: string; lastSeenAt: string; updatedAt: string };
    expect(stored.status).toBe("online");
    expect(stored.lastSeenAt).not.toBe("2026-08-18T00:00:00.000Z");
    expect(stored.updatedAt).toBe("2026-08-18T00:00:00.000Z");
  });

  it("falls back to the full path on offline renew, flipping online and updating updated_at", async () => {
    sqlite.prepare("UPDATE community_machine SET status = 'offline' WHERE id = 'cm_machine'").run();
    const result = await transitionMachineSessionEpoch(db as never, {
      type: "renew",
      epoch: { userId: "u_1", machineId: "cm_machine", credentialHash: OLD_HASH },
    });
    expect(result.type).toBe("transitioned");
    if (result.type !== "transitioned") throw new Error("offline renew not accepted");
    expect(result.priorStatus).toBe("offline");
    expect(result.priorLastSeenAt).toBe("2026-08-18T00:00:00.000Z");
    const stored = sqlite.prepare(`
      SELECT status, last_seen_at AS lastSeenAt, updated_at AS updatedAt
      FROM community_machine WHERE id = 'cm_machine'
    `).get() as { status: string; lastSeenAt: string; updatedAt: string };
    expect(stored.status).toBe("online");
    expect(stored.updatedAt).not.toBe("2026-08-18T00:00:00.000Z");
  });

  it("skips funnel batch and updated_at churn on steady-state ready with unchanged metadata", async () => {
    const capturedQueries: string[] = [];
    const loggedDb = drizzle(sqlite, {
      logger: {
        logQuery(query) {
          capturedQueries.push(query);
        },
      },
    });
    const metadata = {
      hostname: "old-host",
      platform: "darwin",
      arch: "arm64",
      osRelease: "23",
      daemonVersion: "0.1.0",
      availableRuntimes: [],
    };
    const result = await transitionMachineSessionEpoch(loggedDb as never, {
      type: "ready",
      epoch: { userId: "u_1", machineId: "cm_machine", credentialHash: OLD_HASH },
      metadata,
    });
    expect(result.type).toBe("transitioned");
    expect(capturedQueries.some((q) => /community_funnel_analytics_event/i.test(q))).toBe(false);
    expect(capturedQueries.some((q) => /^update "community_machine" set "last_seen_at" = \? where /i.test(q))).toBe(true);
    const stored = sqlite.prepare(`
      SELECT last_seen_at AS lastSeenAt, updated_at AS updatedAt FROM community_machine WHERE id = 'cm_machine'
    `).get() as { lastSeenAt: string; updatedAt: string };
    expect(stored.updatedAt).toBe("2026-08-18T00:00:00.000Z");

    // Second ready within the 5-minute throttle window executes 1 read-only SELECT and 0 D1 writes.
    capturedQueries.length = 0;
    const beforeChanges = (sqlite.prepare("SELECT total_changes() AS c").get() as { c: number }).c;
    const throttled = await transitionMachineSessionEpoch(loggedDb as never, {
      type: "ready",
      epoch: { userId: "u_1", machineId: "cm_machine", credentialHash: OLD_HASH },
      metadata,
    });
    const afterChanges = (sqlite.prepare("SELECT total_changes() AS c").get() as { c: number }).c;
    expect(throttled.type).toBe("transitioned");
    if (throttled.type !== "transitioned") throw new Error("expected throttled ready transition");
    expect(throttled.priorStatus).toBe("online");
    expect(throttled.machine.lastSeenAt).toBe(stored.lastSeenAt);
    expect(capturedQueries).toHaveLength(1);
    expect(afterChanges - beforeChanges).toBe(0);

    // Revoked credential within the 5-minute window is still immediately rejected as stale_epoch.
    sqlite.prepare("UPDATE community_machine_credential SET revoked_at = ? WHERE id = 'cred_old'").run(
      new Date().toISOString(),
    );
    const revokedRes = await transitionMachineSessionEpoch(loggedDb as never, {
      type: "ready",
      epoch: { userId: "u_1", machineId: "cm_machine", credentialHash: OLD_HASH },
      metadata,
    });
    expect(revokedRes).toEqual({ type: "stale_epoch" });
    sqlite.prepare("UPDATE community_machine_credential SET revoked_at = NULL WHERE id = 'cred_old'").run();

    // Rewinding last_seen_at past MACHINE_READY_LAST_SEEN_THROTTLE_MS triggers fastReadyRows UPDATE.
    const expiredIso = new Date(Date.now() - MACHINE_READY_LAST_SEEN_THROTTLE_MS - 1_000).toISOString();
    sqlite.prepare("UPDATE community_machine SET last_seen_at = ? WHERE id = 'cm_machine'").run(expiredIso);
    capturedQueries.length = 0;
    const refreshed = await transitionMachineSessionEpoch(loggedDb as never, {
      type: "ready",
      epoch: { userId: "u_1", machineId: "cm_machine", credentialHash: OLD_HASH },
      metadata,
    });
    expect(refreshed.type).toBe("transitioned");
    if (refreshed.type !== "transitioned") throw new Error("expected expired ready refresh");
    expect(refreshed.machine.lastSeenAt).not.toBe(expiredIso);
    expect(capturedQueries.some((q) => /^update "community_machine" set "last_seen_at" = \? where /i.test(q))).toBe(true);
  });

  it("falls back to full ready UPDATE when status concurrently flips offline between SELECT and fast-path UPDATE", async () => {
    let flipped = false;
    const racingDb = new Proxy(db as any, {
      get(target, prop, receiver) {
        if (prop === "update") {
          return (...args: unknown[]) => {
            if (!flipped) {
              flipped = true;
              sqlite.prepare("UPDATE community_machine SET status = 'offline' WHERE id = 'cm_machine'").run();
            }
            return target.update(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const result = await transitionMachineSessionEpoch(racingDb as never, {
      type: "ready",
      epoch: { userId: "u_1", machineId: "cm_machine", credentialHash: OLD_HASH },
      metadata: {
        hostname: "old-host",
        platform: "darwin",
        arch: "arm64",
        osRelease: "23",
        daemonVersion: "0.1.0",
        availableRuntimes: [],
      },
    });
    expect(result.type).toBe("transitioned");
    if (result.type !== "transitioned") throw new Error("expected concurrent offline race to recover");
    expect(result.priorStatus).toBe("offline");
    expect(result.machine.status).toBe("online");
    const stored = sqlite.prepare(`
      SELECT status, updated_at AS updatedAt FROM community_machine WHERE id = 'cm_machine'
    `).get() as { status: string; updatedAt: string };
    expect(stored.status).toBe("online");
    expect(stored.updatedAt).not.toBe("2026-08-18T00:00:00.000Z");
  });

  it("rolls back DB state but keeps the token consumed when a dispatched batch rejects", async () => {
    sqlite.exec(`
      CREATE TRIGGER reject_new_machine_credential
      BEFORE INSERT ON community_machine_credential
      BEGIN
        SELECT RAISE(ABORT, 'injected credential insert failure');
      END;
    `);

    await expect(rotate()).rejects.toThrow("injected credential insert failure");

    expect(sqlite.prepare(`
      SELECT status, last_seen_at AS lastSeenAt, hostname
      FROM community_machine WHERE id = 'cm_machine'
    `).get()).toEqual({
      status: "online",
      lastSeenAt: "2026-08-18T00:00:00.000Z",
      hostname: "old-host",
    });
    expect(sqlite.prepare(`
      SELECT credential_hash AS credentialHash, revoked_at AS revokedAt
      FROM community_machine_credential
    `).all()).toEqual([{ credentialHash: OLD_HASH, revokedAt: null }]);
    expect(sqlite.prepare(`
      SELECT revoked_at AS revokedAt FROM community_agent_runner_key WHERE id = 'runner_old'
    `).get()).toEqual({ revokedAt: null });
    expect(sqlite.prepare(`
      SELECT status, last_used_at AS lastUsedAt FROM community_machine_token WHERE id = 'cmt_rotate'
    `).get()).toEqual({ status: "revoked", lastUsedAt: expect.any(String) });
  });

  it("deduplicates activate without targetMachineId by (user_id, device_fingerprint), prefers bot-bound then oldest, kicks old sockets, and backfills null on ready", async () => {
    const fp = "f".repeat(64);
    const otherFp = "e".repeat(64);

    // 1. Verify non-unique index exists on (user_id, device_fingerprint)
    const indexes = sqlite.prepare("PRAGMA index_list('community_machine')").all() as Array<{ name: string; unique: number }>;
    expect(indexes).toContainEqual(expect.objectContaining({
      name: "idx_community_machine_user_device_fingerprint",
      unique: 0,
    }));

    // 2. Backfill device_fingerprint on ready when NULL (even if already online with unchanged metadata)
    const loggedQueries: string[] = [];
    const loggedDb = drizzle(sqlite, {
      logger: { logQuery(query) { loggedQueries.push(query); } },
    });
    const backfillResult = await transitionMachineSessionEpoch(loggedDb as never, {
      type: "ready",
      epoch: { userId: "u_1", machineId: "cm_machine", credentialHash: OLD_HASH },
      metadata: {
        hostname: "old-host",
        platform: "darwin",
        arch: "arm64",
        osRelease: "23",
        daemonVersion: "0.1.0",
        deviceFingerprint: fp,
        availableRuntimes: [],
      },
    });
    expect(backfillResult.type).toBe("transitioned");
    expect(sqlite.prepare("SELECT device_fingerprint AS fp FROM community_machine WHERE id = 'cm_machine'").get()).toEqual({ fp });

    // Non-null device_fingerprint is preserved on subsequent ready (never overwritten) and takes steady-state fast path
    loggedQueries.length = 0;
    await transitionMachineSessionEpoch(loggedDb as never, {
      type: "ready",
      epoch: { userId: "u_1", machineId: "cm_machine", credentialHash: OLD_HASH },
      metadata: {
        hostname: "old-host",
        platform: "darwin",
        arch: "arm64",
        osRelease: "23",
        daemonVersion: "0.1.0",
        deviceFingerprint: otherFp,
        availableRuntimes: [],
      },
    });
    expect(sqlite.prepare("SELECT device_fingerprint AS fp FROM community_machine WHERE id = 'cm_machine'").get()).toEqual({ fp });
    const steadyUpdate = loggedQueries.find((q) => q.startsWith('update "community_machine" set '));
    expect(steadyUpdate).toBeUndefined();

    // 3. Repeat activate WITHOUT targetMachineId for same (user_id, device_fingerprint) rotates cm_machine in-place (even at Free cap = 1) and returns revokedDoNames
    sqlite.prepare("UPDATE community_machine_token SET status = 'revoked' WHERE id = 'cmt_rotate'").run();
    sqlite.prepare(`
      INSERT INTO community_machine_token
        (id, user_id, machine_id, status, expires_at, created_at)
      VALUES ('cmt_add_same_box', 'u_1', NULL, 'pending', '9999-01-01', '2026-08-19')
    `).run();
    const dedupRotated = await transitionMachineSessionEpoch(db as never, {
      type: "rotate",
      tokenId: "cmt_add_same_box",
      metadata: {
        hostname: "repaired-mac",
        platform: "darwin",
        arch: "arm64",
        daemonVersion: "0.1.88",
        deviceFingerprint: fp,
        availableRuntimes: [],
      },
    });
    expect(dedupRotated.machineId).toBe("cm_machine");
    expect(dedupRotated.revokedDoNames).toEqual([OLD_DO]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM community_machine WHERE user_id = 'u_1'").get()).toEqual({ n: 1 });
    expect(sqlite.prepare("SELECT hostname, status, device_fingerprint AS fp FROM community_machine WHERE id = 'cm_machine'").get()).toEqual({
      hostname: "repaired-mac",
      status: "offline",
      fp,
    });
    expect(sqlite.prepare("SELECT revoked_at AS revokedAt FROM community_agent_runner_key WHERE id = 'runner_old'").get()).toEqual({
      revokedAt: expect.any(String),
    });

    // 4. Different account (u_2) activating with the SAME deviceFingerprint creates its own machine row
    sqlite.prepare(`
      INSERT INTO community_machine_token
        (id, user_id, machine_id, status, expires_at, created_at)
      VALUES ('cmt_u2', 'u_2', NULL, 'pending', '9999-01-01', '2026-08-19')
    `).run();
    const u2Activated = await transitionMachineSessionEpoch(db as never, {
      type: "rotate",
      tokenId: "cmt_u2",
      metadata: {
        hostname: "shared-mac",
        platform: "darwin",
        arch: "arm64",
        deviceFingerprint: fp,
        availableRuntimes: [],
      },
    });
    expect(u2Activated.machineId).not.toBe("cm_machine");
    expect(u2Activated.revokedDoNames).toEqual([]);
    expect(sqlite.prepare("SELECT device_fingerprint AS fp FROM community_machine WHERE id = ?").get(u2Activated.machineId)).toEqual({ fp });

    // 5. When duplicate pre-existing rows share (user_id, device_fingerprint), prefer bot-bound over older unbound, and leave other old rows untouched
    sqlite.prepare("INSERT INTO user_product_plan (user_id, plan_id) VALUES ('u_2', 'house'), ('u_3', 'house'), ('u_4', 'house')").run();
    const dupFp = "d".repeat(64);
    sqlite.prepare(`
      INSERT INTO community_machine
        (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, device_fingerprint, available_runtimes, status, created_at, updated_at)
      VALUES
        ('cm_dup_oldest_unbound', 'u_3', 'old', 'old', 'darwin', 'arm64', '23', '0.1.0', ?, '[]', 'online', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('cm_dup_newer_bound', 'u_3', 'bound', 'bound', 'darwin', 'arm64', '23', '0.1.0', ?, '[]', 'online', '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')
    `).run(dupFp, dupFp);
    sqlite.prepare(`
      INSERT INTO community_machine_credential
        (id, user_id, machine_id, credential_hash, do_name, created_at)
      VALUES ('cred_dup_bound', 'u_3', 'cm_dup_newer_bound', ?, ?, '2026-02-01')
    `).run("c".repeat(64), "c".repeat(32));
    sqlite.prepare(`
      INSERT INTO community_bot_binding
        (user_id, machine_id, runtime, instruction, runtime_config_revision, is_active, created_at)
      VALUES ('bot_u3', 'cm_dup_newer_bound', 'codex-cli', '', 0, 1, '2026-02-01')
    `).run();
    sqlite.prepare(`
      INSERT INTO community_machine_token
        (id, user_id, machine_id, status, expires_at, created_at)
      VALUES ('cmt_u3_dup', 'u_3', NULL, 'pending', '9999-01-01', '2026-08-19')
    `).run();
    const u3Rotated = await transitionMachineSessionEpoch(db as never, {
      type: "rotate",
      tokenId: "cmt_u3_dup",
      metadata: {
        hostname: "bound-refreshed",
        platform: "darwin",
        arch: "arm64",
        deviceFingerprint: dupFp,
        availableRuntimes: [],
      },
    });
    expect(u3Rotated.machineId).toBe("cm_dup_newer_bound");
    expect(u3Rotated.revokedDoNames).toEqual(["c".repeat(32)]);
    // Both pre-existing rows still exist (no destructive merge/delete of old duplicates)
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM community_machine WHERE user_id = 'u_3'").get()).toEqual({ n: 2 });

    // 6. When multiple matching rows are all unbound, prefer the oldest (created_at ASC)
    const unboundFp = "9".repeat(64);
    sqlite.prepare(`
      INSERT INTO community_machine
        (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, device_fingerprint, available_runtimes, status, created_at, updated_at)
      VALUES
        ('cm_u4_newer', 'u_4', 'newer', 'newer', 'linux', 'x64', '6', '0.1.0', ?, '[]', 'online', '2026-05-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z'),
        ('cm_u4_oldest', 'u_4', 'oldest', 'oldest', 'linux', 'x64', '6', '0.1.0', ?, '[]', 'online', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')
    `).run(unboundFp, unboundFp);
    sqlite.prepare(`
      INSERT INTO community_machine_token
        (id, user_id, machine_id, status, expires_at, created_at)
      VALUES ('cmt_u4_dup', 'u_4', NULL, 'pending', '9999-01-01', '2026-08-19')
    `).run();
    const u4Rotated = await transitionMachineSessionEpoch(db as never, {
      type: "rotate",
      tokenId: "cmt_u4_dup",
      metadata: {
        hostname: "oldest-refreshed",
        platform: "linux",
        arch: "x64",
        deviceFingerprint: unboundFp,
        availableRuntimes: [],
      },
    });
    expect(u4Rotated.machineId).toBe("cm_u4_oldest");

    // 7. Activate WITHOUT deviceFingerprint still creates a fresh machine row (never matches fingerprinted rows)
    sqlite.prepare("UPDATE community_machine_token SET status = 'revoked' WHERE id = 'cmt_u2'").run();
    sqlite.prepare(`
      INSERT INTO community_machine_token
        (id, user_id, machine_id, status, expires_at, created_at)
      VALUES ('cmt_u2_no_fp', 'u_2', NULL, 'pending', '9999-01-01', '2026-08-19')
    `).run();
    const u2NoFp = await transitionMachineSessionEpoch(db as never, {
      type: "rotate",
      tokenId: "cmt_u2_no_fp",
      metadata: {
        hostname: "no-fp-host",
        platform: "linux",
        arch: "x64",
        availableRuntimes: [],
      },
    });
    expect(u2NoFp.machineId).not.toBe(u2Activated.machineId);
    expect(u2NoFp.revokedDoNames).toEqual([]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM community_machine WHERE user_id = 'u_2'").get()).toEqual({ n: 2 });
  });
});
