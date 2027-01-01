import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  auditSoftDeleteBotForeignKeys,
  auditSoftDeleteMessageForeignKeys,
  INTENTIONAL_SOFT_DELETE_BOT_FK_ALLOWLIST,
  INTENTIONAL_SOFT_DELETE_BOT_NON_FK_ALLOWLIST,
  INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST,
  RETIRED_SQLITE_BOT_FK_ALLOWLIST,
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

describe("softDeleteBot user.id foreign-key exhaustive contract", () => {
  it("accounts for every Drizzle schema, migrated SQLite user.id FK, and non-FK actor column", () => {
    const audit = auditSoftDeleteBotForeignKeys(root)
    expect(audit.violations).toEqual([])
    expect(audit.handledColumns).toEqual([
      "community_agent_runner_key.agent_id",
      "community_bot_binding.user_id",
      "community_bot_channel_follow.bot_id",
      "community_bot_im_reply_ref.bot_user_id",
      "community_bot_private_inbox.bot_user_id",
      "community_bot_task_event.bot_id",
      "community_bot_webhook.bot_user_id",
      "community_channel_member.user_id",
      "community_friendship.addressee_id",
      "community_friendship.requester_id",
      "community_message_mark.user_id",
      "community_page_writer.user_id",
      "community_schedule_event.created_by_user_id",
      "community_server_member.user_id",
      "community_user_profile.user_id",
      "user.id",
    ])
    expect(Object.keys(RETIRED_SQLITE_BOT_FK_ALLOWLIST).sort()).toEqual([
      "community_bot_approval_request.bot_id",
      "community_bot_approval_request.requested_by_user_id",
      "community_bot_daily_activity.bot_id",
      "community_dm_pin.user_id",
      "product_analytics_event.actor_user_id",
    ])
    expect(Object.keys(INTENTIONAL_SOFT_DELETE_BOT_NON_FK_ALLOWLIST).sort()).toEqual([
      "account.accountId",
      "community_diagnostic_report.agent_id",
      "community_diagnostic_report.owner_user_id",
      "deviceCode.userId",
      "mobile_signin_handoff.user_id",
      "qr_signin_session.user_id",
    ])
    expect(Object.keys(INTENTIONAL_SOFT_DELETE_BOT_FK_ALLOWLIST).length).toBeGreaterThan(0)
    const handledSet = new Set(audit.handledColumns)
    const handledMigrated = audit.migratedForeignKeys.filter((fk) =>
      handledSet.has(`${fk.sqlTable}.${fk.column}`),
    )
    expect(handledMigrated.length).toBe(14)
    expect(handledMigrated.every((fk) => fk.indexed)).toBe(true)
  })

  it("fails when a new schema table references user.id without softDeleteBot cleanup or allowlist", () => {
    const audit = auditSoftDeleteBotForeignKeys(root, {
      skipMigrations: true,
      schemaOverrides: [
        {
          file: "src/shared/src/db/schema.ts",
          source: `
            import { sqliteTable, text } from "drizzle-orm/sqlite-core"
            export const user = sqliteTable("user", { id: text("id").primaryKey() })
            export const communityFutureBotState = sqliteTable("community_future_bot_state", {
              id: text("id").primaryKey(),
              botUserId: text("bot_user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
            })
          `,
        },
      ],
      botSourceOverrides: {
        "src/shared/src/db/queries/community/bot.ts": `
          import { user } from "../../schema"
          export async function softDeleteBot(db: any, botId: string, ownerId: string) {
            await db.batch([db.update(user).set({ deletedAt: "now" }).where(ownerBotWhere(botId, ownerId))])
          }
        `,
      },
      intentionalAllowlist: {},
    })
    expect(audit.violations).toEqual([
      expect.stringContaining('Unhandled FK column "community_future_bot_state.bot_user_id"'),
    ])
  })

  it("fails when a softDeleteBot helper builder drops a cleanup predicate or is omitted from db.batch", () => {
    const audit = auditSoftDeleteBotForeignKeys(root, {
      skipMigrations: true,
      schemaOverrides: [
        {
          file: "src/shared/src/db/schema.ts",
          source: `
            import { sqliteTable, text } from "drizzle-orm/sqlite-core"
            export const user = sqliteTable("user", { id: text("id").primaryKey() })
            export const communityFriendship = sqliteTable("community_friendship", {
              requesterId: text("requester_id").notNull().references(() => user.id, { onDelete: "cascade" }),
              addresseeId: text("addressee_id").notNull().references(() => user.id, { onDelete: "cascade" }),
            })
          `,
        },
      ],
      botSourceOverrides: {
        "src/shared/src/db/queries/community/bot.ts": `
          import { user } from "../../schema"
          import { buildSoftDeleteBotFriendshipStatements } from "./bot-remote"
          export async function softDeleteBot(db: any, botId: string, ownerId: string) {
            const ownerScopedIds = selectOwnerScopedBotIds(db, botId, ownerId)
            await db.batch([
              db.update(user).set({ deletedAt: "now" }).where(ownerBotWhere(botId, ownerId)),
              ...buildSoftDeleteBotFriendshipStatements(db, ownerScopedIds),
            ])
          }
        `,
        "src/shared/src/db/queries/community/bot-remote.ts": `
          import { communityFriendship } from "../../schema"
          export function buildSoftDeleteBotFriendshipStatements(db: any, ownerScopedIds: any) {
            return [
              db.delete(communityFriendship).where(eq(communityFriendship.requesterId, ownerScopedIds)),
            ]
          }
        `,
      },
      intentionalAllowlist: {},
    })
    expect(audit.handledColumns).toEqual(["community_friendship.requester_id", "user.id"])
    expect(audit.violations).toEqual([
      expect.stringContaining('Unhandled FK column "community_friendship.addressee_id"'),
    ])
  })

  it("rejects stale bot FK, retired SQLite, and non-FK allowlist entries", () => {
    const audit = auditSoftDeleteBotForeignKeys(root, {
      skipMigrations: true,
      schemaOverrides: [
        {
          file: "src/shared/src/db/schema.ts",
          source: `
            import { sqliteTable, text } from "drizzle-orm/sqlite-core"
            export const user = sqliteTable("user", { id: text("id").primaryKey() })
            export const communityBotBinding = sqliteTable("community_bot_binding", {
              userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
            })
          `,
        },
      ],
      botSourceOverrides: {
        "src/shared/src/db/queries/community/bot.ts": `
          import { user, communityBotBinding } from "../../schema"
          export async function softDeleteBot(db: any, botId: string, ownerId: string) {
            const ownerScopedIds = selectOwnerScopedBotIds(db, botId, ownerId)
            await db.batch([
              db.update(user).set({ deletedAt: "now" }).where(ownerBotWhere(botId, ownerId)),
              db.delete(communityBotBinding).where(inArray(communityBotBinding.userId, ownerScopedIds)),
            ])
          }
        `,
      },
      intentionalAllowlist: {
        "community_bot_binding.user_id": "stale handled entry",
        "community_ghost.user_id": "stale removed entry",
        "community_empty.user_id": "   ",
      },
    })
    expect(audit.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Stale INTENTIONAL_SOFT_DELETE_BOT_FK_ALLOWLIST entry "community_bot_binding.user_id"'),
        expect.stringContaining('Stale INTENTIONAL_SOFT_DELETE_BOT_FK_ALLOWLIST entry "community_ghost.user_id"'),
        expect.stringContaining('Allowlist entry "community_empty.user_id" must include a non-empty rationale'),
      ]),
    )
  })

  it("rejects unaudited non-FK actor columns and stale retired/non-FK allowlists against migrated SQLite", () => {
    const audit = auditSoftDeleteBotForeignKeys(root, {
      nonFkAllowlist: {
        "account.accountId": "ok",
        "community_agent_runner_key.agent_id": "stale handled non-FK",
        "community_ghost.agent_id": "stale missing non-FK",
      },
      retiredSqliteAllowlist: {
        ...RETIRED_SQLITE_BOT_FK_ALLOWLIST,
        "community_ghost_retired.user_id": "stale retired entry",
        "community_bot_binding.user_id": "present in drizzle schema",
      },
    })
    expect(audit.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Unhandled non-FK actor column "community_diagnostic_report.agent_id"'),
        expect.stringContaining(
          'Stale INTENTIONAL_SOFT_DELETE_BOT_NON_FK_ALLOWLIST entry "community_agent_runner_key.agent_id"',
        ),
        expect.stringContaining('Stale INTENTIONAL_SOFT_DELETE_BOT_NON_FK_ALLOWLIST entry "community_ghost.agent_id"'),
        expect.stringContaining('Stale RETIRED_SQLITE_BOT_FK_ALLOWLIST entry "community_ghost_retired.user_id"'),
        expect.stringContaining('Stale RETIRED_SQLITE_BOT_FK_ALLOWLIST entry "community_bot_binding.user_id"'),
      ]),
    )
  })

  it("tracks arrow-function statement builders and local const statements in softDeleteBot", () => {
    const audit = auditSoftDeleteBotForeignKeys(root, {
      skipMigrations: true,
      schemaOverrides: [
        {
          file: "src/shared/src/db/schema.ts",
          source: `
            import { sqliteTable, text } from "drizzle-orm/sqlite-core"
            export const user = sqliteTable("user", { id: text("id").primaryKey() })
            export const communityBotFollow = sqliteTable("community_bot_follow", {
              botId: text("bot_id").notNull().references(() => user.id, { onDelete: "cascade" }),
            })
            export const communityBotPref = sqliteTable("community_bot_pref", {
              userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
            })
          `,
        },
      ],
      botSourceOverrides: {
        "src/shared/src/db/queries/community/bot.ts": `
          import { user, communityBotPref } from "../../schema"
          import { buildArrowCleanup } from "./bot-arrow"
          export async function softDeleteBot(db: any, botId: string, ownerId: string) {
            const ownerScopedIds = selectOwnerScopedBotIds(db, botId, ownerId)
            const deletePref = db.delete(communityBotPref).where(inArray(communityBotPref.userId, ownerScopedIds))
            await db.batch([
              db.update(user).set({ deletedAt: "now" }).where(ownerBotWhere(botId, ownerId)),
              deletePref,
              ...buildArrowCleanup(db, ownerScopedIds),
            ])
          }
        `,
        "src/shared/src/db/queries/community/bot-arrow.ts": `
          import { communityBotFollow } from "../../schema"
          export const buildArrowCleanup = (db: any, scopedIds: any) => [
            db.delete(communityBotFollow).where(inArray(communityBotFollow.botId, scopedIds)),
          ]
        `,
      },
      intentionalAllowlist: {},
    })
    expect(audit.violations).toEqual([])
    expect(audit.handledColumns).toEqual([
      "community_bot_follow.bot_id",
      "community_bot_pref.user_id",
      "user.id",
    ])
  })
})
