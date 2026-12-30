import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  scanDeprecatedColumnViolations,
  type DeprecatedColumnEntry,
} from "./d1-deprecated-column-contract"

const root = resolve(import.meta.dirname, "../../..")
const manifest = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../fixtures/d1-deprecated-columns.json"), "utf8"),
) as DeprecatedColumnEntry[]

const botBindingEntry = manifest.find(
  (entry) => entry.table === "community_bot_binding" && entry.column === "instruction",
)!

const serverOfficialEntry = manifest.find(
  (entry) => entry.table === "community_server" && entry.column === "official",
)!

describe("D1 deprecated column contract", () => {
  it("reports zero violations across the live repository under the active manifest", () => {
    const violations = scanDeprecatedColumnViolations(root, manifest)
    expect(violations).toEqual([])
  })

  it("enforces zero-refs mode with empty allowedWriteFiles for retired deprecated columns", () => {
    expect(botBindingEntry.mode).toBe("zero-refs")
    expect(botBindingEntry.allowedWriteFiles).toEqual([])
    expect(serverOfficialEntry.mode).toBe("zero-refs")
    expect(serverOfficialEntry.allowedWriteFiles).toEqual([])
    expect(serverOfficialEntry.replacement).toBe("community_server.badge")
  })

  it("Rule A1: rejects direct, aliased, namespace, aliasedTable, element-access, and destructured reads even in allowedWriteFiles", () => {
    const violations = scanDeprecatedColumnViolations(root, [botBindingEntry], [
      {
        file: "src/shared/src/db/queries/community/bot.ts",
        source: `
          import { aliasedTable } from "drizzle-orm"
          import { communityBotBinding as binding } from "../../community-machine-schema"
          import * as schema from "../../community-machine-schema"

          const aliased = aliasedTable(binding, "b_alias")
          const { instruction: destructuredBio } = binding

          export function badReads(db: any) {
            const a = db.select({ bio: binding.instruction }).from(binding)
            const b = db.select({ bio: schema.communityBotBinding.instruction }).from(schema.communityBotBinding)
            const c = db.select({ bio: aliased.instruction }).from(aliased)
            const d = binding["instruction"]
            return [a, b, c, d, destructuredBio]
          }
        `,
      },
    ])

    expect(violations.map((v) => v.rule)).toEqual(["A1", "A1", "A1", "A1", "A1"])
  })

  it("Rule A2: rejects Drizzle .set()/.values()/.onConflictDoUpdate() writes (including shorthand, spread, and split builder) outside allowedWriteFiles", () => {
    const violations = scanDeprecatedColumnViolations(root, [botBindingEntry], [
      {
        file: "src/shared/src/db/queries/community/other.ts",
        source: `
          import { communityBotBinding as b } from "../../community-machine-schema"

          export function badWrites(db: any, instruction: string) {
            db.update(b).set({ instruction: "literal" })
            db.update(b).set({ instruction })
            db.insert(b).values({ userId: "u1", instruction: "insert" })
            db.insert(b).values([{ userId: "u2", instruction: "batch" }])
            db.insert(b).values({ userId: "u3" }).onConflictDoUpdate({
              target: b.userId,
              set: { instruction: "upsert" },
            })
            const patch = { instruction: "spread" }
            db.update(b).set({ ...patch })
            const query = db.update(b)
            query.set({ instruction: "split" })
            const set: Record<string, unknown> = {}
            set.instruction = "shorthand-upsert"
            db.insert(b).values({ userId: "u4" }).onConflictDoUpdate({ target: b.userId, set })
          }
        `,
      },
    ])

    expect(violations).toHaveLength(8)
    expect(violations.every((v) => v.rule === "A2")).toBe(true)
  })

  it("Rule A2: allows mirror writes inside allowedWriteFiles in write-mirror-only mode, and rejects them in zero-refs mode", () => {
    const mirrorSource = {
      file: "src/shared/src/db/queries/community/bot.ts",
      source: `
        import { communityBotBinding } from "../../community-machine-schema"
        export function writeMirror(db: any, bio: string) {
          return db.update(communityBotBinding).set({ instruction: bio })
        }
      `,
    }
    const writeMirrorEntry: DeprecatedColumnEntry = {
      ...botBindingEntry,
      mode: "write-mirror-only",
      allowedWriteFiles: ["src/shared/src/db/queries/community/bot.ts"],
    }

    expect(scanDeprecatedColumnViolations(root, [writeMirrorEntry], [mirrorSource])).toEqual([])

    const zeroRefsViolations = scanDeprecatedColumnViolations(
      root,
      [botBindingEntry],
      [mirrorSource],
    )
    expect(zeroRefsViolations).toHaveLength(1)
    expect(zeroRefsViolations[0]?.rule).toBe("A2")
  })

  it("Rule B: rejects raw SQL reads/writes of deprecated columns and distinguishes write-only mirror SQL", () => {
    const violations = scanDeprecatedColumnViolations(root, [botBindingEntry], [
      {
        file: "src/web/src/lib/bad-sql.ts",
        source: `
          import { sql } from "drizzle-orm"
          export function badSql(db: any, d1: any) {
            const q1 = sql\`SELECT instruction FROM community_bot_binding WHERE user_id = \${"u1"}\`
            const q2 = sql\`SELECT b.instruction FROM community_bot_binding AS b\`
            const q3 = d1.prepare("SELECT community_bot_binding.instruction FROM community_bot_binding")
            const q4 = d1.prepare("UPDATE community_bot_binding SET instruction = ? WHERE user_id = ?")
            const q5 = d1.prepare("SELECT INSTRUCTION FROM COMMUNITY_BOT_BINDING")
            return [q1, q2, q3, q4, q5]
          }
        `,
      },
    ])

    expect(violations).toHaveLength(5)
    expect(violations.every((v) => v.rule === "B")).toBe(true)

    const writeMirrorEntry: DeprecatedColumnEntry = {
      ...botBindingEntry,
      mode: "write-mirror-only",
      allowedWriteFiles: ["src/shared/src/db/queries/community/bot.ts"],
    }
    const mirrorSqlSource = [
      {
        file: "src/shared/src/db/queries/community/bot.ts",
        source: `
          export function mirrorSql(d1: any) {
            const ok = d1.prepare("UPDATE community_bot_binding SET instruction = ? WHERE user_id = ?")
            const badWhere = d1.prepare("UPDATE community_bot_binding SET runtime = ? WHERE instruction = ?")
            const badReturning = d1.prepare("UPDATE community_bot_binding SET instruction = ? RETURNING instruction")
            return [ok, badWhere, badReturning]
          }
        `,
      },
    ]
    const allowedFileViolations = scanDeprecatedColumnViolations(root, [writeMirrorEntry], mirrorSqlSource)
    expect(allowedFileViolations).toHaveLength(2)
    expect(allowedFileViolations.every((v) => v.rule === "B")).toBe(true)

    const zeroRefsSqlViolations = scanDeprecatedColumnViolations(root, [botBindingEntry], mirrorSqlSource)
    expect(zeroRefsSqlViolations).toHaveLength(3)
    expect(zeroRefsSqlViolations.every((v) => v.rule === "B")).toBe(true)
  })

  it("Rule C: produces zero false positives on homonyms like communityBotWebhook.instruction, DTOs, and joined tables", () => {
    const violations = scanDeprecatedColumnViolations(root, [botBindingEntry], [
      {
        file: "src/shared/src/db/queries/community/webhook.ts",
        source: `
          import { sql } from "drizzle-orm"
          import { communityBotWebhook, communityUserProfile } from "../../community-machine-schema"

          export interface BotDto {
            instruction: string
          }

          export function safeCode(db: any, d1: any, runtimeConfig: { instruction: string }) {
            const fromWebhook = db.select({ instruction: communityBotWebhook.instruction }).from(communityBotWebhook)
            const fromProfile = db.select({ instruction: communityUserProfile.aboutMe }).from(communityUserProfile)
            const writeWebhook = db.update(communityBotWebhook).set({ instruction: runtimeConfig.instruction })
            const joinedSql = d1.prepare(
              "SELECT w.instruction FROM community_bot_webhook w JOIN community_bot_binding b ON b.user_id = w.bot_id",
            )
            const regexCheck = /instruction/.exec("community_bot_binding instruction")
            return [fromWebhook, fromProfile, writeWebhook, joinedSql, regexCheck, sql\`SELECT 1 FROM community_bot_binding\`]
          }
        `,
      },
    ])

    expect(violations).toEqual([])
  })

  it("Rule B: resolves indirect SQL constants and string concatenations passed to .prepare/.exec/sql.raw", () => {
    const violations = scanDeprecatedColumnViolations(root, [botBindingEntry], [
      {
        file: "src/ws-do/src/ws-durable/provider-telemetry-persistence.ts",
        source: `
          import { sql } from "drizzle-orm"
          const COL = "instruction"
          const READ_SQL = \`SELECT \${COL} FROM other_table; SELECT \${COL} FROM community_bot_binding\`
          const EXEC_SQL = ["UPDATE community_bot_binding", "SET instruction = ?"].join(" ")
          const RAW_SQL = \`SELECT b.instruction FROM community_bot_binding b\`

          export function indirectSql(d1: any, dyn: string) {
            return [
              d1.prepare(READ_SQL),
              d1.exec(EXEC_SQL),
              sql.raw(RAW_SQL),
              sql\`SELECT \${COL} FROM community_bot_binding\`,
              d1.prepare("SELECT" + dyn + "instruction FROM community_bot_binding"),
              d1.prepare(["SELECT", dyn, "instruction FROM community_bot_binding"].join("")),
            ]
          }
        `,
      },
    ])

    expect(violations).toHaveLength(6)
    expect(violations.every((v) => v.rule === "B")).toBe(true)
  })
})
