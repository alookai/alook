import type { BatchItem } from "drizzle-orm/batch";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/db";
import { createBatchPlan, dedupNonEmptyIds, runChunkedBatchDynamic } from "../../src/db/batch";
import { mergeChannelPermissionOverride } from "../../src/db/queries/community/batch-reads";
import { user } from "../../src/db/schema";
import { seedUsers } from "../helpers/community-fixtures";
import { createMigratedDb } from "../helpers/migrated-db";

function fakeStmt<T>(value: T): BatchItem<"sqlite"> & PromiseLike<T> {
  const then: PromiseLike<T>["then"] = (onFulfilled, onRejected) =>
    Promise.resolve(value).then(onFulfilled, onRejected);
  return { then } as unknown as BatchItem<"sqlite"> & PromiseLike<T>;
}

describe("dedupNonEmptyIds", () => {
  it("deduplicates, removes empty strings, and handles undefined or empty input", () => {
    expect(dedupNonEmptyIds(undefined)).toEqual([]);
    expect(dedupNonEmptyIds([])).toEqual([]);
    expect(dedupNonEmptyIds(["", "a", "b", "", "a", "c", "b"])).toEqual(["a", "b", "c"]);
  });
});

describe("createBatchPlan", () => {
  it("handles empty plans without calling db.batch", async () => {
    const batch = vi.fn();
    const fakeDb = { batch } as unknown as Database;

    const plan = createBatchPlan();
    const skipped = plan.addIf(false, () => fakeStmt(["never"]), []);
    const skippedUndef = plan.addIf(false, () => fakeStmt(["never"]));
    const emptyChunks = plan.addChunks<string>([]);
    const skippedTuple = plan.addTupleIf(false, () => [fakeStmt([1]), fakeStmt([2])] as const);

    expect(plan.size).toBe(0);
    const res = await plan.execute(fakeDb);
    expect(batch).not.toHaveBeenCalled();
    expect(res.get(skipped)).toEqual([]);
    expect(res.get(skippedUndef)).toBeUndefined();
    expect(res.get(emptyChunks)).toEqual([]);
    expect(res.get(skippedTuple)).toBeUndefined();
  });

  it("awaits a single statement directly without invoking db.batch", async () => {
    const batch = vi.fn();
    const fakeDb = { batch } as unknown as Database;

    const plan = createBatchPlan();
    const slot = plan.add(fakeStmt([{ id: "only" }]));
    expect(plan.size).toBe(1);

    const res = await plan.execute(fakeDb);
    expect(batch).not.toHaveBeenCalled();
    expect(res.get(slot)).toEqual([{ id: "only" }]);
  });

  it("dispatches add, addIf, addChunks, addTuple, and addTupleIf in one native batch wave with typed reads", async () => {
    const s1 = fakeStmt(["a"]);
    const s2 = fakeStmt(["b"]);
    const c1 = fakeStmt([1, 2]);
    const c2 = fakeStmt([3]);
    const t1 = fakeStmt(["t1"]);
    const t2 = fakeStmt([42]);
    const ti1 = fakeStmt(["ti1"]);
    const ti2 = fakeStmt([true]);

    const batch = vi.fn(async (stmts: readonly BatchItem<"sqlite">[]) =>
      Promise.all(stmts as unknown as readonly PromiseLike<unknown>[]),
    );
    const fakeDb = { batch } as unknown as Database;

    const buildSkipped = vi.fn(() => fakeStmt(["skipped"]));
    const plan = createBatchPlan();
    const slot1 = plan.add(s1);
    const slot2 = plan.addIf(true, () => s2, []);
    const slotSkip = plan.addIf(false, buildSkipped, ["fallback"]);
    const slotSkipUndef = plan.addIf(false, buildSkipped);
    const chunkSlot = plan.addChunks([c1, c2]);
    const tupleSlot = plan.addTuple([t1, t2] as const);
    const tupleIfSlot = plan.addTupleIf(true, () => [ti1, ti2] as const);

    expect(buildSkipped).not.toHaveBeenCalled();
    expect(plan.size).toBe(8);

    const res = await plan.execute(fakeDb);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledWith([s1, s2, c1, c2, t1, t2, ti1, ti2]);
    expect(res.get(slot1)).toEqual(["a"]);
    expect(res.get(slot2)).toEqual(["b"]);
    expect(res.get(slotSkip)).toEqual(["fallback"]);
    expect(res.get(slotSkipUndef)).toBeUndefined();
    expect(res.get(chunkSlot)).toEqual([1, 2, 3]);
    expect(res.get(tupleSlot)).toEqual([["t1"], [42]]);
    expect(res.get(tupleIfSlot)).toEqual([["ti1"], [true]]);
  });

  it("executes real Drizzle queries against migrated SQLite in fallback mode", async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: false });
    try {
      await seedUsers(db, [
        { id: "u1", name: "Alice" },
        { id: "u2", name: "Bob" },
      ]);
      const plan = createBatchPlan();
      const first = plan.add(db.select({ id: user.id, name: user.name }).from(user).where(eq(user.id, "u1")));
      const second = plan.addIf(
        true,
        () => db.select({ id: user.id, name: user.name }).from(user).where(eq(user.id, "u2")),
        [],
      );
      const res = await plan.execute(db);
      expect(res.get(first)).toEqual([{ id: "u1", name: "Alice" }]);
      expect(res.get(second)).toEqual([{ id: "u2", name: "Bob" }]);
    } finally {
      sqlite.close();
    }
  });
});

describe("runChunkedBatchDynamic", () => {
  it("handles empty, single-chunk, multi-chunk, and custom chunk runners in order", async () => {
    const batch = vi.fn(async (stmts: readonly unknown[]) => Promise.all(stmts as readonly PromiseLike<unknown>[]));
    const fakeDb = { batch } as unknown as Database;
    expect(await runChunkedBatchDynamic(fakeDb, [])).toEqual([]);
    expect(batch).not.toHaveBeenCalled();
    expect(await runChunkedBatchDynamic(fakeDb, [fakeStmt(1), fakeStmt(2)], 2)).toEqual([1, 2]);
    expect(batch).toHaveBeenCalledTimes(1);
    const chunkSizes: number[] = [];
    const res = await runChunkedBatchDynamic(
      fakeDb,
      [fakeStmt("a"), fakeStmt("b"), fakeStmt("c"), fakeStmt("d"), fakeStmt("e")],
      2,
      async (slice) => {
        chunkSizes.push(slice.length);
        return Promise.all(slice as unknown as readonly PromiseLike<unknown>[]);
      },
    );
    expect(res).toEqual(["a", "b", "c", "d", "e"]);
    expect(chunkSizes).toEqual([2, 2, 1]);
  });
});

describe("mergeChannelPermissionOverride", () => {
  it("enforces strict perm_none > perm_read > poster precedence regardless of order", () => {
    expect(mergeChannelPermissionOverride(null, null)).toBeNull();
    expect(mergeChannelPermissionOverride(undefined, null)).toBeNull();
    expect(mergeChannelPermissionOverride(null, "poster")).toBe("poster");
    expect(mergeChannelPermissionOverride("poster", null)).toBe("poster");
    expect(mergeChannelPermissionOverride("poster", "perm_read")).toBe("perm_read");
    expect(mergeChannelPermissionOverride("perm_read", "poster")).toBe("perm_read");
    expect(mergeChannelPermissionOverride("perm_read", "perm_none")).toBe("perm_none");
    expect(mergeChannelPermissionOverride("perm_none", "perm_read")).toBe("perm_none");
    expect(mergeChannelPermissionOverride("poster", "perm_none")).toBe("perm_none");
    expect(mergeChannelPermissionOverride("perm_none", "poster")).toBe("perm_none");
  });
});
