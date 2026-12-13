import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import type { Database } from ".";

function supportsNativeBatch(db: Database): boolean {
  if (typeof db.batch !== "function") return false;
  const client = (db as unknown as { $client?: { batch?: unknown } }).$client;
  return !client || typeof client.batch === "function";
}

/**
 * Execute multiple Drizzle read statements in a single Cloudflare D1 `batch()`
 * RPC when supported, falling back to `Promise.all` for minimal mock DBs.
 */
export async function runBatch<
  U extends BatchItem<"sqlite">,
  T extends readonly [U, ...U[]],
>(db: Database, statements: T): Promise<BatchResponse<T>> {
  if (statements.length === 1) {
    return [await statements[0]] as unknown as BatchResponse<T>;
  }
  if (supportsNativeBatch(db)) {
    return db.batch(statements);
  }
  return (await Promise.all(
    statements as unknown as readonly PromiseLike<unknown>[],
  )) as unknown as BatchResponse<T>;
}

/**
 * Dynamic-length variant of `runBatch` for optional statement lists assembled
 * at runtime. Returns `[]` with zero I/O when empty.
 */
export async function runBatchDynamic(
  db: Database,
  statements: readonly BatchItem<"sqlite">[],
): Promise<unknown[]> {
  if (statements.length === 0) return [];
  if (statements.length === 1) return [await statements[0]];
  if (supportsNativeBatch(db)) {
    return db.batch(
      statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
    );
  }
  return Promise.all(statements as unknown as readonly PromiseLike<unknown>[]);
}
