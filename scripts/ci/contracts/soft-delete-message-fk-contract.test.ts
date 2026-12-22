import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  auditSoftDeleteMessageForeignKeys,
  INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST,
  RETIRED_SQLITE_FK_ALLOWLIST,
} from "./soft-delete-message-fk-contract"

const root = resolve(import.meta.dirname, "../../..")

describe("softDeleteMessage foreign-key exhaustive contract", () => {
  it("accounts for every Drizzle schema and migrated SQLite table referencing community_message.id with indexed cleanup", () => {
    const audit = auditSoftDeleteMessageForeignKeys(root)
    expect(audit.violations).toEqual([])
    expect(audit.schemaForeignKeys.map((fk) => fk.sqlTable)).toEqual([
      "community_bot_creation_request",
      "community_bot_task_event",
      "community_bot_trigger_request",
      "community_channel",
      "community_mention",
      "community_message_attachment",
      "community_message_mark",
      "community_message_page",
      "community_message_tag",
      "community_pin",
      "community_question_todo",
      "community_reaction",
      "community_server_setup_request",
    ])
    expect(audit.handledTables).toEqual(audit.schemaForeignKeys.map((fk) => fk.sqlTable))
    expect(Object.keys(INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST)).toEqual([])
    expect(Object.keys(RETIRED_SQLITE_FK_ALLOWLIST)).toEqual(["community_bot_approval_request"])
    expect(audit.migratedForeignKeys.every((fk) => fk.indexed)).toBe(true)
  })

  it("fails when a new schema table references communityMessage.id without cleanup in softDeleteMessage", () => {
    const audit = auditSoftDeleteMessageForeignKeys(root, {
      skipMigrations: true,
      schemaOverrides: [
        {
          file: "src/shared/src/db/community-schema.ts",
          source: `
            import { sqliteTable, text } from "drizzle-orm/sqlite-core"
            export const communityMessage = sqliteTable("community_message", { id: text("id").primaryKey() })
            export const communityFutureChild = sqliteTable("community_future_child", {
              id: text("id").primaryKey(),
              messageId: text("message_id").notNull().references(() => communityMessage.id, { onDelete: "cascade" }),
            })
          `,
        },
      ],
      messageDeleteSourceOverride: `
        import { communityMessage } from "../../community-schema"
        export async function softDeleteMessageAttempt(db: any) {
          await db.batch([db.update(communityMessage).set({ deletedAt: "now" })])
        }
      `,
    })
    expect(audit.violations).toEqual([
      expect.stringContaining('Unhandled FK table "community_future_child.message_id"'),
    ])
  })

  it("fails when db.delete(...) is declared but omitted from db.batch(...)", () => {
    const audit = auditSoftDeleteMessageForeignKeys(root, {
      skipMigrations: true,
      schemaOverrides: [
        {
          file: "src/shared/src/db/community-schema.ts",
          source: `
            import { sqliteTable, text } from "drizzle-orm/sqlite-core"
            export const communityMessage = sqliteTable("community_message", { id: text("id").primaryKey() })
            export const communityMessageTag = sqliteTable("community_message_tag", {
              messageId: text("message_id").notNull().references(() => communityMessage.id, { onDelete: "cascade" }),
            })
          `,
        },
      ],
      messageDeleteSourceOverride: `
        import { communityMessage, communityMessageTag } from "../../community-schema"
        export async function softDeleteMessageAttempt(db: any) {
          const unusedDeleteTags = db.delete(communityMessageTag)
          void unusedDeleteTags
          await db.batch([db.update(communityMessage).set({ deletedAt: "now" })])
        }
      `,
    })
    expect(audit.handledTables).toEqual([])
    expect(audit.violations).toEqual([
      expect.stringContaining('Unhandled FK table "community_message_tag.message_id"'),
    ])
  })

  it("rejects stale allowlist entries when a table is handled or removed", () => {
    const audit = auditSoftDeleteMessageForeignKeys(root, {
      skipMigrations: true,
      schemaOverrides: [
        {
          file: "src/shared/src/db/community-schema.ts",
          source: `
            import { sqliteTable, text } from "drizzle-orm/sqlite-core"
            export const communityMessage = sqliteTable("community_message", { id: text("id").primaryKey() })
            export const communityMessageTag = sqliteTable("community_message_tag", {
              messageId: text("message_id").notNull().references(() => communityMessage.id, { onDelete: "cascade" }),
            })
          `,
        },
      ],
      messageDeleteSourceOverride: `
        import { communityMessageTag } from "../../community-schema"
        export async function softDeleteMessageAttempt(db: any) {
          const deleteTags = db.delete(communityMessageTag)
          await db.batch([deleteTags])
        }
      `,
      intentionalAllowlist: {
        community_message_tag: "stale handled entry",
        community_ghost_table: "stale missing entry",
      },
    })
    expect(audit.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Stale INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST entry "community_message_tag"'),
        expect.stringContaining('Stale INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST entry "community_ghost_table"'),
      ]),
    )
  })
})
