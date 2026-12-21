import Sqlite from "better-sqlite3";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect } from "vitest";

const migrationDirectory = resolve(import.meta.dirname, "../../../web/migrations");
export const QUOTA_TEST_EPOCH = "a".repeat(22);
export const QUOTA_TEST_NOW = "2026-10-06T00:00:00.000Z";

export function applyQuotaMigration(db: Sqlite.Database, name: string): void {
  db.transaction(() => db.exec(readFileSync(resolve(migrationDirectory, name), "utf8")))();
}

export function insertQuotaError(db: Sqlite.Database, backend: string, machine = "machine_1"): void {
  db.prepare(`INSERT INTO community_machine_backend_quota (
    machine_id, agent_backend_id, source_epoch, status, error_code, retryable, observed_at, updated_at
  ) VALUES (?, ?, ?, 'error', 'network', 1, ?, ?)`).run(machine, backend, QUOTA_TEST_EPOCH, QUOTA_TEST_NOW, QUOTA_TEST_NOW);
}

export function insertQuotaAvailable(db: Sqlite.Database, backend: string, machine = "machine_2"): void {
  db.prepare(`INSERT INTO community_machine_backend_quota (
    machine_id, agent_backend_id, source_epoch, status, fresh_for_seconds, limits, observed_at, updated_at
  ) VALUES (?, ?, ?, 'available', 300, '[{}]', ?, ?)`).run(machine, backend, QUOTA_TEST_EPOCH, QUOTA_TEST_NOW, QUOTA_TEST_NOW);
}

export function listQuotaRows(db: Sqlite.Database): unknown[] {
  return db.prepare("SELECT * FROM community_machine_backend_quota ORDER BY machine_id, agent_backend_id").all();
}

export function createSeededQuotaDb(priorMigrations: string[]): Sqlite.Database {
  const db = new Sqlite(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE user (id TEXT PRIMARY KEY);
    CREATE TABLE community_machine (id TEXT PRIMARY KEY);
    INSERT INTO community_machine VALUES ('machine_1'), ('machine_2');
  `);
  for (const name of priorMigrations) applyQuotaMigration(db, name);
  db.prepare(`INSERT INTO community_machine_backend_quota (
    machine_id, agent_backend_id, source_epoch, status, plan_name, fresh_for_seconds,
    limits, observed_at, updated_at
  ) VALUES ('machine_1', 'claude', ?, 'available', 'Existing plan', 300, ?, ?, ?)`).run(
    QUOTA_TEST_EPOCH, JSON.stringify([{ remainingFraction: 0.37 }]), QUOTA_TEST_NOW, "2026-10-06T00:01:00.000Z",
  );
  insertQuotaError(db, "codex");
  insertQuotaError(db, "grok");
  insertQuotaError(db, "grok", "machine_2");
  return db;
}

export function assertQuotaValidityConstraints(db: Sqlite.Database, targetBackend: string): void {
  expect(() => insertQuotaError(db, "unsupported")).toThrow(/CHECK constraint failed/i);
  insertQuotaError(db, targetBackend);
  for (const assignment of [
    "source_epoch = 'invalid'", "status = 'invalid'", "retryable = 2",
    "error_code = 'invalid'", "plan_name = 'invalid'", "limits = '[{}]'",
  ]) {
    expect(() => db.exec(`UPDATE community_machine_backend_quota SET ${assignment} WHERE agent_backend_id = '${targetBackend}'`)).toThrow(/CHECK constraint failed/i);
  }
  for (const assignment of [
    "fresh_for_seconds = 0", "fresh_for_seconds = 86401", "limits = '[]'",
    "limits = 'not-json'", "error_code = 'network'", "retryable = 1",
  ]) {
    expect(() => db.exec(`UPDATE community_machine_backend_quota SET ${assignment} WHERE agent_backend_id = 'claude'`)).toThrow(/CHECK constraint failed/i);
  }
}

export function assertQuotaUniquenessAndCascade(db: Sqlite.Database, targetBackend: string): void {
  insertQuotaError(db, targetBackend);
  expect(() => insertQuotaError(db, targetBackend)).toThrow(/UNIQUE constraint failed/i);
  expect(() => insertQuotaError(db, targetBackend, "missing")).toThrow(/FOREIGN KEY constraint failed/i);
  const sibling = db.prepare("SELECT * FROM community_machine_backend_quota WHERE machine_id = 'machine_2'").all();
  db.exec("DELETE FROM community_machine WHERE id = 'machine_1'");
  expect(listQuotaRows(db)).toEqual(sibling);
  expect(db.pragma("foreign_key_check")).toEqual([]);
}
