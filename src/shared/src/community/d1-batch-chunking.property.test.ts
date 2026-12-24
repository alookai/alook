import * as fc from "fast-check"
import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import type { BatchItem } from "drizzle-orm/batch"
import { sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import {
  chunkAgentEventEntries,
  commitStatusGroups,
  PRIVATE_INBOX_PUSH_BATCH_MAX_BYTES,
  PRIVATE_INBOX_PUSH_BATCH_MAX_COMMANDS,
  STATUS_COMMIT_MAX_STATEMENTS,
} from "./bot-private-inbox-dispatch"
import type { HostCommand } from "./cli-contract"
import { utf8ByteLength } from "./schedule"
import type { Database } from "../db"
import { jsonTextSet } from "../db/queries/json-set"
import { makeRuntimeConfig } from "../runtime-config"

const SEED = 20261224

type AgentEventCommand = Extract<HostCommand, { type: "agent:event" }>

function makeEntry(id: number, prompt: string): { id: number; command: AgentEventCommand } {
  return {
    id,
    command: {
      type: "agent:event",
      agentId: `bot_${id % 5}`,
      launchId: `launch_${id}`,
      prompt,
      config: makeRuntimeConfig({
        runtime: "codex-cli",
        model: { kind: "named", name: "gpt-5" },
        agentName: "Bot",
        agentHandle: "@Bot#0001",
      }),
    },
  }
}

describe("D1 batch chunking, atomic pairing, and jsonTextSet 100-bind cap property invariants", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeAll(() => {
    sqlite = new Sqlite(":memory:")
    db = drizzle(sqlite) as unknown as Database
  })

  afterAll(() => {
    sqlite.close()
  })

  it("chunkAgentEventEntries preserves exact order and caps every chunk to <=64 commands and <=512 KiB", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.array(
            fc.oneof(
              fc.integer({ min: 1, max: 120 }).map((n) => "a".repeat(n)),
              fc.integer({ min: 5_000, max: 60_000 }).map((n) => "中".repeat(Math.floor(n / 3))),
              fc.constant("x".repeat(200_000)),
            ),
            { minLength: 0, maxLength: 20 },
          ),
          fc.array(
            fc.oneof(
              fc.integer({ min: 1, max: 120 }).map((n) => "a".repeat(n)),
              fc.integer({ min: 20_000, max: 80_000 }).map((n) => "中".repeat(Math.floor(n / 3))),
            ),
            { minLength: 65, maxLength: 140 },
          ),
        ),
        (prompts) => {
          const entries = prompts.map((p, i) => makeEntry(i, p))
          const chunks = chunkAgentEventEntries(entries)

          // Lossless ordered preservation
          const flattened = chunks.flat()
          expect(flattened.map((e) => e.id)).toEqual(entries.map((e) => e.id))

          for (const chunk of chunks) {
            expect(chunk.length).toBeGreaterThanOrEqual(1)
            expect(chunk.length).toBeLessThanOrEqual(PRIVATE_INBOX_PUSH_BATCH_MAX_COMMANDS)
            if (chunk.length > 1) {
              const payloadBytes =
                32 +
                chunk.reduce((sum, entry) => sum + utf8ByteLength(JSON.stringify(entry.command)) + 2, 0)
              expect(payloadBytes).toBeLessThanOrEqual(PRIVATE_INBOX_PUSH_BATCH_MAX_BYTES)
            }
          }
        },
      ),
      { seed: SEED, numRuns: 45 },
    )
  })

  it("commitStatusGroups caps every D1 batch at <=50 statements and NEVER splits an atomic (runUpdate, inboxUpdate) pair", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.array(
            fc.constantFrom("single" as const, "atomic_pair" as const),
            { minLength: 0, maxLength: 15 },
          ),
          fc.array(
            fc.constantFrom("single" as const, "atomic_pair" as const),
            { minLength: 35, maxLength: 110 },
          ),
        ),
        async (kinds) => {
          type TaggedStmt = BatchItem<"sqlite"> & {
            __groupId: number
            __role: "run" | "inbox" | "single"
          }
          const groups: TaggedStmt[][] = kinds.map((kind, idx) =>
            kind === "atomic_pair"
              ? [
                  { __groupId: idx, __role: "run" } as TaggedStmt,
                  { __groupId: idx, __role: "inbox" } as TaggedStmt,
                ]
              : [{ __groupId: idx, __role: "single" } as TaggedStmt],
          )

          const committedBatches: TaggedStmt[][] = []
          const fakeDb = {
            batch: vi.fn(async (stmts: readonly TaggedStmt[]) => {
              committedBatches.push([...stmts])
              return stmts.map(() => [])
            }),
          } as unknown as Database

          // Ensure single-statement batches also go through fakeDb.batch by wrapping PromiseLike
          const runnableGroups = groups.map((group) =>
            group.map((stmt) =>
              Object.assign(stmt, {
                then: (resolve: (val: unknown) => void) => {
                  committedBatches.push([stmt])
                  resolve([])
                },
              }),
            ),
          )

          await commitStatusGroups(fakeDb, runnableGroups)

          // Every batch respects the 50-statement D1 cap
          for (const batch of committedBatches) {
            expect(batch.length).toBeGreaterThanOrEqual(1)
            expect(batch.length).toBeLessThanOrEqual(STATUS_COMMIT_MAX_STATEMENTS)
          }

          // Exact ordered preservation of all statements
          const expectedFlat = groups.flat()
          const actualFlat = committedBatches.flat()
          expect(actualFlat).toEqual(expectedFlat)

          // Atomicity: every (runUpdate, inboxUpdate) pair lands adjacently in the SAME batch!
          const batchIndexByPair = new Map<number, { runBatch: number; runPos: number; inboxBatch: number; inboxPos: number }>()
          committedBatches.forEach((batch, bIdx) => {
            batch.forEach((stmt, pos) => {
              if (stmt.__role === "run") {
                const entry = batchIndexByPair.get(stmt.__groupId) ?? { runBatch: -1, runPos: -1, inboxBatch: -1, inboxPos: -1 }
                entry.runBatch = bIdx
                entry.runPos = pos
                batchIndexByPair.set(stmt.__groupId, entry)
              } else if (stmt.__role === "inbox") {
                const entry = batchIndexByPair.get(stmt.__groupId) ?? { runBatch: -1, runPos: -1, inboxBatch: -1, inboxPos: -1 }
                entry.inboxBatch = bIdx
                entry.inboxPos = pos
                batchIndexByPair.set(stmt.__groupId, entry)
              }
            })
          })
          for (const [, loc] of batchIndexByPair) {
            expect(loc.runBatch).toBeGreaterThanOrEqual(0)
            expect(loc.runBatch).toBe(loc.inboxBatch)
            expect(loc.inboxPos).toBe(loc.runPos + 1)
          }
        },
      ),
      { seed: SEED, numRuns: 45 },
    )
  })

  it("jsonTextSet always uses exactly 1 SQL bind parameter (well below D1's 100-bind cap) and round-trips arbitrary string sets in SQLite", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 0, maxLength: 40 }), { minLength: 0, maxLength: 250 }),
        (values) => {
          const query = jsonTextSet(db, values)
          const built = query.toSQL()
          // Strictly 1 bind regardless of whether values has 0, 100, or 250 elements
          expect(built.params).toHaveLength(1)
          expect(built.params.length).toBeLessThan(100)

          const rows = sqlite
            .prepare(built.sql)
            .all(...built.params) as Array<{ value: string }>
          expect(rows.map((r) => r.value)).toEqual(values)
          // Also verify SQL subquery composition works cleanly
          const sub = db
            .select({ n: sql<number>`COUNT(*)` })
            .from(query.as("s"))
            .toSQL()
          expect(sub.params).toHaveLength(1)
        },
      ),
      { seed: SEED, numRuns: 45 },
    )
  })
})
