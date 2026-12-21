import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyQuotaMigration,
  assertQuotaUniquenessAndCascade,
  assertQuotaValidityConstraints,
  createSeededQuotaDb,
  insertQuotaAvailable,
  insertQuotaError,
  listQuotaRows,
} from "./quota-migration-helpers";

const MIGRATION = "0113_community_machine_backend_quota_codex_sources.sql";

describe("0113 independent Codex source quota migration", () => {
  let db: Sqlite.Database;

  beforeEach(() => {
    db = createSeededQuotaDb([
      "0092_community_token_usage_quota.sql",
      "0097_community_machine_backend_quota_grok.sql",
      "0105_community_machine_backend_quota_antigravity.sql",
    ]);
  });

  afterEach(() => db.close());

  it("preserves every old row and admits independent App and CLI observations", () => {
    const before = listQuotaRows(db);
    expect(() => insertQuotaError(db, "codex-app")).toThrow(/CHECK constraint failed/i);
    applyQuotaMigration(db, MIGRATION);
    expect(listQuotaRows(db)).toEqual(before);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    insertQuotaError(db, "codex-app");
    insertQuotaError(db, "codex-cli");
    insertQuotaAvailable(db, "codex-app", "machine_2");
    expect(listQuotaRows(db)).toHaveLength(before.length + 3);
    expect(db.prepare("SELECT status FROM community_machine_backend_quota WHERE agent_backend_id = 'codex-app' ORDER BY machine_id").all()).toEqual([
      { status: "error" }, { status: "available" },
    ]);
  });

  it("retains backend, epoch and observation validity constraints", () => {
    applyQuotaMigration(db, MIGRATION);
    assertQuotaValidityConstraints(db, "codex-app");
  });

  it("retains composite uniqueness, machine foreign key and scoped cascade", () => {
    applyQuotaMigration(db, MIGRATION);
    assertQuotaUniquenessAndCascade(db, "codex-app");
  });
});
