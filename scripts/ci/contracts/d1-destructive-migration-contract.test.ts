import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  auditDestructiveMigrations,
  discoverLatestReleaseTag,
  parseDestructiveMigrationOps,
  unquoteSqlIdent,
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

  it("fails closed when release tag is missing or unreadable in git", () => {
    const missing = auditDestructiveMigrations(root, { latestTag: null })
    expect(missing.violations).toHaveLength(1)
    expect(missing.violations[0]?.kind).toBe("missing-release-tag")

    const unreadable = auditDestructiveMigrations(root, { latestTag: "v99.99.9999" })
    expect(unreadable.violations).toHaveLength(1)
    expect(unreadable.violations[0]?.kind).toBe("unreadable-release-tag")
  })

  it("parses DROP/RENAME ops and quote-aware schema-qualified identifiers", () => {
    expect(unquoteSqlIdent('main."a.b"')).toBe("a.b")
    expect(unquoteSqlIdent('main.`x.y`')).toBe("x.y")
    expect(unquoteSqlIdent("main.[foo.bar]")).toBe("foo.bar")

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

    const green = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2902",
      migrationsOverride: migration0187,
      latestTagSnapshotOverride: { ...headClean, ref: "v26.12.2902" },
      headSnapshotOverride: headClean,
    })
    expect(green.violations).toEqual([])
  })

  it("0059-style SQLite 12-step rebuild & drop+recreate catch omitted live columns (RED->GREEN)", () => {
    const schemaBefore = `
      import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
      export const communityAttachment = sqliteTable("community_attachment", {
        id: text("id").primaryKey(),
        messageId: text("message_id"),
        legacyToken: text("legacy_token"),
        size: integer("size").notNull(),
      })
    `
    const schemaAfter = `
      import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
      export const communityAttachment = sqliteTable("community_attachment", {
        id: text("id").primaryKey(),
        messageId: text("message_id"),
        size: integer("size").notNull(),
      })
    `
    const rebuild12Step = {
      file: "src/web/migrations/0059_rebuild_attachment.sql",
      sql: `
        CREATE TABLE community_attachment_new (
          id TEXT PRIMARY KEY,
          message_id TEXT,
          size INTEGER NOT NULL,
          FOREIGN KEY (message_id) REFERENCES community_message(id)
        );
        INSERT INTO community_attachment_new (id, message_id, size)
        SELECT id, message_id, size FROM community_attachment;
        DROP TABLE community_attachment;
        ALTER TABLE community_attachment_new RENAME TO community_attachment;
      `,
    }
    const dropRecreate = {
      file: "src/web/migrations/0060_drop_recreate_attachment.sql",
      sql: `
        DROP TABLE community_attachment;
        CREATE TABLE community_attachment (id TEXT PRIMARY KEY, message_id TEXT, size INTEGER NOT NULL);
      `,
    }
    const headClean: CodeSnapshot = {
      ref: "HEAD",
      schemaFiles: [{ file: "src/shared/src/db/community-schema.ts", source: schemaAfter }],
      sourceFiles: [],
    }
    const tagWithLegacy: CodeSnapshot = {
      ref: "v26.12.2901",
      schemaFiles: [{ file: "src/shared/src/db/community-schema.ts", source: schemaBefore }],
      sourceFiles: [],
    }

    for (const mig of [rebuild12Step, dropRecreate]) {
      const red = auditDestructiveMigrations(root, {
        latestTag: "v26.12.2901",
        migrationsOverride: [mig],
        latestTagSnapshotOverride: tagWithLegacy,
        headSnapshotOverride: headClean,
      })
      expect(red.violations, mig.file).toEqual([
        expect.objectContaining({
          kind: "schema-column-still-defined",
          targetRef: "v26.12.2901",
          target: "community_attachment.legacy_token",
        }),
      ])

      const green = auditDestructiveMigrations(root, {
        latestTag: "v26.12.2902",
        migrationsOverride: [mig],
        latestTagSnapshotOverride: { ...headClean, ref: "v26.12.2902" },
        headSnapshotOverride: headClean,
      })
      expect(green.violations, mig.file).toEqual([])
    }
  })

  it("P0-1/P1-1/P1-2: fails closed on AS SELECT & IF NOT EXISTS+DROP, parses quoted cols, allows rebuild+ADD", () => {
    const headClean: CodeSnapshot = {
      ref: "HEAD",
      schemaFiles: [{ file: "src/shared/src/db/community-schema.ts", source: CLEAN_COMMUNITY_SCHEMA }],
      sourceFiles: [],
    }
    const tagLive: CodeSnapshot = {
      ref: "v26.12.2901",
      schemaFiles: [{ file: "src/shared/src/db/community-schema.ts", source: CLEAN_COMMUNITY_SCHEMA }],
      sourceFiles: [],
    }

    // P0-1 Bypass A: CREATE TABLE ... AS SELECT 12-step rebuild must fail closed as drop_table.
    const asSelectAudit = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: [{
        file: "src/web/migrations/0990_as_select_rebuild.sql",
        sql: `
          CREATE TABLE community_server_new AS SELECT id, name FROM community_server;
          DROP TABLE community_server;
          ALTER TABLE community_server_new RENAME TO community_server;
        `,
      }],
      latestTagSnapshotOverride: tagLive,
      headSnapshotOverride: headClean,
    })
    expect(asSelectAudit.violations.some(
      (v) => v.kind === "schema-table-still-defined" && v.target === "community_server",
    )).toBe(true)

    // P0-1 Bypass B: CREATE TABLE IF NOT EXISTS + DROP TABLE must fail closed as drop_table.
    const ifNotExistsDropAudit = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: [{
        file: "src/web/migrations/0991_if_not_exists_drop.sql",
        sql: `
          CREATE TABLE IF NOT EXISTS community_server (id TEXT PRIMARY KEY);
          DROP TABLE community_server;
        `,
      }],
      latestTagSnapshotOverride: tagLive,
      headSnapshotOverride: headClean,
    })
    expect(ifNotExistsDropAudit.violations.some(
      (v) => v.kind === "schema-table-still-defined" && v.target === "community_server",
    )).toBe(true)

    // R3 P1-1: CREATE TABLE IF NOT EXISTS + ALTER TABLE RENAME TO must fail closed as rename_table.
    const ifNotExistsRenameAudit = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: [{
        file: "src/web/migrations/0991b_if_not_exists_rename.sql",
        sql: `
          CREATE TABLE IF NOT EXISTS community_server (id TEXT PRIMARY KEY);
          ALTER TABLE community_server RENAME TO community_server_archived;
        `,
      }],
      latestTagSnapshotOverride: tagLive,
      headSnapshotOverride: headClean,
    })
    expect(ifNotExistsRenameAudit.violations.some(
      (v) => v.kind === "schema-table-still-defined" && v.target === "community_server",
    )).toBe(true)

    // R3 P1-2: CREATE TABLE ... AS SELECT with WHERE (...) parens must still fail closed.
    const asSelectParensAudit = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: [{
        file: "src/web/migrations/0991c_as_select_parens.sql",
        sql: `
          CREATE TABLE community_server_new AS
            SELECT id FROM community_server WHERE (id, name, badge) IS NOT NULL;
          DROP TABLE community_server;
          ALTER TABLE community_server_new RENAME TO community_server;
        `,
      }],
      latestTagSnapshotOverride: tagLive,
      headSnapshotOverride: headClean,
    })
    expect(asSelectParensAudit.violations.some(
      (v) => v.kind === "schema-table-still-defined" && v.target === "community_server",
    )).toBe(true)

    // R3 P2-1: rebuild followed by a second DROP TABLE must NOT stay suppressed by rebuilt.
    const rebuildThenDropAudit = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: [{
        file: "src/web/migrations/0991d_rebuild_then_drop.sql",
        sql: `
          CREATE TABLE __new_community_server (id TEXT PRIMARY KEY, name TEXT NOT NULL, badge TEXT);
          DROP TABLE community_server;
          ALTER TABLE __new_community_server RENAME TO community_server;
          DROP TABLE community_server;
        `,
      }],
      latestTagSnapshotOverride: tagLive,
      headSnapshotOverride: headClean,
    })
    expect(rebuildThenDropAudit.violations.some(
      (v) => v.kind === "schema-table-still-defined" && v.target === "community_server",
    )).toBe(true)

    // R4 P1-1 Bypass A: IF NOT EXISTS live table + DROP dummy + RENAME live TO dummy must fail closed.
    const ifNotExistsDummyRename = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: [{
        file: "src/web/migrations/0991e_if_not_exists_dummy_rename.sql",
        sql: `
          CREATE TABLE IF NOT EXISTS community_server (id TEXT PRIMARY KEY);
          DROP TABLE IF EXISTS dummy_nonexistent;
          ALTER TABLE community_server RENAME TO dummy_nonexistent;
        `,
      }],
      latestTagSnapshotOverride: tagLive,
      headSnapshotOverride: headClean,
    })
    expect(ifNotExistsDummyRename.violations.some(
      (v) => v.kind === "schema-table-still-defined" && v.target === "community_server",
    )).toBe(true)

    // R4 P1-1 Bypass B1: 12-step rebuild followed by RENAME TO archived must fail closed.
    const rebuildThenRename = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: [{
        file: "src/web/migrations/0991f_rebuild_then_rename.sql",
        sql: `
          CREATE TABLE __new_community_server (id TEXT PRIMARY KEY, name TEXT NOT NULL, badge TEXT);
          DROP TABLE community_server;
          ALTER TABLE __new_community_server RENAME TO community_server;
          ALTER TABLE community_server RENAME TO community_server_archived;
        `,
      }],
      latestTagSnapshotOverride: tagLive,
      headSnapshotOverride: headClean,
    })
    expect(rebuildThenRename.violations.some(
      (v) => v.kind === "schema-table-still-defined" && v.target === "community_server",
    )).toBe(true)

    // R4 P1-1 Bypass B2: rename-aside + recreate + subsequent RENAME TO archived must fail closed.
    const renameRecreateRename = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: [{
        file: "src/web/migrations/0991g_rename_recreate_rename.sql",
        sql: `
          ALTER TABLE community_server RENAME TO community_server_old;
          CREATE TABLE community_server (id TEXT PRIMARY KEY, name TEXT NOT NULL, badge TEXT);
          ALTER TABLE community_server RENAME TO community_server_archived;
        `,
      }],
      latestTagSnapshotOverride: tagLive,
      headSnapshotOverride: headClean,
    })
    expect(renameRecreateRename.violations.some(
      (v) => v.kind === "schema-table-still-defined" && v.target === "community_server",
    )).toBe(true)

    // P1-1 + P1-2: drizzle-kit backtick/double/bracket quoted rebuild + subsequent ADD COLUMN in HEAD passes cleanly.
    const headWithNewCol: CodeSnapshot = {
      ref: "HEAD",
      schemaFiles: [{
        file: "src/shared/src/db/community-schema.ts",
        source: `
          import { sqliteTable, text } from "drizzle-orm/sqlite-core"
          export const communityServer = sqliteTable("community_server", {
            id: text("id").primaryKey(),
            name: text("name").notNull(),
            badge: text("badge"),
            region: text("region"),
          })
        `,
      }],
      sourceFiles: [],
    }
    const quotedRebuildPlusAdd = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: [
        {
          file: "src/web/migrations/0992_quoted_rebuild.sql",
          sql: `
            CREATE TABLE \`__new_community_server\` (
              \`id\` text PRIMARY KEY,
              "name" text NOT NULL,
              [badge] text
            );
            DROP TABLE \`community_server\`;
            ALTER TABLE \`__new_community_server\` RENAME TO \`community_server\`;
          `,
        },
        {
          file: "src/web/migrations/0993_add_region.sql",
          sql: "ALTER TABLE community_server ADD COLUMN region TEXT;",
        },
      ],
      latestTagSnapshotOverride: tagLive,
      headSnapshotOverride: headWithNewCol,
    })
    expect(quotedRebuildPlusAdd.violations).toEqual([])
  })

  it("rejects indirect SQL constants (.prepare(CONST_SQL), + concat) for dropped columns & tables", () => {
    const migration = [
      {
        file: "src/web/migrations/0187_drop_community_server_official.sql",
        sql: `
          ALTER TABLE community_server DROP COLUMN official;
          DROP TABLE community_legacy_audit;
        `,
      },
    ]
    const headClean: CodeSnapshot = {
      ref: "HEAD",
      schemaFiles: [{ file: "src/shared/src/db/community-schema.ts", source: CLEAN_COMMUNITY_SCHEMA }],
      sourceFiles: [],
    }
    const tagWithIndirectSql: CodeSnapshot = {
      ref: "v26.12.2901",
      schemaFiles: [{ file: "src/shared/src/db/community-schema.ts", source: CLEAN_COMMUNITY_SCHEMA }],
      sourceFiles: [
        {
          file: "src/ws-do/src/ws-durable/provider-telemetry-persistence.ts",
          source: `
            import { sql } from "drizzle-orm"
            const COL = "official"
            const TBL = "community_legacy_audit"
            const USAGE_UPSERT_SQL = \`SELECT \${COL} FROM other_table; SELECT \${COL} FROM community_server\`
            export function readIndirect(d1: any) {
              const a = d1.prepare(USAGE_UPSERT_SQL)
              const b = sql\`SELECT id FROM \${TBL} WHERE id = 1\`
              return [a, b]
            }
          `,
        },
      ],
    }

    const audit = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2901",
      migrationsOverride: migration,
      latestTagSnapshotOverride: tagWithIndirectSql,
      headSnapshotOverride: headClean,
    })
    expect(audit.violations.some(
      (v) => v.kind === "query-or-sql-column-reference" && v.target === "community_server.official",
    )).toBe(true)
    expect(audit.violations.some(
      (v) => v.kind === "query-or-sql-table-reference" && v.target === "community_legacy_audit",
    )).toBe(true)
  })

  it("discovers sqliteTable in nested db/queries files and catches destructured table aliases", () => {
    const nestedSchema = `
      import { sqliteTable, text } from "drizzle-orm/sqlite-core"
      export const communityOldQueue = sqliteTable("community_old_queue", {
        id: text("id").primaryKey(),
      })
    `
    const migration = [
      {
        file: "src/web/migrations/0998_rename_queue.sql",
        sql: "ALTER TABLE community_old_queue RENAME TO community_new_queue;",
      },
    ]
    const headClean: CodeSnapshot = {
      ref: "HEAD",
      schemaFiles: [],
      sourceFiles: [],
    }
    const tagWithNestedAndDestructured: CodeSnapshot = {
      ref: "v26.12.2903",
      schemaFiles: [{ file: "src/shared/src/db/queries/account-deletion.ts", source: nestedSchema }],
      sourceFiles: [
        {
          file: "src/api/src/routes/legacy.ts",
          source: `
            import * as schema from "@alook/shared/db"
            export function queryAliased(db: any) {
              const { communityOldQueue: q } = schema
              return db.select().from(q)
            }
          `,
        },
        {
          file: "src/api/src/routes/legacy-bracket.ts",
          source: `
            import * as schema from "@alook/shared/db"
            export function queryBracket(db: any) {
              return db.select().from(schema["communityOldQueue"])
            }
          `,
        },
      ],
    }

    const red = auditDestructiveMigrations(root, {
      latestTag: "v26.12.2903",
      migrationsOverride: migration,
      latestTagSnapshotOverride: tagWithNestedAndDestructured,
      headSnapshotOverride: headClean,
    })
    expect(red.violations.some(
      (v) => v.kind === "schema-table-still-defined"
        && v.file === "src/shared/src/db/queries/account-deletion.ts",
    )).toBe(true)
    expect(red.violations.some(
      (v) => v.kind === "query-or-sql-table-reference" && v.file === "src/api/src/routes/legacy.ts",
    )).toBe(true)
    expect(red.violations.some(
      (v) => v.kind === "query-or-sql-table-reference" && v.file === "src/api/src/routes/legacy-bracket.ts",
    )).toBe(true)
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
