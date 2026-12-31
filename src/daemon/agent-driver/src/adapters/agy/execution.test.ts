import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agyAppDataDir,
  agyAppDataRoot,
  agyStateHome,
  createSqliteLoader,
  DEFAULT_AGY_APP_DATA_DIR,
  hasNativeSessionDatabase,
  isAgyVersionAtLeast,
  MIN_AGY_VERSION,
  NativeExecutionReader,
  NativeSessionActivityReader,
  openNativeExecutionDatabase,
  parseAgyVersion,
  parseNativeExecution,
  queryExecutionRows,
  readNativeSessionWorkspaces,
  resolveAgyUsageProfile,
  resolveAlookClientInfo,
} from "./execution.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const varint = (value: number) => {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
};
const payload = (reason: number, id: string, error?: string | Buffer) => {
  const errorBytes = error === undefined ? undefined : Buffer.isBuffer(error) ? error : Buffer.from(error);
  return Buffer.concat([
    Buffer.from([8, reason, 74, Buffer.byteLength(id)]), Buffer.from(id),
    ...(errorBytes ? [Buffer.from([98]), varint(errorBytes.length), errorBytes] : []),
  ]);
};
const row = (idx: number, reason: number, id: string, error?: string | Buffer) => ({ idx, has_children: 0, data: payload(reason, id, error).toString("hex") });

describe("agy persisted execution outcome", () => {
  it("keeps failed history out of later successful and resumed roots", async () => {
    let rows: ReturnType<typeof row>[] = [];
    const read = async (_path: string, after?: number) => after === undefined ? rows.slice(-1) : rows.filter(value => value.idx > after);
    const reader = new NativeExecutionReader("/isolated", "native", read);
    const first = await reader.checkpoint();
    rows.push(row(0, 1, "failure", "private provider failure"));
    expect(await reader.terminal(first)).toEqual({ outcome: "failed", errorMessage: "private provider failure" });
    const second = await reader.checkpoint();
    rows.push(row(1, 4, "recovered"));
    expect(await reader.terminal(second)).toEqual({ outcome: "success" });
    const resumed = new NativeExecutionReader("/isolated", "native", read);
    const third = await resumed.checkpoint();
    rows.push(row(2, 1, "resume-failure", "private provider failure"));
    expect(await resumed.terminal(third)).toEqual({ outcome: "failed", errorMessage: "private provider failure" });
    const fourth = await resumed.checkpoint();
    rows.push(row(3, 4, "resume-recovered"));
    expect(await resumed.terminal(fourth)).toEqual({ outcome: "success" });
    rows = [];
    await expect(resumed.terminal(fourth)).rejects.toThrow("unavailable");
  });

  it.each([[], [row(0, 4, "one"), row(1, 4, "two")], [row(2, 4, "gap")], [row(0, 4, "old")]].map(rows => ({ rows })))("rejects missing, multiple, skipped or reused execution identities", async ({ rows }) => {
    const reader = new NativeExecutionReader("/isolated", "native", async () => rows);
    await expect(reader.terminal({ index: -1, executionId: "old", lastStepIndex: -1 })).rejects.toThrow();
  });

  it("verifies a bounded contiguous continuation cohort only when enabled", async () => {
    const continued = (index: number, reason = 4, id = `execution-${index}`, step = index * 2 + 1) => ({
      idx: index, has_children: 0, data: Buffer.concat([payload(reason, id), Buffer.from([24, step])]).toString("hex"),
    });
    let rows = [continued(0), continued(1)];
    const reader = new NativeExecutionReader("/isolated", "native", async () => rows, true);
    const checkpoint = { index: -1, executionId: null, lastStepIndex: -1 };
    expect(await reader.terminal(checkpoint)).toEqual({ outcome: "success" });
    rows = [continued(0), continued(1, 1)];
    expect(await reader.terminal(checkpoint)).toEqual({ outcome: "failed" });
    for (const invalid of [
      [continued(0), continued(2)],
      [continued(0), continued(1, 4, "execution-0")],
      [continued(0), continued(1, 4, "second", 1)],
      Array.from({ length: 33 }, (_, index) => continued(index)),
    ]) {
      rows = invalid;
      await expect(reader.terminal(checkpoint)).rejects.toThrow();
    }
  });

  it.each([[1, "failed"], [2, "interrupted"], [3, "failed"], [4, "success"], [11, "failed"]] as const)("maps native reason %s without assistant-text or usage inference", async (reason, outcome) => {
    const reader = new NativeExecutionReader("/isolated", "native", async () => [row(0, reason, "new")]);
    expect(await reader.terminal({ index: -1, executionId: null, lastStepIndex: -1 })).toEqual({ outcome });
  });

  it("retains a native error even with an otherwise successful reason", async () => {
    const reader = new NativeExecutionReader("/isolated", "native", async () => [row(0, 4, "new", "private")]);
    expect(await reader.terminal({ index: -1, executionId: null, lastStepIndex: -1 })).toEqual({
      outcome: "failed",
      errorMessage: "private",
    });
  });

  it("safely decodes bounded UTF-8 field 12 errors and tolerates invalid UTF-8 or nested protobuf bytes", async () => {
    const longMultiByte = "错".repeat(2_000);
    const parsedLong = parseNativeExecution(payload(1, "long-err", longMultiByte));
    expect(parsedLong.hasError).toBe(true);
    expect(parsedLong.errorMessage).toBe("错".repeat(1_000));

    const multiLine = parseNativeExecution(payload(1, "ws-err", "transport error\n  (NotFound, HTTP 404)\tRequested entity was not found."));
    expect(multiLine.hasError).toBe(true);
    expect(multiLine.errorMessage).toBe("transport error (NotFound, HTTP 404) Requested entity was not found.");

    const invalidUtf8 = parseNativeExecution(payload(1, "bad-utf8", Buffer.from([0xff, 0xfe, 0x80])));
    expect(invalidUtf8.hasError).toBe(true);
    expect(invalidUtf8.errorMessage).toBeUndefined();

    const nestedProto = parseNativeExecution(payload(1, "nested-proto", Buffer.from([0x08, 0x01, 0x12, 0x05, ...Buffer.from("hello")])));
    expect(nestedProto.hasError).toBe(true);
    expect(nestedProto.errorMessage).toBeUndefined();

    const reader = new NativeExecutionReader("/isolated", "native", async () => [
      row(0, 1, "bad-utf8", Buffer.from([0xff, 0xfe, 0x80])),
    ]);
    expect(await reader.terminal({ index: -1, executionId: null, lastStepIndex: -1 })).toEqual({ outcome: "failed" });
  });

  it("rejects malformed records and traversal identities", () => {
    for (const data of [Buffer.from([8, 1, 74, 99]), payload(0, "new"), payload(12, "new"), payload(4, "../bad")]) expect(() => parseNativeExecution(data)).toThrow();
    expect(() => new NativeExecutionReader("/isolated", "../bad")).toThrow();
    const home = join(tmpdir(), "agy-isolated-home");
    const cwd = join(tmpdir(), "agy-isolated-cwd");
    expect(agyStateHome({ HOME: home, GEMINI_HOME: "~/custom" }, cwd)).toBe(join(home, "custom"));
    expect(agyStateHome({ HOME: home, GEMINI_HOME: "relative" }, cwd)).toBe(join(cwd, "relative"));
  });

  it.skipIf(Number(process.versions.node.split(".")[0]) < 22)("reads actual SQLite terminal records and fails closed when the database is unavailable", async () => {
    const module = "node:sqlite";
    const { DatabaseSync } = await import(module);
    const root = mkdtempSync(join(tmpdir(), "agy-execution-")); roots.push(root);
    const directory = join(root, "antigravity-cli", "conversations"); mkdirSync(directory, { recursive: true });
    const path = join(directory, "native.db");
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,has_subtrajectory INTEGER)");
      const reader = new NativeExecutionReader(root, "native");
      const checkpoint = await reader.checkpoint();
      db.prepare("INSERT INTO executor_metadata(idx,data) VALUES(?,?)").run(0, payload(1, "actual", "native failure"));
      expect(await reader.terminal(checkpoint)).toEqual({ outcome: "failed", errorMessage: "native failure" });
      await expect(queryExecutionRows(path, 0, -1, p => openNativeExecutionDatabase(p, async () => { throw new Error("Node20"); }))).rejects.toThrow("node:sqlite");
      db.prepare("INSERT INTO steps(idx,has_subtrajectory) VALUES(?,?)").run(0, 1);
      await expect(reader.terminal(checkpoint)).rejects.toThrow("subtrajectory");
      expect((await queryExecutionRows(path)).map(value => ({ ...value, data: value.data.toLowerCase() }))).toEqual([row(0, 1, "actual", "native failure")]);
    } finally { db.close(); }
    await expect(new NativeExecutionReader(root, "missing").checkpoint()).rejects.toThrow();
    await expect(queryExecutionRows(path, -2)).rejects.toThrow();
  });

  it("caches sqlite loader resolution and clears cached rejection so retries recover", async () => {
    let attempts = 0;
    const fakeSqlite = { DatabaseSync: class {} as never };
    const load = createSqliteLoader(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient sqlite import failure");
      return fakeSqlite;
    });
    await expect(load()).rejects.toThrow("transient sqlite import failure");
    await expect(load()).resolves.toBe(fakeSqlite);
    await expect(load()).resolves.toBe(fakeSqlite);
    expect(attempts).toBe(2);
  });
});


describe("agy native session activity", () => {
  it("uses only the indexed selected session and distinguishes busy, idle, missing and malformed states", async () => {
    const module = "node:sqlite";
    const { DatabaseSync } = await import(module);
    const root = mkdtempSync(join(tmpdir(), "agy-activity-")); roots.push(root);
    const directory = join(root, "antigravity-cli"); mkdirSync(directory);
    const db = new DatabaseSync(join(directory, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,status TEXT,not_fully_idle INTEGER)");
    db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?)").run("other", "CASCADE_RUN_STATUS_RUNNING", 1);
    const reader = new NativeSessionActivityReader(root, "selected", "1.5.16");
    try {
      expect(await reader.activity()).toBe("unknown");
      db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?)").run("selected", "CASCADE_RUN_STATUS_IDLE", 0);
      expect(await reader.activity()).toBe("idle");
      db.prepare("UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id=?").run("selected");
      expect(await reader.activity()).toBe("running");
      db.prepare("UPDATE conversation_summaries SET status=?,not_fully_idle=0 WHERE conversation_id=?").run("CASCADE_RUN_STATUS_RUNNING", "selected");
      expect(await reader.activity()).toBe("running");
      db.prepare("UPDATE conversation_summaries SET status=? WHERE conversation_id=?").run("UNRECOGNIZED", "selected");
      expect(await reader.activity()).toBe("unknown");
      const plan = db.prepare("EXPLAIN QUERY PLAN SELECT status,not_fully_idle FROM conversation_summaries WHERE conversation_id = ? LIMIT 1").all("selected");
      expect(JSON.stringify(plan)).toContain("SEARCH");
      expect(JSON.stringify(plan)).not.toContain("SCAN");
    } finally { db.close(); }
    expect(await new NativeSessionActivityReader(root, "selected", "1.5.18").activity()).toBe("unknown");
    expect(await new NativeSessionActivityReader(root, "selected", "1.5.15").activity()).toBe("unknown");
    expect(await new NativeSessionActivityReader(root, "selected", "2.0.0").activity()).toBe("unknown");
    expect(await new NativeSessionActivityReader(root, "selected", "future").activity()).toBe("unknown");
    expect(() => new NativeSessionActivityReader(root, "../other", "1.5.16")).toThrow();
  });

  it("evaluates semver bounds and resolves usage profiles across patch upgrades while rejecting major bumps", () => {
    expect(parseAgyVersion("1.5.18")).toEqual([1, 5, 18]);
    expect(parseAgyVersion("v1.5.18-beta.1")).toEqual([1, 5, 18]);
    expect(parseAgyVersion("future")).toBeNull();

    expect(isAgyVersionAtLeast("1.5.15", [1, 5, 16], 2)).toBe(false);
    expect(isAgyVersionAtLeast("1.5.16", [1, 5, 16], 2)).toBe(true);
    expect(isAgyVersionAtLeast("1.5.18", [1, 5, 16], 2)).toBe(true);
    expect(isAgyVersionAtLeast("1.6.0", [1, 5, 16], 2)).toBe(true);
    expect(isAgyVersionAtLeast("2.0.0", [1, 5, 16], 2)).toBe(false);
    expect(isAgyVersionAtLeast("unknown", [1, 5, 16], 2)).toBe(false);

    expect(MIN_AGY_VERSION).toEqual([1, 5, 1]);
    expect(resolveAlookClientInfo()).toMatchObject({ name: "alook-agent-driver", title: "Alook", version: expect.stringMatching(/^\d+\.\d+/) });

    // Payload-driven usage profile resolution (zero semver branching)
    expect(resolveAgyUsageProfile({
      inputTokens: 42, outputTokens: 16, cachedReadTokens: 8, cachedWriteTokens: 0, thoughtTokens: 6, totalTokens: 66,
    })).toEqual({ inputIncludesCache: false, outputIncludesReasoning: true });
    expect(resolveAgyUsageProfile({
      inputTokens: 25, outputTokens: 5, cachedReadTokens: 4, thoughtTokens: 3, totalTokens: 33,
    })).toEqual({ inputIncludesCache: true, outputIncludesReasoning: false });
    expect(resolveAgyUsageProfile({
      inputTokens: 25, outputTokens: 8, cachedReadTokens: 4, thoughtTokens: 3, totalTokens: 33,
    })).toEqual({ inputIncludesCache: true, outputIncludesReasoning: true });
    expect(resolveAgyUsageProfile({
      inputTokens: 21, outputTokens: 5, cachedReadTokens: 4, thoughtTokens: 3, totalTokens: 33,
    })).toEqual({ inputIncludesCache: false, outputIncludesReasoning: false });
    // Ambiguous cache === thought tie prefers canonical modern ACP profile
    expect(resolveAgyUsageProfile({
      inputTokens: 21, outputTokens: 8, cachedReadTokens: 4, thoughtTokens: 4, totalTokens: 33,
    })).toEqual({ inputIncludesCache: false, outputIncludesReasoning: true });
    // Nullable JSON optional fields and omitted/inconsistent totals fall back cleanly to canonical profile
    expect(resolveAgyUsageProfile({
      inputTokens: 25, outputTokens: 5, cachedReadTokens: 4, cachedWriteTokens: null, thoughtTokens: 3, totalTokens: 33,
    })).toEqual({ inputIncludesCache: true, outputIncludesReasoning: false });
    expect(resolveAgyUsageProfile({
      inputTokens: 21, outputTokens: 8, cachedReadTokens: 4, cachedWriteTokens: null, thoughtTokens: null,
    })).toEqual({ inputIncludesCache: false, outputIncludesReasoning: true });
    expect(resolveAgyUsageProfile({
      inputTokens: 21, outputTokens: 8, cachedReadTokens: 4, thoughtTokens: 3, totalTokens: 999,
    })).toEqual({ inputIncludesCache: false, outputIncludesReasoning: true });
    expect(resolveAgyUsageProfile({
      inputTokens: 21, outputTokens: 8, cachedReadTokens: -1, totalTokens: 29,
    })).toEqual({ inputIncludesCache: false, outputIncludesReasoning: true });
  });

  it.skipIf(Number(process.versions.node.split(".")[0]) < 22)("reads child conversation progress on 1.5.18+ and degrades cleanly on missing schema columns", async () => {
    const module = "node:sqlite";
    const { DatabaseSync } = await import(module);
    const root = mkdtempSync(join(tmpdir(), "agy-child-progress-")); roots.push(root);
    const directory = join(root, "antigravity-cli"); mkdirSync(directory);
    const dbPath = join(directory, "conversation_summaries.db");

    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,status TEXT,not_fully_idle INTEGER,parent_conversation_id TEXT,step_count INTEGER,last_modified_time TEXT)");
      db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)").run("parent-1", "CASCADE_RUN_STATUS_RUNNING", 1, "", 12, "2026-11-27 18:45:00.000+00:00");
      db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)").run("child-a", "CASCADE_RUN_STATUS_RUNNING", 1, "parent-1", 40, "2026-11-27 18:46:00.000+00:00");
      db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)").run("child-b", "CASCADE_RUN_STATUS_RUNNING", 1, "parent-1", 15, "2026-11-27 18:47:00.000+00:00");
      db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)").run("other-child", "CASCADE_RUN_STATUS_RUNNING", 1, "parent-2", 99, "2026-11-27 18:48:00.000+00:00");

      const reader18 = new NativeSessionActivityReader(root, "parent-1", "1.5.18");
      expect(await reader18.activity()).toBe("running");
      expect(await reader18.childProgress()).toEqual([
        { conversationId: "child-b", stepCount: 15, lastModifiedTime: "2026-11-27 18:47:00.000+00:00" },
        { conversationId: "child-a", stepCount: 40, lastModifiedTime: "2026-11-27 18:46:00.000+00:00" },
      ]);
      expect(await new NativeSessionActivityReader(root, "parent-1", "1.5.15").childProgress()).toBeNull();
      expect(await new NativeSessionActivityReader(root, "parent-1", "2.0.0").childProgress()).toBeNull();
    } finally { db.close(); }

    const minimalRoot = mkdtempSync(join(tmpdir(), "agy-minimal-schema-")); roots.push(minimalRoot);
    mkdirSync(join(minimalRoot, "antigravity-cli"));
    const minimalDb = new DatabaseSync(join(minimalRoot, "antigravity-cli", "conversation_summaries.db"));
    try {
      minimalDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT)");
      const degraded = new NativeSessionActivityReader(minimalRoot, "parent-1", "1.5.18");
      expect(await degraded.activity()).toBe("unknown");
      expect(await degraded.childProgress()).toBeNull();
    } finally { minimalDb.close(); }
  });

  it.skipIf(Number(process.versions.node.split(".")[0]) < 22)("reads workspace_uris by primary key and checks session database presence in O(1)", async () => {
    const module = "node:sqlite";
    const { DatabaseSync } = await import(module);
    const root = mkdtempSync(join(tmpdir(), "agy-workspaces-")); roots.push(root);
    const agyDir = join(root, "antigravity-cli");
    const convDir = join(agyDir, "conversations");
    mkdirSync(convDir, { recursive: true });
    writeFileSync(join(convDir, "saved-1.db"), "");

    expect(hasNativeSessionDatabase(root, "saved-1")).toBe(true);
    expect(hasNativeSessionDatabase(root, "missing-1")).toBe(false);
    expect(hasNativeSessionDatabase(root, "../bad")).toBe(false);

    expect(await readNativeSessionWorkspaces(root, "saved-1")).toBeNull();
    await expect(readNativeSessionWorkspaces(root, "../bad")).rejects.toThrow("Invalid native session identity");

    const db = new DatabaseSync(join(agyDir, "conversation_summaries.db"));
    try {
      db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,workspace_uris TEXT NOT NULL)");
      db.prepare("INSERT INTO conversation_summaries VALUES(?,?)").run("saved-1", JSON.stringify(["file:///tmp/workspace-a"]));
      db.prepare("INSERT INTO conversation_summaries VALUES(?,?)").run("empty-1", "[]");
      db.prepare("INSERT INTO conversation_summaries VALUES(?,?)").run("broken-1", "{bad-json");

      expect(await readNativeSessionWorkspaces(root, "saved-1")).toEqual(["file:///tmp/workspace-a"]);
      expect(await readNativeSessionWorkspaces(root, "missing-1")).toBeNull();
      expect(await readNativeSessionWorkspaces(root, "empty-1")).toBeNull();
      expect(await readNativeSessionWorkspaces(root, "broken-1")).toBeNull();
    } finally { db.close(); }
  });

  it("resolves case-insensitive env vars and reads execution, activity, and workspaces from custom slot", async () => {
    const home = join(tmpdir(), "agy-custom-home");
    const cwd = join(tmpdir(), "agy-custom-cwd");
    expect(agyAppDataDir({})).toBe(DEFAULT_AGY_APP_DATA_DIR);
    expect(agyAppDataDir({ AGY_APP_DATA_DIR: "   " })).toBe(DEFAULT_AGY_APP_DATA_DIR);
    expect(agyAppDataDir({ agy_app_data_dir: "../.alook/runtime-homes/agy/default" }))
      .toBe("../.alook/runtime-homes/agy/default");
    expect(agyStateHome({ userprofile: home, agy_gemini_dir: "~/alt-gemini" }, cwd))
      .toBe(join(home, "alt-gemini"));
    expect(agyStateHome({ HOME: home, gemini_dir: "rel-gemini" }, cwd))
      .toBe(join(cwd, "rel-gemini"));

    const root = mkdtempSync(join(tmpdir(), "agy-custom-slot-"));
    roots.push(root);
    const geminiDir = join(root, ".gemini");
    const relSlot = "../.alook/runtime-homes/agy/default";
    const resolvedSlot = agyAppDataRoot(geminiDir, relSlot);
    expect(resolvedSlot).toBe(join(root, ".alook", "runtime-homes", "agy", "default"));
    expect(agyAppDataRoot(geminiDir, "sessions/alook-default"))
      .toBe(join(geminiDir, "sessions", "alook-default"));
    // Matches agy 1.6.4 Go filepath.Join(geminiDir, appDataDir) semantics for absolute values too
    expect(agyAppDataRoot(geminiDir, "/abs/path")).toBe(join(geminiDir, "/abs/path"));

    if (Number(process.versions.node.split(".")[0]) < 22) return;
    const module = "node:sqlite";
    const { DatabaseSync } = await import(module);
    const convDir = join(resolvedSlot, "conversations");
    mkdirSync(convDir, { recursive: true });
    const convPath = join(convDir, "slot-sess.db");
    const convDb = new DatabaseSync(convPath);
    try {
      convDb.exec(
        "CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY,data BLOB);"
        + "CREATE TABLE steps(idx INTEGER PRIMARY KEY,has_subtrajectory INTEGER)",
      );
      convDb.prepare("INSERT INTO executor_metadata(idx,data) VALUES(?,?)")
        .run(0, payload(4, "exec-slot-1"));
    } finally { convDb.close(); }

    const summaryDb = new DatabaseSync(join(resolvedSlot, "conversation_summaries.db"));
    try {
      summaryDb.exec(
        "CREATE TABLE conversation_summaries("
        + "conversation_id TEXT PRIMARY KEY,status TEXT,not_fully_idle INTEGER,workspace_uris TEXT)",
      );
      summaryDb.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?)")
        .run("slot-sess", "CASCADE_RUN_STATUS_IDLE", 0, JSON.stringify(["file:///tmp/slot-ws"]));
    } finally { summaryDb.close(); }

    // Default antigravity-cli slot does not see the isolated slot's DBs
    expect(hasNativeSessionDatabase(geminiDir, "slot-sess")).toBe(false);
    expect(await readNativeSessionWorkspaces(geminiDir, "slot-sess")).toBeNull();

    // Custom appDataDir reads execution, activity, database presence, and workspaces from the exact slot
    expect(hasNativeSessionDatabase(geminiDir, "slot-sess", relSlot)).toBe(true);
    expect(await readNativeSessionWorkspaces(geminiDir, "slot-sess", undefined, relSlot))
      .toEqual(["file:///tmp/slot-ws"]);
    const execReader = new NativeExecutionReader(geminiDir, "slot-sess", undefined, false, relSlot);
    expect(await execReader.checkpoint()).toEqual({ index: 0, executionId: "exec-slot-1", lastStepIndex: 0 });
    const actReader = new NativeSessionActivityReader(geminiDir, "slot-sess", "1.5.18", undefined, relSlot);
    expect(await actReader.activity()).toBe("idle");
  });

  it.skipIf(Number(process.versions.node.split(".")[0]) < 22)(
    "persistent NativeSessionActivityReader observes live WAL writes, schema upgrades, and DB file replacement",
    async () => {
      const module = "node:sqlite";
      const { DatabaseSync } = await import(module);
      const root = mkdtempSync(join(tmpdir(), "agy-persistent-"));
      roots.push(root);
      const directory = join(root, "antigravity-cli");
      mkdirSync(directory);
      const dbPath = join(directory, "conversation_summaries.db");
      const db = new DatabaseSync(dbPath);
      const reader = new NativeSessionActivityReader(root, "root-sess", "1.5.18", undefined, undefined, true);
      try {
        db.exec("PRAGMA journal_mode=WAL;");
        db.exec(
          "CREATE TABLE conversation_summaries("
          + "conversation_id TEXT PRIMARY KEY,status TEXT,not_fully_idle INTEGER)",
        );
        db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?)").run("root-sess", "CASCADE_RUN_STATUS_IDLE", 0);
        expect(await reader.activity()).toBe("idle");
        expect(await reader.childProgress()).toBeNull();

        // Live WAL update visible on reused handle
        db.prepare("UPDATE conversation_summaries SET status=?,not_fully_idle=1 WHERE conversation_id=?")
          .run("CASCADE_RUN_STATUS_RUNNING", "root-sess");
        expect(await reader.activity()).toBe("running");

        // Schema upgrade detected via PRAGMA schema_version -> child columns become queryable
        db.exec(
          "ALTER TABLE conversation_summaries ADD COLUMN parent_conversation_id TEXT;"
          + "ALTER TABLE conversation_summaries ADD COLUMN step_count INTEGER;"
          + "ALTER TABLE conversation_summaries ADD COLUMN last_modified_time;",
        );
        db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)")
          .run("child-1", "CASCADE_RUN_STATUS_RUNNING", 1, "root-sess", 4, "2026-12-31T00:00:00Z");
        db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)")
          .run("child-2", "CASCADE_RUN_STATUS_RUNNING", 1, "root-sess", -1, 1735603200);
        db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)")
          .run("", "CASCADE_RUN_STATUS_RUNNING", 1, "root-sess", 1, null);
        expect(await reader.activity()).toBe("running");
        expect(await reader.childProgress()).toEqual([
          { conversationId: "child-1", stepCount: 4, lastModifiedTime: "2026-12-31T00:00:00Z" },
          { conversationId: "child-2", stepCount: 0, lastModifiedTime: "1735603200" },
        ]);
      } finally {
        db.close();
      }

      // Atomic rename replacement with new inode while handle is still cached -> triggers inode-mismatch reopen
      const stagedPath = join(directory, "staged.db");
      const staged = new DatabaseSync(stagedPath);
      try {
        staged.exec(
          "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,status TEXT,not_fully_idle INTEGER)",
        );
        staged.prepare("INSERT INTO conversation_summaries VALUES(?,?,?)")
          .run("root-sess", "CASCADE_RUN_STATUS_IDLE", 0);
      } finally {
        staged.close();
      }
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      renameSync(stagedPath, dbPath);
      expect(await reader.activity()).toBe("idle");

      // Missing DB file closes cached handle cleanly
      rmSync(dbPath, { force: true });
      expect(await reader.childProgress()).toBeNull();
      await expect(reader.activity()).rejects.toThrow();

      // Non-SQLite file triggers open/PRAGMA error cleanup cleanly
      writeFileSync(dbPath, "not-a-sqlite-file");
      expect(await reader.childProgress()).toBeNull();
      await expect(reader.activity()).rejects.toThrow();
      rmSync(dbPath, { force: true });

      const replacement = new DatabaseSync(dbPath);
      try {
        replacement.exec(
          "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,status TEXT)",
        );
        expect(await reader.activity()).toBe("unknown");
        replacement.exec("ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle INTEGER");
        replacement.prepare("INSERT INTO conversation_summaries VALUES(?,?,?)")
          .run("root-sess", "CASCADE_RUN_STATUS_IDLE", 0);
        expect(await reader.activity()).toBe("idle");

        // Windows platform guard disables persistent handle caching safely
        const origPlatform = process.platform;
        Object.defineProperty(process, "platform", { value: "win32", configurable: true });
        try {
          const winReader = new NativeSessionActivityReader(root, "root-sess", "1.5.18", undefined, undefined, true);
          expect(await winReader.activity()).toBe("idle");
          expect(await winReader.childProgress()).toBeNull();
          winReader.close();
        } finally {
          Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
        }
      } finally {
        reader.close();
        replacement.close();
      }
    },
  );

  it.skipIf(process.platform === "win32" || Number(process.versions.node.split(".")[0]) < 22)(
    "coalesces concurrent cold opens and closes handle if close() races mid-open",
    async () => {
      const module = "node:sqlite";
      const { DatabaseSync } = await import(module);
      const root = mkdtempSync(join(tmpdir(), "agy-open-race-"));
      roots.push(root);
      const directory = join(root, "antigravity-cli");
      mkdirSync(directory);
      const dbPath = join(directory, "conversation_summaries.db");
      const seed = new DatabaseSync(dbPath);
      try {
        seed.exec(
          "CREATE TABLE conversation_summaries("
          + "conversation_id TEXT PRIMARY KEY,status TEXT,not_fully_idle INTEGER,"
          + "parent_conversation_id TEXT,step_count INTEGER,last_modified_time TEXT)",
        );
        seed.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)")
          .run("root-sess", "CASCADE_RUN_STATUS_RUNNING", 1, null, 2, "2026-12-31T00:00:00Z");
        seed.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)")
          .run("child-1", "CASCADE_RUN_STATUS_RUNNING", 1, "root-sess", 3, "2026-12-31T00:00:01Z");
      } finally {
        seed.close();
      }

      // Case 1: concurrent activity() + childProgress() share one openDatabase() call.
      let openCount = 0;
      let releaseOpen!: () => void;
      const openGate = new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
      const reader = new NativeSessionActivityReader(
        root,
        "root-sess",
        "1.5.18",
        async (targetPath) => {
          openCount += 1;
          await openGate;
          return openNativeExecutionDatabase(targetPath);
        },
        undefined,
        true,
      );
      try {
        const pActivity = reader.activity();
        const pChildren = reader.childProgress();
        releaseOpen();
        const [status, children] = await Promise.all([pActivity, pChildren]);
        expect(openCount).toBe(1);
        expect(status).toBe("running");
        expect(children).toHaveLength(1);
      } finally {
        reader.close();
      }

      // Case 2: close() called while openDatabase() is in flight closes resolved handle immediately.
      let closedCount = 0;
      let releaseRace!: () => void;
      const raceGate = new Promise<void>((resolve) => {
        releaseRace = resolve;
      });
      const racingReader = new NativeSessionActivityReader(
        root,
        "root-sess",
        "1.5.18",
        async (targetPath) => {
          await raceGate;
          const realDb = await openNativeExecutionDatabase(targetPath);
          return {
            prepare: (sqlText: string) => realDb.prepare(sqlText),
            close: () => {
              closedCount += 1;
              realDb.close();
            },
          };
        },
        undefined,
        true,
      );
      const pendingActivity = racingReader.activity();
      racingReader.close();
      releaseRace();
      await expect(pendingActivity).rejects.toThrow("closed during open");
      expect(closedCount).toBe(1);

      // Case 3: query and PRAGMA errors on a cached handle close and recover cleanly.
      let failSchemaOnce = false;
      let failActivityOnce = false;
      let failChildOnce = false;
      const flakyReader = new NativeSessionActivityReader(
        root,
        "root-sess",
        "1.5.18",
        async (targetPath) => {
          const realDb = await openNativeExecutionDatabase(targetPath);
          return {
            prepare: (sqlText: string) => {
              const stmt = realDb.prepare(sqlText);
              return {
                all: (...params: unknown[]) => {
                  if (failSchemaOnce && sqlText.includes("schema_version")) {
                    failSchemaOnce = false;
                    throw new Error("schema pragma failed");
                  }
                  if (failActivityOnce && sqlText.includes("not_fully_idle")) {
                    failActivityOnce = false;
                    throw new Error("activity query failed");
                  }
                  if (failChildOnce && sqlText.includes("parent_conversation_id")) {
                    failChildOnce = false;
                    throw new Error("child query failed");
                  }
                  return stmt.all(...params);
                },
              };
            },
            close: () => realDb.close(),
          };
        },
        undefined,
        true,
      );
      try {
        expect(await flakyReader.activity()).toBe("running");
        failSchemaOnce = true;
        expect(await flakyReader.activity()).toBe("running");
        failActivityOnce = true;
        await expect(flakyReader.activity()).rejects.toThrow("activity query failed");
        failChildOnce = true;
        expect(await flakyReader.childProgress()).toBeNull();
        expect(await flakyReader.childProgress()).toHaveLength(1);
      } finally {
        flakyReader.close();
      }

      // Case 4: concurrent activity() throw + childProgress() sharing one opening handle never crash on closed DB,
      // and close() during an active statement defers closing until inUse drops to 0.
      let releaseShared!: () => void;
      const sharedGate = new Promise<void>((resolve) => {
        releaseShared = resolve;
      });
      let sharedOpens = 0;
      let sharedClosedCount = 0;
      let closeDuringQuery = false;
      let closedInsideAll = -1;
      const sharedReader = new NativeSessionActivityReader(
        root,
        "root-sess",
        "1.5.18",
        async (targetPath) => {
          sharedOpens += 1;
          const idx = sharedOpens;
          if (idx === 1) await sharedGate;
          const realDb = await openNativeExecutionDatabase(targetPath);
          return {
            prepare: (sqlText: string) => {
              const stmt = realDb.prepare(sqlText);
              return {
                all: (...params: unknown[]) => {
                  if (idx === 1 && sqlText.includes("not_fully_idle")) {
                    throw new Error("concurrent activity failure");
                  }
                  if (closeDuringQuery && sqlText.includes("not_fully_idle")) {
                    closeDuringQuery = false;
                    sharedReader.close();
                    closedInsideAll = sharedClosedCount;
                  }
                  return stmt.all(...params);
                },
              };
            },
            close: () => {
              sharedClosedCount += 1;
              realDb.close();
            },
          };
        },
        undefined,
        true,
      );
      try {
        const pAct = sharedReader.activity();
        const pChild = sharedReader.childProgress();
        releaseShared();
        const [actResult, childResult] = await Promise.allSettled([pAct, pChild]);
        expect(actResult.status).toBe("rejected");
        expect(childResult).toEqual({
          status: "fulfilled",
          value: [{ conversationId: "child-1", stepCount: 3, lastModifiedTime: "2026-12-31T00:00:01Z" }],
        });
        expect(sharedClosedCount).toBe(1);

        // Close mid-query keeps DB open until statement finishes, then closes in finally
        closeDuringQuery = true;
        expect(await sharedReader.activity()).toBe("running");
        expect(closedInsideAll).toBe(1);
        expect(sharedClosedCount).toBe(2);
      } finally {
        sharedReader.close();
      }

      // Case 5: atomic DB replacement mid-open closes stale handle and serves fresh inode cleanly.
      let releaseFirstInode!: () => void;
      const firstInodeGate = new Promise<void>((resolve) => {
        releaseFirstInode = resolve;
      });
      let firstOpenStarted!: () => void;
      const firstOpenEntered = new Promise<void>((resolve) => {
        firstOpenStarted = resolve;
      });
      let inodeOpens = 0;
      let staleClosed = 0;
      const inodeReader = new NativeSessionActivityReader(
        root,
        "root-sess",
        "1.5.18",
        async (targetPath) => {
          inodeOpens += 1;
          const openIdx = inodeOpens;
          if (openIdx === 1) {
            const staleDb = await openNativeExecutionDatabase(targetPath);
            firstOpenStarted();
            await firstInodeGate;
            return {
              prepare: (sqlText: string) => staleDb.prepare(sqlText),
              close: () => {
                staleClosed += 1;
                staleDb.close();
              },
            };
          }
          return openNativeExecutionDatabase(targetPath);
        },
        undefined,
        true,
      );
      try {
        const pFirst = inodeReader.activity();
        await firstOpenEntered;

        const staged = join(directory, "replaced-mid-open.db");
        const nextDb = new DatabaseSync(staged);
        try {
          nextDb.exec(
            "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,status TEXT,not_fully_idle INTEGER)",
          );
          nextDb.prepare("INSERT INTO conversation_summaries VALUES(?,?,?)")
            .run("root-sess", "CASCADE_RUN_STATUS_IDLE", 0);
        } finally {
          nextDb.close();
        }
        renameSync(staged, dbPath);

        const pSecond = inodeReader.activity();
        releaseFirstInode();
        const [firstStatus, secondStatus] = await Promise.all([pFirst, pSecond]);
        expect(firstStatus).toBe("idle");
        expect(secondStatus).toBe("idle");
        expect(staleClosed).toBe(1);
        const opensAfterRace = inodeOpens;
        expect(await inodeReader.activity()).toBe("idle");
        expect(inodeOpens).toBe(opensAfterRace);
      } finally {
        inodeReader.close();
      }
    },
  );
});
