import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  scanSystemMessageTypeContracts,
  SYSTEM_MESSAGE_SQL_SSOT_FILE,
  SYSTEM_MESSAGE_TS_SSOT_FILE,
} from "./system-message-type-contract"

const root = resolve(import.meta.dirname, "../../..")

describe("system message type SSOT contract", () => {
  it("reports zero bare or hardcoded system message type checks outside the SSOT files", () => {
    const violations = scanSystemMessageTypeContracts(root)
    expect(violations).toEqual([])
  })

  it("rejects bare SQL != 'system', <> 'system', = 'system', and hardcoded NOT IN ('system', 'thread_created') outside SQL SSOT", () => {
    const violations = scanSystemMessageTypeContracts(root, [
      {
        file: "src/shared/src/db/queries/community/leak.ts",
        source: `
          import { sql } from "drizzle-orm"
          export function badSql(col: any) {
            const a = sql\`COALESCE(\${col}, 'default') != 'system'\`
            const b = sql\`COALESCE(m.type, 'default') <> 'system'\`
            const c = sql\`m.type = 'system'\`
            const d = sql\`COALESCE(m.type, 'default') NOT IN ('system', 'thread_created')\`
            return [a, b, c, d]
          }
        `,
      },
    ])
    expect(violations.map((v) => v.rule)).toEqual([
      "sql-system-type",
      "sql-system-type",
      "sql-system-type",
      "sql-system-type",
    ])
  })

  it("rejects bare TS === 'system', !== 'system', Drizzle ne/eq/notInArray, and array.includes outside TS SSOT", () => {
    const violations = scanSystemMessageTypeContracts(root, [
      {
        file: "src/api/src/services/leak.ts",
        source: `
          import { ne, notInArray } from "drizzle-orm"
          export function badTs(message: { type: string }, msgType: string, table: any) {
            const a = message.type === "system"
            const b = msgType !== "system"
            const c = ne(table.type, "system")
            const d = notInArray(table.type, ["system", "thread_created"])
            const e = ["system", "thread_created"].includes(message.type)
            return [a, b, c, d, e]
          }
        `,
      },
    ])
    expect(violations.map((v) => v.rule)).toEqual([
      "ts-system-type",
      "ts-system-type",
      "ts-system-type",
      "ts-system-type",
      "ts-system-type",
    ])
  })

  it("allows SSOT definitions, wire creation literals, type unions, and non-message expressions", () => {
    const violations = scanSystemMessageTypeContracts(root, [
      {
        file: SYSTEM_MESSAGE_TS_SSOT_FILE,
        source: `
          export const NON_CHAT_SYSTEM_MESSAGE_TYPES = ["system", "thread_created"] as const
          export function isSystemMessageType(type: string | null | undefined) {
            return type === "system" || type === "thread_created"
          }
        `,
      },
      {
        file: SYSTEM_MESSAGE_SQL_SSOT_FILE,
        source: `
          import { sql, type SQLWrapper } from "drizzle-orm"
          export function isNotSystemMessageSql(column: SQLWrapper) {
            return sql\`COALESCE(\${column}, 'default') NOT IN ('system', 'thread_created')\`
          }
        `,
      },
      {
        file: "src/api/src/services/ok.ts",
        source: `
          export type SenderType = "human" | "agent" | "system"
          export function createSystemPayload(theme: string, sender: { type: string }) {
            const isAutoTheme = theme === "system"
            const isSystemSender = sender.type === "system"
            return { type: "system" as const, isAutoTheme, isSystemSender }
          }
        `,
      },
    ])
    expect(violations).toEqual([])
  })
})
