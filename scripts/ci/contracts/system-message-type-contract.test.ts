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

  it("rejects bare SQL !=, <>, =, IS, IS NOT, multi-value IN/NOT IN, and tagged sql interpolations outside SQL SSOT", () => {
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
            const e = sql\`m.type IS 'system'\`
            const f = sql\`m.type IS NOT 'system'\`
            const g = sql\`m.type IN ('system', 'other', 'legacy')\`
            const h = sql\`m.type NOT IN ('other', 'system', 'legacy')\`
            const i = sql\`COALESCE(\${col}, 'default') != \${"system"}\`
            const j = sql\`m.type NOT IN (\${"system"}, \${"thread_created"})\`
            return [a, b, c, d, e, f, g, h, i, j]
          }
        `,
      },
    ])
    expect(violations.map((v) => v.rule)).toEqual(Array(10).fill("sql-system-type"))
  })

  it("rejects bare TS ===/!==, switch/case, reversed Drizzle eq/ne, nested/prefixed message owners, and array.includes", () => {
    const violations = scanSystemMessageTypeContracts(root, [
      {
        file: "src/api/src/services/leak.ts",
        source: `
          import { eq, ne, notInArray } from "drizzle-orm"
          export function badTs(
            message: { type: string },
            channelMessage: { type: string },
            channelMessageRow: { type: string },
            channel: { lastMessage: { type: string } },
            msgType: string,
            table: any,
          ) {
            const a = message.type === "system"
            const b = msgType !== "system"
            const c = ne(table.type, "system")
            const d = notInArray(table.type, ["system", "thread_created"])
            const e = ["system", "thread_created"].includes(message.type)
            const f = channelMessage.type === "system"
            const g = channel.lastMessage.type === "system"
            const h = ne("system", table.type)
            const i = eq("system", table.type)
            let j = false
            switch (message.type) {
              case "system":
                j = true
                break
            }
            const k = channelMessageRow.type === "system"
            return [a, b, c, d, e, f, g, h, i, j, k]
          }
        `,
      },
    ])
    expect(violations.map((v) => v.rule)).toEqual(Array(11).fill("ts-system-type"))
  })

  it("allows SSOT definitions, wire creation literals, type unions, and genuine non-message owners", () => {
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
          const TYPES = sql.raw("'system', 'thread_created'")
          export function isNotSystemMessageSql(column: SQLWrapper) {
            return sql\`COALESCE(\${column}, 'default') NOT IN (\${TYPES})\`
          }
        `,
      },
      {
        file: "src/api/src/services/ok.ts",
        source: `
          export type SenderType = "human" | "agent" | "system"
          export function createSystemPayload(
            theme: string,
            sender: { type: string },
            channel: { type: string },
            event: { type: string },
          ) {
            const isAutoTheme = theme === "system"
            const isSystemSender = sender.type === "system"
            const isSystemChannel = channel.type === "system"
            const isSystemEvent = event.type === "system"
            let switched = false
            switch (channel.type) {
              case "system":
                switched = true
                break
            }
            return { type: "system" as const, isAutoTheme, isSystemSender, isSystemChannel, isSystemEvent, switched }
          }
        `,
      },
    ])
    expect(violations).toEqual([])
  })
})
