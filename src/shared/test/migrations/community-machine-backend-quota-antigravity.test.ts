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

const MIGRATION = "0105_community_machine_backend_quota_antigravity.sql";

describe("0105 Antigravity backend quota migration", () => {
  let db: Sqlite.Database;

  beforeEach(() => {
    db = createSeededQuotaDb([
      "0092_community_token_usage_quota.sql",
      "0097_community_machine_backend_quota_grok.sql",
    ]);
  });

  afterEach(() => db.close());

  it("preserves every old row and admits both Antigravity observation states", () => {
    const before = listQuotaRows(db);
    expect(() => insertQuotaError(db, "antigravity")).toThrow(/CHECK constraint failed/i);
    applyQuotaMigration(db, MIGRATION);
    expect(listQuotaRows(db)).toEqual(before);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    insertQuotaError(db, "antigravity");
    insertQuotaAvailable(db, "antigravity", "machine_2");
    expect(db.prepare("SELECT status FROM community_machine_backend_quota WHERE agent_backend_id = 'antigravity' ORDER BY machine_id").all()).toEqual([
      { status: "error" }, { status: "available" },
    ]);
  });

  it("retains backend, epoch and observation validity constraints", () => {
    applyQuotaMigration(db, MIGRATION);
    assertQuotaValidityConstraints(db, "antigravity");
  });

  it("retains composite uniqueness, machine foreign key and scoped cascade", () => {
    applyQuotaMigration(db, MIGRATION);
    assertQuotaUniquenessAndCascade(db, "antigravity");
  });
});
