import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import type { Database } from ".";

type SqliteInspectClient = {
  batch?: unknown;
  pragma?: unknown;
  prepare?: (sql: string) => { reader?: boolean; columns?: () => Array<{ name: string }> };
};

function getInspectClient(db: Database): SqliteInspectClient | undefined {
  return (db as unknown as { $client?: SqliteInspectClient }).$client;
}

function supportsNativeBatch(db: Database): boolean {
  if (typeof db.batch !== "function") return false;
  const client = getInspectClient(db);
  return !client || typeof client.batch === "function";
}

// D1 `db.batch()` maps rows by bare SQL column name, so duplicate SELECT column names collide.
// Verify via SQLite's own `stmt.columns()` on non-D1 fallback drivers (zero prod D1 overhead).
function assertUniqueBatchSelectColumns(db: Database, statements: readonly BatchItem<"sqlite">[]): void {
  const client = getInspectClient(db);
  if (typeof client?.prepare !== "function" || typeof client?.pragma !== "function") return;
  for (const statement of statements) {
    const toSQL = (statement as unknown as { toSQL?: () => { sql: string } }).toSQL;
    if (typeof toSQL !== "function") continue;
    const sqlText = toSQL.call(statement).sql;
    const prepared = client.prepare(sqlText);
    if (!prepared?.reader || typeof prepared.columns !== "function") continue;
    const seen = new Set<string>();
    for (const col of prepared.columns()) {
      if (seen.has(col.name)) {
        throw new Error(`Duplicate SQL output column "${col.name}" in batched SELECT (breaks Cloudflare D1 db.batch() object mapping). Alias colliding joined columns with sql\`...\`.as("..."). SQL: ${sqlText}`);
      }
      seen.add(col.name);
    }
  }
}

export async function runBatch<U extends BatchItem<"sqlite">, T extends readonly [U, ...U[]]>(
  db: Database,
  statements: T,
): Promise<BatchResponse<T>> {
  if (statements.length === 1) return [await statements[0]] as unknown as BatchResponse<T>;
  if (supportsNativeBatch(db)) return db.batch(statements);
  assertUniqueBatchSelectColumns(db, statements);
  return (await Promise.all(statements as unknown as readonly PromiseLike<unknown>[])) as unknown as BatchResponse<T>;
}

export async function runBatchDynamic(db: Database, statements: readonly BatchItem<"sqlite">[]): Promise<unknown[]> {
  if (statements.length === 0) return [];
  if (statements.length === 1) return [await statements[0]];
  if (supportsNativeBatch(db)) return db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  assertUniqueBatchSelectColumns(db, statements);
  const results: unknown[] = [];
  for (const statement of statements as unknown as readonly PromiseLike<unknown>[]) results.push(await statement);
  return results;
}

export async function runChunkedBatchDynamic(
  db: Database,
  statements: readonly BatchItem<"sqlite">[],
  chunkSize = 50,
  runChunk?: (slice: readonly BatchItem<"sqlite">[]) => Promise<unknown[]>,
): Promise<unknown[]> {
  if (statements.length === 0) return [];
  const exec = runChunk ?? ((slice) => runBatchDynamic(db, slice));
  if (statements.length <= chunkSize) return exec(statements);
  const out: unknown[] = [];
  for (let start = 0; start < statements.length; start += chunkSize) {
    out.push(...(await exec(statements.slice(start, start + chunkSize))));
  }
  return out;
}

/**
 * Atomic transactional batch for write pipelines. Runs D1 duplicate-column
 * safety checks on local SQLite drivers while preserving sqlite.transaction
 * atomicity via `db.batch(...)`.
 */
export async function runAtomicBatch(db: Database, statements: readonly BatchItem<"sqlite">[]): Promise<unknown[]> {
  if (statements.length === 0) return [];
  if (!supportsNativeBatch(db)) assertUniqueBatchSelectColumns(db, statements);
  if (typeof db.batch === "function") {
    return db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]) as unknown as Promise<unknown[]>;
  }
  const results: unknown[] = [];
  for (const statement of statements as unknown as readonly PromiseLike<unknown>[]) results.push(await statement);
  return results;
}

export function dedupNonEmptyIds(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  return [...new Set(ids.filter((id) => id.length > 0))];
}

type BatchQuery<T> = BatchItem<"sqlite"> & PromiseLike<T>;

type BatchSlot<T> = (results: readonly unknown[]) => T;

type TupleResults<T extends readonly BatchItem<"sqlite">[]> = {
  -readonly [K in keyof T]: T[K] extends PromiseLike<infer R> ? R : unknown;
};

export interface BatchPlanResults {
  get<T>(slot: BatchSlot<T>): T;
}

export interface BatchPlan {
  readonly size: number;
  add<T>(statement: BatchQuery<T>): BatchSlot<T>;
  addIf<T>(condition: boolean, build: () => BatchQuery<T>, fallback: T): BatchSlot<T>;
  addIf<T>(condition: boolean, build: () => BatchQuery<T>): BatchSlot<T | undefined>;
  addChunks<T>(statements: readonly BatchQuery<T[]>[]): BatchSlot<T[]>;
  addTuple<const T extends readonly BatchItem<"sqlite">[]>(statements: T): BatchSlot<TupleResults<T>>;
  addTupleIf<const T extends readonly BatchItem<"sqlite">[]>(
    condition: boolean,
    build: () => T,
  ): BatchSlot<TupleResults<T> | undefined>;
  execute(db: Database): Promise<BatchPlanResults>;
}

export function createBatchPlan(): BatchPlan {
  const statements: BatchItem<"sqlite">[] = [];
  const plan: BatchPlan = {
    get size() {
      return statements.length;
    },
    add<T>(statement: BatchQuery<T>): BatchSlot<T> {
      const idx = statements.length;
      statements.push(statement);
      return (results) => results[idx] as T;
    },
    addIf<T>(condition: boolean, build: () => BatchQuery<T>, fallback?: T): BatchSlot<T | undefined> {
      if (!condition) return () => fallback;
      return plan.add(build());
    },
    addChunks<T>(chunkStatements: readonly BatchQuery<T[]>[]): BatchSlot<T[]> {
      if (chunkStatements.length === 0) return () => [];
      const start = statements.length;
      statements.push(...chunkStatements);
      const end = statements.length;
      return (results) => (results.slice(start, end) as T[][]).flat();
    },
    addTuple<const T extends readonly BatchItem<"sqlite">[]>(tupleStatements: T): BatchSlot<TupleResults<T>> {
      const start = statements.length;
      statements.push(...tupleStatements);
      const end = statements.length;
      return (results) => results.slice(start, end) as unknown as TupleResults<T>;
    },
    addTupleIf<const T extends readonly BatchItem<"sqlite">[]>(
      condition: boolean,
      build: () => T,
    ): BatchSlot<TupleResults<T> | undefined> {
      if (!condition) return () => undefined;
      return plan.addTuple(build());
    },
    async execute(db: Database): Promise<BatchPlanResults> {
      const results = await runBatchDynamic(db, statements);
      return { get: (slot) => slot(results) };
    },
  };
  return plan;
}
