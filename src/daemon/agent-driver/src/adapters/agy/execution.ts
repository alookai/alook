import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvCaseInsensitive } from "../../internal/utils.js";

type Row = { idx: number; data: string; has_children: number };
type SqliteStatementDb = { prepare(sql: string): { all(...params: unknown[]): unknown[] }; close(): void };
type Sqlite = { DatabaseSync: new(path: string, options: { readOnly: boolean }) => SqliteStatementDb };
type Checkpoint = { index: number; executionId: string | null; lastStepIndex: number };
type NativeExecutionOutcome = "success" | "interrupted" | "failed";
type NativeExecutionTerminal = { readonly outcome: NativeExecutionOutcome; readonly errorMessage?: string };
type Execution = { executionId: string; reason: number; hasError: boolean; errorMessage?: string; lastStepIndex: number };

const MAX_NATIVE_ERROR_BYTES = 4_096;
const MAX_NATIVE_ERROR_CHARS = 1_000;

type AgySemver = readonly [number, number, number];
type AgyUsageProfile = {
  readonly inputIncludesCache: boolean;
  readonly outputIncludesReasoning: boolean;
};
export type NativeChildConversationProgress = {
  readonly conversationId: string;
  readonly stepCount: number;
  readonly lastModifiedTime: string;
};

export const MIN_AGY_VERSION: AgySemver = [1, 5, 1];
export const DEFAULT_AGY_APP_DATA_DIR = "antigravity-cli";
const MAX_CHILD_PROGRESS_ROWS = 64;
const NATIVE_SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;

let cachedClientInfo: { readonly name: string; readonly title: string; readonly version: string } | undefined;

export function resolveAlookClientInfo(): { readonly name: string; readonly title: string; readonly version: string } {
  if (cachedClientInfo) return cachedClientInfo;
  let version = "1";
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 5; depth += 1) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
        if (typeof pkg.name === "string" && pkg.name.startsWith("@alook/") && typeof pkg.version === "string" && pkg.version.trim()) {
          version = pkg.version.trim();
          break;
        }
      } catch {}
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {}
  cachedClientInfo = { name: "alook-agent-driver", title: "Alook", version };
  return cachedClientInfo;
}

export function parseAgyVersion(version: string): AgySemver | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return [major, minor, patch];
}

function compareSemver(a: AgySemver, b: AgySemver): number {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return 0;
}

export function isAgyVersionAtLeast(
  version: string,
  min: AgySemver,
  maxMajorExclusive?: number,
): boolean {
  const parsed = parseAgyVersion(version);
  if (!parsed) return false;
  if (maxMajorExclusive !== undefined && parsed[0] >= maxMajorExclusive) return false;
  return compareSemver(parsed, min) >= 0;
}

const CANONICAL_AGY_USAGE_PROFILE: AgyUsageProfile = {
  inputIncludesCache: false,
  outputIncludesReasoning: true,
};

function nonNegativeSafeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function optionalUsageField(value: unknown): unknown {
  return value === null ? undefined : value;
}

function sumOptionalMetrics(first: unknown, second: unknown): number | null {
  const present = [optionalUsageField(first), optionalUsageField(second)]
    .filter((value) => value !== undefined);
  if (present.length === 0) return null;
  let total = 0;
  for (const value of present) {
    const count = nonNegativeSafeInt(value);
    if (count === null || !Number.isSafeInteger(total + count)) return null;
    total += count;
  }
  return total;
}

export function resolveAgyUsageProfile(
  usage: Readonly<Record<string, unknown>>,
): AgyUsageProfile {
  const input = nonNegativeSafeInt(usage.inputTokens);
  const output = nonNegativeSafeInt(usage.outputTokens);
  const total = nonNegativeSafeInt(usage.totalTokens);
  if (input === null || output === null || total === null) {
    return CANONICAL_AGY_USAGE_PROFILE;
  }
  const cache = sumOptionalMetrics(usage.cachedReadTokens, usage.cachedWriteTokens);
  const thought = nonNegativeSafeInt(optionalUsageField(usage.thoughtTokens));
  const cacheTotal = cache ?? 0;
  const thoughtTotal = thought ?? 0;

  if (input + cacheTotal + output === total) {
    return CANONICAL_AGY_USAGE_PROFILE;
  }
  if (
    cache !== null
    && cache <= input
    && thought !== null
    && input + output + thoughtTotal === total
  ) {
    return { inputIncludesCache: true, outputIncludesReasoning: false };
  }
  if (cache !== null && cache <= input && cacheTotal > 0 && input + output === total) {
    return { inputIncludesCache: true, outputIncludesReasoning: true };
  }
  if (thought !== null && thoughtTotal > 0 && input + cacheTotal + output + thoughtTotal === total) {
    return { inputIncludesCache: false, outputIncludesReasoning: false };
  }
  return CANONICAL_AGY_USAGE_PROFILE;
}

function readConversationSummaryColumns(db: SqliteStatementDb): Set<string> {
  const rows = db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: unknown }>;
  const columns = new Set<string>();
  for (const row of rows) {
    if (typeof row?.name === "string") columns.add(row.name);
  }
  return columns;
}

export function agyConfiguredGeminiDir(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return readEnvCaseInsensitive(env, "GEMINI_HOME")
    || readEnvCaseInsensitive(env, "AGY_GEMINI_DIR")
    || readEnvCaseInsensitive(env, "GEMINI_DIR");
}

export function agyStateHome(env: NodeJS.ProcessEnv, cwd: string, homeOverride?: string): string {
  const home = homeOverride
    || readEnvCaseInsensitive(env, "HOME")
    || readEnvCaseInsensitive(env, "USERPROFILE")
    || homedir();
  const configured = agyConfiguredGeminiDir(env);
  return resolve(cwd, configured?.replace(/^~(?=[/\\]|$)/, home) || join(home, ".gemini"));
}

export function agyAppDataDir(env: Readonly<Record<string, string | undefined>>): string {
  return readEnvCaseInsensitive(env, "AGY_APP_DATA_DIR") || DEFAULT_AGY_APP_DATA_DIR;
}

export function agyAppDataRoot(home: string, appDataDir = DEFAULT_AGY_APP_DATA_DIR): string {
  const normalized = appDataDir.trim() || DEFAULT_AGY_APP_DATA_DIR;
  return join(home, normalized);
}

function utf8PrefixSlice(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (bytes.length <= maxBytes) return bytes;
  let leadIndex = maxBytes - 1;
  let steps = 0;
  while (leadIndex > 0 && steps < 3 && (bytes[leadIndex]! & 0xc0) === 0x80) {
    leadIndex -= 1;
    steps += 1;
  }
  const lead = bytes[leadIndex]!;
  const expectedLen = (lead & 0x80) === 0
    ? 1
    : (lead & 0xe0) === 0xc0
      ? 2
      : (lead & 0xf0) === 0xe0
        ? 3
        : (lead & 0xf8) === 0xf0
          ? 4
          : 0;
  if (expectedLen > 0 && leadIndex + expectedLen <= maxBytes) {
    return bytes.subarray(0, maxBytes);
  }
  return bytes.subarray(0, leadIndex);
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function decodeNativeExecutionError(bytes: Uint8Array | undefined): string | undefined {
  if (!bytes || bytes.length === 0) return undefined;
  const slice = utf8PrefixSlice(bytes, MAX_NATIVE_ERROR_BYTES);
  if (slice.length === 0) return undefined;
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(slice);
  } catch {
    return undefined;
  }
  if (hasControlChar(decoded)) return undefined;
  const normalized = decoded.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.length > MAX_NATIVE_ERROR_CHARS
    ? normalized.slice(0, MAX_NATIVE_ERROR_CHARS)
    : normalized;
}

export function parseNativeExecution(data: Uint8Array): Execution {
  if (data.length > 1024 * 1024) throw new Error("Native execution record too large");
  let offset = 0;
  const fields = new Map<number, bigint | Uint8Array>();
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (offset >= data.length) throw new Error("Truncated native execution record");
      const byte = data[offset++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    throw new Error("Invalid native execution varint");
  };
  while (offset < data.length) {
    const tag = varint();
    const number = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (!number || number > 536870911) throw new Error("Invalid native execution field");
    if (wire === 0) fields.set(number, varint());
    else if (wire === 2) {
      const length = Number(varint());
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > data.length) throw new Error("Invalid native execution length");
      fields.set(number, data.subarray(offset, offset + length));
      offset += length;
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
      if (offset > data.length) throw new Error("Truncated native execution scalar");
    } else throw new Error("Unsupported native execution field");
  }
  const reason = fields.get(1);
  const identity = fields.get(9);
  const error = fields.get(12);
  const executionId = identity instanceof Uint8Array ? new TextDecoder("utf-8", { fatal: true }).decode(identity) : "";
  if (typeof reason !== "bigint" || reason < 1n || reason > 11n || !/^[a-zA-Z0-9_-]{1,100}$/.test(executionId)) throw new Error("Native execution terminal identity unavailable");
  if (error !== undefined && !(error instanceof Uint8Array)) throw new Error("Invalid native execution error");
  const lastStep = fields.get(3) ?? 0n;
  if (typeof lastStep !== "bigint" || lastStep > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid native execution step index");
  const hasError = error instanceof Uint8Array && error.length > 0;
  const errorMessage = hasError ? decodeNativeExecutionError(error) : undefined;
  return {
    executionId,
    reason: Number(reason),
    lastStepIndex: Number(lastStep),
    hasError,
    ...(errorMessage ? { errorMessage } : {}),
  };
}

export class NativeExecutionReader {
  private readonly path: string;
  constructor(
    home: string,
    sessionId: string,
    private readonly readRows = queryExecutionRows,
    private readonly continuations = false,
    appDataDir = DEFAULT_AGY_APP_DATA_DIR,
  ) {
    if (!NATIVE_SESSION_ID_PATTERN.test(sessionId)) throw new Error("Invalid native execution session identity");
    this.path = join(agyAppDataRoot(home, appDataDir), "conversations", `${sessionId}.db`);
  }
  async checkpoint(): Promise<Checkpoint> {
    const rows = await this.readRows(this.path);
    if (rows.length > 1) throw new Error("Ambiguous native execution checkpoint");
    if (!rows.length) return { index: -1, executionId: null, lastStepIndex: -1 };
    const row = this.validate(rows[0]);
    const execution = parseNativeExecution(Buffer.from(row.data, "hex"));
    return { index: row.idx, executionId: execution.executionId, lastStepIndex: execution.lastStepIndex };
  }
  async terminal(checkpoint: Checkpoint): Promise<NativeExecutionTerminal> {
    const max = this.continuations ? 32 : 1;
    const rows = await this.readRows(this.path, checkpoint.index, checkpoint.lastStepIndex, undefined, max + 1);
    if (!rows.length || rows.length > max) throw new Error("Native execution terminal unavailable or ambiguous");
    let lastStep = checkpoint.lastStepIndex;
    const identities = new Set([checkpoint.executionId]);
    let outcome: NativeExecutionOutcome = "success";
    let errorMessage: string | undefined;
    for (let index = 0; index < rows.length; index++) {
      const row = this.validate(rows[index]);
      const execution = parseNativeExecution(Buffer.from(row.data, "hex"));
      if (row.has_children !== 0) throw new Error("Native executor subtrajectory ownership cannot be verified");
      if (row.idx !== checkpoint.index + index + 1 || identities.has(execution.executionId) || this.continuations && execution.lastStepIndex <= lastStep) throw new Error("Native execution terminal does not belong to the new root");
      identities.add(execution.executionId);
      lastStep = execution.lastStepIndex;
      if (execution.hasError || (execution.reason !== 2 && execution.reason !== 4)) {
        outcome = "failed";
        if (execution.errorMessage) errorMessage = execution.errorMessage;
      } else if (execution.reason === 2 && outcome !== "failed") outcome = "interrupted";
    }
    return outcome === "failed" && errorMessage ? { outcome, errorMessage } : { outcome };
  }
  private validate(row: Row): Row {
    if (!Number.isSafeInteger(row.idx) || row.idx < 0 || !/^(?:[a-f0-9]{2})+$/i.test(row.data) || row.data.length > 2 * 1024 * 1024) throw new Error("Invalid native execution row");
    return row;
  }
}

export function createSqliteLoader(importer: () => Promise<Sqlite>): () => Promise<Sqlite> {
  let cached: Promise<Sqlite> | undefined;
  return () => {
    if (!cached) {
      const promise = importer().catch((err) => {
        if (cached === promise) cached = undefined;
        throw err;
      });
      cached = promise;
    }
    return cached;
  };
}

const loadDefaultSqlite = createSqliteLoader(() => {
  const module = "node:sqlite";
  return import(module) as Promise<Sqlite>;
});

export async function openNativeExecutionDatabase(
  path: string,
  loadBuiltin: () => Promise<Sqlite> = loadDefaultSqlite,
): Promise<SqliteStatementDb> {
  let sqlite: Sqlite;
  try { sqlite = await loadBuiltin(); }
  catch (cause) {
    throw new Error("Built-in node:sqlite is unavailable (requires Node.js >= 22.12)", { cause });
  }
  return new sqlite.DatabaseSync(path, { readOnly: true });
}

export async function queryExecutionRows(path: string, after?: number, afterStep = -1, openDatabase = openNativeExecutionDatabase, maxRows = 2): Promise<Row[]> {
  if ((after !== undefined && (!Number.isSafeInteger(after) || after < -1)) || !Number.isSafeInteger(afterStep) || afterStep < -1) throw new Error("Invalid native execution cursor");
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 33) throw new Error("Invalid native execution read limit");
  const query = `SELECT idx,hex(substr(data,1,1048577)) AS data,${after === undefined ? "(SELECT EXISTS(SELECT 1 FROM steps WHERE idx<0 AND has_subtrajectory=1))" : `(SELECT EXISTS(SELECT 1 FROM steps WHERE idx>${afterStep} AND has_subtrajectory=1))`} AS has_children FROM executor_metadata ${after === undefined ? "ORDER BY idx DESC LIMIT 1" : `WHERE idx>${after} ORDER BY idx LIMIT ${maxRows}`}`;
  const db = await openDatabase(path);
  try { return db.prepare(query).all() as Row[]; } finally { db.close(); }
}

export function hasNativeSessionDatabase(
  home: string,
  sessionId: string,
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): boolean {
  if (!NATIVE_SESSION_ID_PATTERN.test(sessionId)) return false;
  return existsSync(join(agyAppDataRoot(home, appDataDir), "conversations", `${sessionId}.db`));
}

export async function readNativeSessionWorkspaces(
  home: string,
  sessionId: string,
  openDatabase = openNativeExecutionDatabase,
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): Promise<readonly string[] | null> {
  if (!NATIVE_SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error("Invalid native session identity");
  }
  const summaryDbPath = join(agyAppDataRoot(home, appDataDir), "conversation_summaries.db");
  let db: SqliteStatementDb;
  try { db = await openDatabase(summaryDbPath); }
  catch { return null; }
  try {
    const columns = readConversationSummaryColumns(db);
    if (!columns.has("conversation_id") || !columns.has("workspace_uris")) return null;
    const rows = db.prepare(
      "SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
    ).all(sessionId) as Array<{ workspace_uris?: unknown }>;
    const raw = rows[0]?.workspace_uris;
    if (typeof raw !== "string" || !raw.trim()) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const workspaces = parsed
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim());
    return workspaces.length > 0 ? workspaces : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

const ACTIVITY_SELECT_SQL =
  "SELECT status,not_fully_idle FROM conversation_summaries WHERE conversation_id = ? LIMIT 1";
const CHILD_PROGRESS_SELECT_SQL =
  "SELECT conversation_id,step_count,last_modified_time FROM conversation_summaries"
  + ` WHERE parent_conversation_id = ? ORDER BY last_modified_time DESC LIMIT ${MAX_CHILD_PROGRESS_ROWS}`;

function hasActivityColumns(columns: ReadonlySet<string>): boolean {
  return columns.has("conversation_id") && columns.has("status") && columns.has("not_fully_idle");
}

function hasChildProgressColumns(columns: ReadonlySet<string>): boolean {
  return columns.has("conversation_id")
    && columns.has("parent_conversation_id")
    && columns.has("step_count")
    && columns.has("last_modified_time");
}

interface CachedActivityConnection {
  db: SqliteStatementDb;
  dev: number;
  ino: number;
  schemaVersion: number | null;
  columns: Set<string>;
  schemaVersionStmt: { all(...params: unknown[]): unknown[] };
  activityStmt?: { all(...params: unknown[]): unknown[] };
  childStmt?: { all(...params: unknown[]): unknown[] };
}

export class NativeSessionActivityReader {
  private readonly path: string;
  private cached: CachedActivityConnection | undefined;
  private opening: Promise<CachedActivityConnection> | undefined;
  private generation = 0;
  constructor(
    home: string,
    private readonly sessionId: string,
    private readonly version: string,
    private readonly openDatabase = openNativeExecutionDatabase,
    appDataDir = DEFAULT_AGY_APP_DATA_DIR,
    private readonly persistent = false,
  ) {
    if (!NATIVE_SESSION_ID_PATTERN.test(sessionId)) throw new Error("Invalid native activity session identity");
    this.path = join(agyAppDataRoot(home, appDataDir), "conversation_summaries.db");
  }

  close(): void {
    this.generation += 1;
    this.opening = undefined;
    const current = this.cached;
    this.cached = undefined;
    if (!current) return;
    try { current.db.close(); } catch {}
  }

  private usePersistentCache(): boolean {
    return this.persistent && process.platform !== "win32";
  }

  private async acquireCachedConnection(): Promise<CachedActivityConnection> {
    let st: { dev: number; ino: number };
    try {
      st = statSync(this.path);
    } catch (error) {
      this.close();
      throw error;
    }
    if (this.cached && this.cached.dev === st.dev && this.cached.ino === st.ino) {
      try {
        const verRows = this.cached.schemaVersionStmt.all() as Array<{ schema_version?: unknown }>;
        const ver = typeof verRows[0]?.schema_version === "number" ? verRows[0].schema_version : null;
        if (ver !== this.cached.schemaVersion) {
          this.cached.columns = readConversationSummaryColumns(this.cached.db);
          this.cached.schemaVersion = ver;
          this.cached.activityStmt = undefined;
          this.cached.childStmt = undefined;
        }
        return this.cached;
      } catch {
        this.close();
      }
    }
    if (this.opening) {
      return this.opening;
    }
    if (this.cached) {
      const superseded = this.cached;
      this.cached = undefined;
      try { superseded.db.close(); } catch {}
    }
    const startGen = this.generation;
    const pending = (async (): Promise<CachedActivityConnection> => {
      const db = await this.openDatabase(this.path);
      if (this.generation !== startGen) {
        try { db.close(); } catch {}
        throw new Error("NativeSessionActivityReader closed during open");
      }
      try {
        const schemaVersionStmt = db.prepare("PRAGMA schema_version");
        const verRows = schemaVersionStmt.all() as Array<{ schema_version?: unknown }>;
        const schemaVersion = typeof verRows[0]?.schema_version === "number" ? verRows[0].schema_version : null;
        const columns = readConversationSummaryColumns(db);
        const conn: CachedActivityConnection = {
          db,
          dev: st.dev,
          ino: st.ino,
          schemaVersion,
          columns,
          schemaVersionStmt,
        };
        this.cached = conn;
        return conn;
      } catch (error) {
        try { db.close(); } catch {}
        throw error;
      }
    })();
    this.opening = pending;
    try {
      return await pending;
    } finally {
      if (this.opening === pending) this.opening = undefined;
    }
  }

  private parseActivityRows(rows: unknown[]): "running" | "idle" | "unknown" {
    const row = rows[0] as { status?: unknown; not_fully_idle?: unknown } | undefined;
    if (!row || (row.not_fully_idle !== 0 && row.not_fully_idle !== 1)) return "unknown";
    if (row.status === "CASCADE_RUN_STATUS_RUNNING") return "running";
    return row.status === "CASCADE_RUN_STATUS_IDLE" ? row.not_fully_idle ? "running" : "idle" : "unknown";
  }

  private parseChildProgressRows(
    rows: Array<{ conversation_id?: unknown; step_count?: unknown; last_modified_time?: unknown }>,
  ): readonly NativeChildConversationProgress[] {
    const children: NativeChildConversationProgress[] = [];
    for (const row of rows) {
      if (typeof row?.conversation_id !== "string" || !row.conversation_id) continue;
      const stepCount = typeof row.step_count === "number"
        && Number.isSafeInteger(row.step_count)
        && row.step_count >= 0
        ? row.step_count
        : 0;
      const lastModifiedTime = typeof row.last_modified_time === "string"
        ? row.last_modified_time
        : typeof row.last_modified_time === "number" && Number.isFinite(row.last_modified_time)
          ? String(row.last_modified_time)
          : "";
      children.push({
        conversationId: row.conversation_id,
        stepCount,
        lastModifiedTime,
      });
    }
    return children;
  }

  private queryActivityFromConnection(conn: CachedActivityConnection): "running" | "idle" | "unknown" {
    if (!hasActivityColumns(conn.columns)) return "unknown";
    conn.activityStmt ??= conn.db.prepare(ACTIVITY_SELECT_SQL);
    return this.parseActivityRows(conn.activityStmt.all(this.sessionId));
  }

  private queryChildProgressFromConnection(
    conn: CachedActivityConnection,
  ): readonly NativeChildConversationProgress[] | null {
    if (!hasChildProgressColumns(conn.columns)) return null;
    conn.childStmt ??= conn.db.prepare(CHILD_PROGRESS_SELECT_SQL);
    const rows = conn.childStmt.all(this.sessionId) as Array<{
      conversation_id?: unknown;
      step_count?: unknown;
      last_modified_time?: unknown;
    }>;
    return this.parseChildProgressRows(rows);
  }

  async activity(): Promise<"running" | "idle" | "unknown"> {
    if (!isAgyVersionAtLeast(this.version, [1, 5, 16], 2)) return "unknown";
    if (this.usePersistentCache()) {
      const conn = await this.acquireCachedConnection();
      try {
        return this.queryActivityFromConnection(conn);
      } catch (error) {
        if (this.cached === conn) this.close();
        throw error;
      }
    }
    const db = await this.openDatabase(this.path);
    try {
      const columns = readConversationSummaryColumns(db);
      if (!hasActivityColumns(columns)) return "unknown";
      return this.parseActivityRows(db.prepare(ACTIVITY_SELECT_SQL).all(this.sessionId));
    } finally { db.close(); }
  }

  async childProgress(): Promise<readonly NativeChildConversationProgress[] | null> {
    if (!isAgyVersionAtLeast(this.version, [1, 5, 16], 2)) return null;
    if (this.usePersistentCache()) {
      let conn: CachedActivityConnection;
      try { conn = await this.acquireCachedConnection(); }
      catch { return null; }
      try {
        return this.queryChildProgressFromConnection(conn);
      } catch {
        if (this.cached === conn) this.close();
        return null;
      }
    }
    let db: SqliteStatementDb;
    try { db = await this.openDatabase(this.path); }
    catch { return null; }
    try {
      const columns = readConversationSummaryColumns(db);
      if (!hasChildProgressColumns(columns)) return null;
      const rows = db.prepare(CHILD_PROGRESS_SELECT_SQL).all(this.sessionId) as Array<{
        conversation_id?: unknown;
        step_count?: unknown;
        last_modified_time?: unknown;
      }>;
      return this.parseChildProgressRows(rows);
    } catch {
      return null;
    } finally {
      db.close();
    }
  }
}
