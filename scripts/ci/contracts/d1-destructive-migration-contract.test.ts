import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  auditDestructiveMigrations,
  discoverLatestReleaseTag,
  parseDestructiveMigrationOps,
  type CodeSnapshot,
} from "./d1-destructive-migration-contract"

const root = resolve(import.meta.dirname, "../../..")

const CLEAN_COMMUNITY_SCHEMA = `
import { sqliteTable, text } from "drizzle-orm/sqlite-core"

export const communityServer = sqliteTable("community_server", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  badge: text("badge"),
})
`

const LEGACY_COMMUNITY_SCHEMA_WITH_OFFICIAL = `
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"

export const communityServer = sqliteTable("community_server", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  official: integer("official", { mode: "boolean" }).notNull().default(false),
  badge: text("badge"),
})
`

describe("D1 destructive migration vs latest live release tag contract", () => {
  it("discovers a valid live vYY.M.* release tag and passes with zero violations on HEAD", () => {
    const latestTag = discoverLatestReleaseTag(root)
    expect(latestTag).toMatch(/^v\d+\.\d+\.\d+$/)

    const audit = auditDestructiveMigrations(root)
    expect(audit.latestTag).toBe(latestTag)
    expect(audit.violations).toEqual([])
  })

  it("fails closed when no live vYY.M.* release tag is available", () => {
    const audit = auditDestructiveMigrations(root, { latestTag: null })
    expect(audit.violations).toHaveLength(1)
    expect(audit.violations[0]?.kind).toBe("missing-release-tag")
  })

  it("parses DROP COLUMN, RENAME COLUMN, DROP TABLE, and RENAME TABLE with comments and quoted identifiers", () => {
    const ops = parseDestructiveMigrationOps("src/web/migrations/0999_test.sql", `
      -- leading comment with ALTER TABLE ignored DROP COLUMN nope;
      /* block comment
         DROP TABLE should_not_match;
      */
      ALTER TABLE "community_server" DROP COLUMN "official";
      ALTER TABLE \`community_server\` DROP legacy_flag;
      ALTER TABLE [community_bot_binding] RENAME COLUMN [instruction] TO [bio];
      DROP TABLE IF EXISTS "community_legacy_audit";
      ALTER TABLE main."community_old_queue" RENAME TO "community_new_queue";
      -- SQLite in-place table rebuild must not be misclassified as dropping the rebuilt table:
      CREATE TABLE community_rebuilt_new (id TEXT PRIMARY KEY);
      DROP TABLE community_rebuilt;
      ALTER TABLE community_rebuilt_new RENAME TO community_rebuilt;
    `)

    expect(ops).toEqual([
      {
        kind: "drop_column",
        migrationFile: "src/web/migrations/0999_test.sql",
        table: "community_server",
        column: "official",
      },
      {
        kind: "drop_column",
        migrationFile: "src/web/migrations/0999_test.sql",
        table: "community_server",
        column: "legacy_flag",
      },
      {
        kind: "rename_column",
        migrationFile: "src/web/migrations/0999_test.sql",
        table: "community_bot_binding",
        column: "instruction",
        newColumn: "bio",
      },
      {
        kind: "drop_table",
        migrationFile: "src/web/migrations/0999_test.sql",
        table: "community_legacy_audit",
      },
      {
        kind: "rename_table",
        migrationFile: "src/web/migrations/0999_test.sql",
        table: "community_old_queue",
        newTable: "community_new_queue",
      },
    ])
  })

  it("0187 regression (RED->GREEN): rejects DROP COLUMN when latest tag *-schema.ts still declares it", () => {
    const migration0187 = [
      {
        file: "src/web/migrations/0187_drop_community_server_official.sql",
        sql: "ALTER TABLE community_server DROP COLUMN official;",
      },
    ]
    const headClean: CodeSnapshot = {
      ref: "HEAD",
      schemaFiles: [{ file: "src/shared/src/db/community-schema.ts", source: CLEAN_COMMUNITY_SCHEMA }],
      sourceFiles: [],
    }
    const tagWithSchemaCol: CodeSnapshot = {
      ref: "v26.12.2901",
      schemaFiles: [{ file: "src/shared/src/db/community-schema.ts", source: LEGACY_COMMUNITY_SCHEMA_WITH_OFFICIAL }],
      sourceFiles: [],
    }

    // RED: HEAD removed `official`, but live release tag v26.12.2901 still has it in Drizzle schema.
    const red = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: migration0187,
      latestTagSnapshotOverride: tagWithSchemaCol,
      headSnapshotOverride: headClean,
    })
    expect(red.violations).toEqual([
      expect.objectContaining({
        kind: "schema-column-still-defined",
        targetRef: "v26.12.2901",
        migrationFile: "src/web/migrations/0187_drop_community_server_official.sql",
        file: "src/shared/src/db/community-schema.ts",
        line: 7,
        target: "community_server.official",
      }),
    ])

    // GREEN: both live release tag and HEAD removed `official` from schema and queries.
    const green = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2902",
      migrationsOverride: migration0187,
      latestTagSnapshotOverride: { ...headClean, ref: "v26.12.2902" },
      headSnapshotOverride: headClean,
    })
    expect(green.violations).toEqual([])
  })

  it("rejects DROP COLUMN when latest release tag schema removed it but a query or raw SQL still references it", () => {
    const migration = [
      {
        file: "src/web/migrations/0187_drop_community_server_official.sql",
        sql: "ALTER TABLE community_server DROP COLUMN official;",
      },
    ]
    const headClean: CodeSnapshot = {
      ref: "HEAD",
      schemaFiles: [{ file: "src/shared/src/db/community-schema.ts", source: CLEAN_COMMUNITY_SCHEMA }],
      sourceFiles: [],
    }
    const tagWithQueryAndRawSql: CodeSnapshot = {
      ref: "v26.12.2901",
      schemaFiles: [{ file: "src/shared/src/db/community-schema.ts", source: CLEAN_COMMUNITY_SCHEMA }],
      sourceFiles: [
        {
          file: "src/shared/src/db/queries/community/server.ts",
          source: `
            import { communityServer } from "../../community-schema"
            export function readOfficial(db: any, d1: any) {
              const a = db.select({ official: communityServer.official }).from(communityServer)
              const b = d1.prepare("SELECT official FROM community_server WHERE id = ?")
              return [a, b]
            }
          `,
        },
      ],
    }

    const audit = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: migration,
      latestTagSnapshotOverride: tagWithQueryAndRawSql,
      headSnapshotOverride: headClean,
    })
    expect(audit.violations).toHaveLength(2)
    expect(audit.violations.every((v) => v.kind === "query-or-sql-column-reference")).toBe(true)
    expect(audit.violations.every((v) => v.targetRef === "v26.12.2901")).toBe(true)
  })

  it("rejects RENAME COLUMN, DROP TABLE, and RENAME TABLE when HEAD or latest tag still uses them", () => {
    const schemaWithLegacy = `
      import { sqliteTable, text } from "drizzle-orm/sqlite-core"
      export const communityLegacyAudit = sqliteTable("community_legacy_audit", {
        id: text("id").primaryKey(),
        legacyNote: text("legacy_note"),
      })
      export const communityOldQueue = sqliteTable("community_old_queue", {
        id: text("id").primaryKey(),
      })
    `
    const schemaClean = `
      import { sqliteTable, text } from "drizzle-orm/sqlite-core"
      export const communityNewQueue = sqliteTable("community_new_queue", {
        id: text("id").primaryKey(),
      })
    `
    const migrations = [
      {
        file: "src/web/migrations/0998_destructive.sql",
        sql: `
          ALTER TABLE community_legacy_audit RENAME COLUMN legacy_note TO note_text;
          DROP TABLE IF EXISTS community_legacy_audit;
          ALTER TABLE community_old_queue RENAME TO community_new_queue;
        `,
      },
    ]

    const tagStillUses: CodeSnapshot = {
      ref: "v26.12.2903",
      schemaFiles: [{ file: "src/shared/src/db/legacy-schema.ts", source: schemaWithLegacy }],
      sourceFiles: [
        {
          file: "src/api/src/routes/legacy.ts",
          source: `
            import { communityOldQueue } from "@alook/shared/db"
            export function queryOld(db: any, d1: any) {
              const a = db.select().from(communityOldQueue)
              const b = d1.prepare("SELECT id FROM community_legacy_audit")
              return [a, b]
            }
          `,
        },
      ],
    }
    const headClean: CodeSnapshot = {
      ref: "HEAD",
      schemaFiles: [{ file: "src/shared/src/db/legacy-schema.ts", source: schemaClean }],
      sourceFiles: [],
    }

    const red = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2903",
      migrationsOverride: migrations,
      latestTagSnapshotOverride: tagStillUses,
      headSnapshotOverride: headClean,
    })
    const kinds = new Set(red.violations.map((v) => v.kind))
    expect(kinds.has("schema-column-still-defined")).toBe(true)
    expect(kinds.has("schema-table-still-defined")).toBe(true)
    expect(kinds.has("query-or-sql-table-reference")).toBe(true)

    const green = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2904",
      migrationsOverride: migrations,
      latestTagSnapshotOverride: { ...headClean, ref: "v26.12.2904" },
      headSnapshotOverride: headClean,
    })
    expect(green.violations).toEqual([])
  })

  it("exercises live git tag lookup and git show/grep plumbing against the real latest release tag", () => {
    const latestTag = discoverLatestReleaseTag(root)!
    const audit = auditDestructiveMigrations(root, {
      latestTag,
      migrationsOverride: [
        {
          file: "src/web/migrations/0999_synthetic_live_tag_check.sql",
          sql: "ALTER TABLE community_server DROP COLUMN name;",
        },
      ],
    })
    expect(
      audit.violations.some(
        (v) =>
          v.kind === "schema-column-still-defined"
          && v.targetRef === latestTag
          && v.target === "community_server.name",
      ),
    ).toBe(true)
    expect(
      audit.violations.some(
        (v) =>
          v.kind === "schema-column-still-defined"
          && v.targetRef === "HEAD"
          && v.target === "community_server.name",
      ),
    ).toBe(true)
    expect(
      audit.violations.some(
        (v) =>
          v.kind === "query-or-sql-column-reference"
          && v.targetRef === latestTag
          && v.target === "community_server.name",
      ),
    ).toBe(true)
  })
})
