import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as coreSchema from "../schema"
import * as communitySchema from "../community-schema"
import * as machineSchema from "../community-machine-schema"
import * as pageSchema from "../page-schema"
import type { Database } from ".."
import { softDeleteMessage } from "./community/message-delete"
import {
  deleteAccountRows,
  beginAccountDeletion,
  listPendingAccountDeletions,
  deleteDeletionChallengeIfMatches,
  getAccountDeletionSnapshot,
  restoreDeletionChallenge,
  takeDeletionChallenge,
  upsertDeletionChallenge,
  type DeletionChallenge,
} from "./account-deletion"

const schema = { ...coreSchema, ...communitySchema, ...machineSchema, ...pageSchema }

function challenge(overrides: Partial<DeletionChallenge> = {}): DeletionChallenge {
  return {
    id: "account-deletion:test",
    identifier: "account-deletion-otp:user-1:user@example.com",
    value: "123456:0",
    expiresAt: "2026-09-07T15:05:00.000Z",
    createdAt: "2026-09-07T15:00:00.000Z",
    updatedAt: "2026-09-07T15:00:00.000Z",
    ...overrides,
  }
}

describe("account deletion challenge queries", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = new Sqlite(":memory:")
    sqlite.exec(`
      CREATE TABLE verification (
        id TEXT PRIMARY KEY NOT NULL,
        identifier TEXT NOT NULL,
        value TEXT NOT NULL,
        expiresAt TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      )
    `)
    db = drizzle(sqlite, { schema }) as unknown as Database
  })

  afterEach(() => sqlite.close())

  it("keeps exactly one active row and makes the latest code authoritative", async () => {
    await upsertDeletionChallenge(db, challenge())
    await upsertDeletionChallenge(db, challenge({
      value: "654321:0",
      expiresAt: "2026-09-07T15:06:00.000Z",
      updatedAt: "2026-09-07T15:01:00.000Z",
    }))

    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM verification").get()).toEqual({ count: 1 })
    expect(sqlite.prepare("SELECT value, expiresAt FROM verification").get()).toEqual({
      value: "654321:0",
      expiresAt: "2026-09-07T15:06:00.000Z",
    })
  })

  it("fails closed when RETURNING does not yield the persisted challenge", async () => {
    const emptyReturningDb = {
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: () => ({ returning: async () => [] }),
        }),
      }),
    } as unknown as Database

    await expect(upsertDeletionChallenge(emptyReturningDb, challenge()))
      .rejects.toThrow("account deletion challenge was not persisted")
  })

  it("atomically takes a challenge only once", async () => {
    await upsertDeletionChallenge(db, challenge())

    await expect(takeDeletionChallenge(db, challenge())).resolves.toMatchObject({ value: "123456:0" })
    await expect(takeDeletionChallenge(db, challenge())).resolves.toBeNull()
  })

  it("restores only when a newer resend has not won the primary key", async () => {
    const original = challenge()
    await expect(restoreDeletionChallenge(db, original)).resolves.toBe(true)
    await upsertDeletionChallenge(db, challenge({ value: "654321:0" }))
    await expect(restoreDeletionChallenge(db, original)).resolves.toBe(false)
    expect(sqlite.prepare("SELECT value FROM verification").get()).toEqual({ value: "654321:0" })
  })

  it("rolls back only the exact challenge written by a failed send", async () => {
    const original = challenge()
    await upsertDeletionChallenge(db, original)
    await upsertDeletionChallenge(db, challenge({ value: "654321:0" }))

    await expect(deleteDeletionChallengeIfMatches(db, original)).resolves.toBe(false)
    await expect(deleteDeletionChallengeIfMatches(db, challenge({ value: "654321:0" }))).resolves.toBe(true)
  })
})

describe("account deletion snapshot and delete queries", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = new Sqlite(":memory:")
    const migrationRoot = resolve(import.meta.dirname, "../../../../web/migrations")
    for (const filename of readdirSync(migrationRoot).filter((name) => name.endsWith(".sql")).sort()) {
      sqlite.exec(readFileSync(resolve(migrationRoot, filename), "utf8"))
    }
    sqlite.pragma("foreign_keys = ON")
    const sqliteDb = drizzle(sqlite, { schema })
    Object.assign(sqliteDb, {
      batch: async (statements: Array<{
        config: { returning?: unknown }
        all: () => unknown[]
        run: () => unknown
      }>) => sqlite.transaction(() => statements.map((statement) =>
        statement.config.returning ? statement.all() : statement.run(),
      ))(),
    })
    db = sqliteDb as unknown as Database
  })

  afterEach(() => sqlite.close())

  function run(statement: string, ...bindings: unknown[]): void {
    sqlite.prepare(statement).run(...bindings)
  }


  it("atomically disables the owner and bots, revokes sessions, removes server memberships, and retains cleanup roots", async () => {
    const now = "2026-09-08T00:00:00.000Z"
    run("INSERT INTO user (id, email, name, discriminator) VALUES ('owner', 'owner@test', 'Owner', '0001'), ('other', 'other@test', 'Other', '0002')")
    run("INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES ('bot', 'bot@test', 'Bot', '0003', 1, 'owner')")
    run("INSERT INTO session (id, userId, token, expiresAt) VALUES ('s1', 'owner', 'test', '2099-01-01T00:00:00.000Z')")
    run(
      [
        "INSERT INTO community_push_device",
        "(id, user_id, installation_id, platform, provider_environment,",
        "provider_token_encrypted, provider_token_hash,",
        "live_activity_start_token_encrypted, live_activity_push_token_encrypted,",
        "direct_reply_token_hash, direct_reply_token_issued_at,",
        "last_seen_at, created_at, updated_at)",
        "VALUES",
        "('d_owner', 'owner', 'inst-owner', 'ios', 'production', 'enc1', ?, 'enc-start', 'enc-push', ?, ?, ?, ?, ?),",
        "('d_other', 'other', 'inst-other', 'android', 'production', 'enc2', ?, NULL, NULL, ?, ?, ?, ?, ?)",
      ].join(" "),
      "a".repeat(64),
      "b".repeat(64),
      now,
      now,
      now,
      now,
      "c".repeat(64),
      "d".repeat(64),
      now,
      now,
      now,
      now,
    )
    run("INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('shared_srv', 'Shared', '1001', 'other', ?), ('owned_srv', 'Owned', '1002', 'owner', ?)", now, now)
    run("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('m_owner_shared', 'shared_srv', 'owner', 'member', ?), ('m_bot_shared', 'shared_srv', 'bot', 'member', ?), ('m_other_shared', 'shared_srv', 'other', 'owner', ?), ('m_owner_owned', 'owned_srv', 'owner', 'owner', ?), ('m_other_owned', 'owned_srv', 'other', 'member', ?)", now, now, now, now, now)
    await beginAccountDeletion(db, "owner")
    expect(sqlite.prepare("SELECT id FROM user WHERE deletedAt IS NOT NULL ORDER BY id").all()).toEqual([{ id: "bot" }, { id: "owner" }])
    expect(sqlite.prepare("SELECT id FROM session").all()).toEqual([])
    expect(sqlite.prepare("SELECT id, disabled_at IS NOT NULL AS disabled, live_activity_start_token_encrypted AS la_start, live_activity_push_token_encrypted AS la_push, direct_reply_token_hash AS dr_hash FROM community_push_device ORDER BY id").all()).toEqual([
      { id: "d_other", disabled: 0, la_start: null, la_push: null, dr_hash: "d".repeat(64) },
      { id: "d_owner", disabled: 1, la_start: null, la_push: null, dr_hash: null },
    ])
    expect(sqlite.prepare("SELECT id FROM community_server_member ORDER BY id").all()).toEqual([
      { id: "m_other_owned" },
      { id: "m_other_shared" },
    ])
    expect(await listPendingAccountDeletions(db)).toEqual([{ id: "owner" }])
    const snapshot = await getAccountDeletionSnapshot(db, "owner")
    expect(snapshot?.identities.map(identity => identity.id).sort()).toEqual(["bot", "owner"])
    expect(snapshot?.ownedServers).toEqual([
      expect.objectContaining({ id: "owned_srv", memberIds: ["other"] }),
    ])
    await beginAccountDeletion(db, "owner")
    expect(await listPendingAccountDeletions(db)).toEqual([{ id: "owner" }])
    expect((await deleteAccountRows(db, snapshot!)).deleted).toBe(true)
    expect(await listPendingAccountDeletions(db)).toEqual([])
    expect(sqlite.prepare("SELECT id FROM user").all()).toEqual([{ id: "other" }])
  })

  it("snapshots every attributable root and deletes it without damaging shared data", async () => {
    const now = "2026-09-08T00:00:00.000Z"
    const owner = "delete_owner"
    const bot = "delete_bot"
    const reader = "surviving_reader"
    const earlyReader = "surviving_early_reader"
    const dm = "surviving_dm"
    const priorMessage = "prior_message"
    const authoredMessage = "authored_message"
    const botMessage = "bot_message"
    const forum = "surviving_forum"
    const opener = "owned_opener"
    const thread = "doomed_thread"
    const reply = "thread_reply"
    const ownedServer = "owned_server"
    const emptyOwnedServer = "empty_owned_server"
    const serverChannel = "owned_server_channel"

    run(
      "INSERT INTO user (id, email, name, discriminator, avatarObjectKey) VALUES (?, ?, 'Owner', '8101', ?), (?, ?, 'Bot', '8102', ?), (?, ?, 'Reader', '8103', NULL), (?, ?, 'Early reader', '8104', NULL)",
      owner, `${owner}@example.com`, `users/${owner}/avatar`,
      bot, `${bot}@example.com`, `bots/${bot}/avatar`,
      reader, `${reader}@example.com`, earlyReader, `${earlyReader}@example.com`,
    )
    run(
      "INSERT INTO community_push_device (id, user_id, installation_id, platform, provider_environment, provider_token_encrypted, provider_token_hash, last_seen_at, created_at, updated_at) VALUES ('owner_device_1', ?, 'owner-installation-1', 'ios', 'sandbox', 'fake-owner-ciphertext-1', ?, ?, ?, ?), ('owner_device_2', ?, 'owner-installation-2', 'android', 'production', 'fake-owner-ciphertext-2', ?, ?, ?, ?), ('reader_device', ?, 'reader-installation', 'ios', 'production', 'fake-reader-ciphertext', ?, ?, ?, ?)",
      owner, "a".repeat(64), now, now, now,
      owner, "b".repeat(64), now, now, now,
      reader, "c".repeat(64), now, now, now,
    )
    run("UPDATE user SET isBot = 1, ownerUserId = ? WHERE id = ?", owner, bot)
    run(
      "INSERT INTO account (id, userId, accountId, providerId, accessToken, refreshToken, createdAt, updatedAt) VALUES ('account_1', ?, 'provider_account', 'github', 'access', 'refresh', ?, ?)",
      owner, now, now,
    )
    run("INSERT INTO community_machine (id, user_id, created_at, updated_at) VALUES ('community_machine_1', ?, ?, ?)", owner, now, now)
    run(
      "INSERT INTO community_machine_credential (id, user_id, machine_id, credential_hash, do_name, created_at) VALUES ('credential_1', ?, 'community_machine_1', ?, ?, ?)",
      owner, "a".repeat(64), "b".repeat(32), now,
    )
    run(
      "INSERT INTO community_bot_binding (user_id, machine_id, runtime, instruction, created_at) VALUES (?, 'community_machine_1', 'codex', '', ?)",
      bot, now,
    )
    run(
      "INSERT INTO community_server (id, name, discriminator, owner_id, icon, created_at) VALUES (?, 'Owned', '8201', ?, 'servers/owned/icon', ?), (?, 'Empty', '8202', ?, NULL, ?)",
      ownedServer, owner, now, emptyOwnedServer, owner, now,
    )
    run(
      "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('server_member', ?, ?, 'member', ?)",
      ownedServer, reader, now,
    )
    run("INSERT INTO community_channel (id, server_id, name, type, message_count, created_at) VALUES (?, ?, 'owned', 'text', 0, ?)", serverChannel, ownedServer, now)
    run("INSERT INTO community_channel (id, type, message_count, last_message_at, created_at) VALUES (?, 'dm', 3, ?, ?)", dm, now, now)
    run(
      "INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES (?, ?, 'prior', ?, ?, 1), (?, ?, 'authored', ?, ?, 2), (?, ?, 'bot authored', ?, ?, 3)",
      priorMessage, reader, now, dm,
      authoredMessage, owner, now, dm,
      botMessage, bot, now, dm,
    )
    run(
      "INSERT INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev) VALUES (?, ?, 1, 0, 3, ?, ?, 0, 0), (?, ?, 1, 0, 1, ?, ?, 0, 0)",
      reader, dm, botMessage, now, earlyReader, dm, priorMessage, now,
    )
    run(
      "INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES ('reader_mention', ?, ?, 'mention', 0)",
      authoredMessage, reader,
    )
    run("INSERT INTO community_channel (id, name, type, message_count, last_message_at, created_at) VALUES (?, 'forum', 'forum', 1, ?, ?)", forum, now, now)
    run("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES (?, ?, 'opener', ?, ?, 1)", opener, owner, now, forum)
    run(
      "INSERT INTO community_channel (id, name, type, parent_channel_id, parent_message_id, message_count, last_message_at, created_at) VALUES (?, 'thread', 'thread', ?, ?, 1, ?, ?)",
      thread, forum, opener, now, now,
    )
    run("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES (?, ?, 'reply', ?, ?, 1)", reply, reader, now, thread)
    run(
      "INSERT INTO community_attachment (id, uploader_id, r2_key, thumbnail_r2_key, filename, created_at) VALUES ('thread_attachment', ?, 'community/thread/raw', 'community/thread/thumb', 'reply.txt', ?), ('owner_attachment', ?, 'community/owner/raw', NULL, 'owner.txt', ?), ('pending_server_attachment', ?, 'community/pending-server/raw', NULL, 'pending-server.txt', ?), ('pending_thread_attachment', ?, 'community/pending-thread/raw', 'community/pending-thread/thumb', 'pending-thread.txt', ?), ('owner_draft', ?, 'community/draft/raw', NULL, 'draft.txt', ?)",
      reader, now, owner, now, reader, now, reader, now, owner, now,
    )
    run("INSERT INTO community_message_attachment VALUES (?, 'thread_attachment', 0), (?, 'owner_attachment', 0), (?, 'owner_attachment', 0)", reply, authoredMessage, priorMessage)
    const createdAtMs = Date.parse(now)
    run(
      "INSERT INTO community_diagnostic_report (id, owner_user_id, agent_id, machine_id, client_nonce, rate_bucket, status, from_ms, created_at, deadline_at) VALUES ('dbr_owned', ?, ?, 'community_machine_1', 'nonce_123456789012', ?, 'pending', ?, ?, ?)",
      owner, bot, Math.trunc(createdAtMs / 60_000), createdAtMs - 86_400_000, createdAtMs, createdAtMs + 600_000,
    )
    run(
      "INSERT INTO user_attribution (user_id, entry_source, client_type, signup_method, signup_app_version, first_landing_page, created_at) VALUES (?, 'web_landing', 'web', 'google', '0.1.104', '/', ?)",
      owner, now,
    )

    expect(await getAccountDeletionSnapshot(db, bot)).toBeNull()
    expect(await getAccountDeletionSnapshot(db, "missing_user")).toBeNull()
    const snapshot = await getAccountDeletionSnapshot(db, owner)

    expect(snapshot).not.toBeNull()
    expect(snapshot!.identities.map((row) => row.id).sort()).toEqual([bot, owner])
    expect(snapshot!.providers).toHaveLength(1)
    expect(snapshot!.machineDoNames).toEqual(["b".repeat(32)])
    expect(snapshot!.machineCredentials).toEqual([{ doName: "b".repeat(32), machineId: "community_machine_1" }])
    expect(snapshot!.botBindings).toEqual([{ botId: bot, machineId: "community_machine_1" }])
    expect(snapshot!.ownedServers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ownedServer, memberIds: [reader] }),
      expect.objectContaining({ id: emptyOwnedServer, memberIds: [] }),
    ]))
    expect(snapshot!.readStateUserIds.sort()).toEqual([earlyReader, reader].sort())
    expect(snapshot!.media.communityExactKeys).toEqual(expect.arrayContaining([
      `user-avatar/${owner}`,
      `bot-avatar/${bot}`,
    ]))
    expect(snapshot!.media.bugReportPrefixes).toEqual(expect.arrayContaining([
      `bug-reports/${owner}/`,
      `bug-reports/${bot}/`,
    ]))

    const result = await deleteAccountRows(db, snapshot!)
    expect(result.deleted).toBe(true)
    expect(result.readStateRevisions.sort((left, right) => left.userId.localeCompare(right.userId)))
      .toEqual([
        { userId: earlyReader, revision: 1 },
        { userId: reader, revision: 1 },
      ].sort((left, right) => left.userId.localeCompare(right.userId)))
    expect(sqlite.prepare("SELECT id FROM user WHERE id IN (?, ?)").get(owner, bot)).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_attachment ORDER BY id").all()).toEqual([
      { id: "owner_attachment" }, { id: "pending_server_attachment" }, { id: "pending_thread_attachment" },
    ])
    expect(sqlite.prepare("SELECT message_id,attachment_id FROM community_message_attachment").all()).toEqual([
      { message_id: priorMessage, attachment_id: "owner_attachment" },
    ])
    expect(snapshot!.media.communityExactKeys.some(key => key.startsWith("community/"))).toBe(false)
    expect(sqlite.prepare("SELECT id FROM user WHERE id = ?").get(reader)).toEqual({ id: reader })
    expect(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM community_push_device WHERE user_id = ?",
    ).get(owner)).toEqual({ count: 0 })
    expect(sqlite.prepare(
      "SELECT installation_id FROM community_push_device WHERE user_id = ?",
    ).get(reader)).toEqual({ installation_id: "reader-installation" })
    expect(sqlite.prepare("SELECT message_count FROM community_channel WHERE id = ?").get(dm)).toEqual({ message_count: 1 })
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM user_attribution WHERE user_id = ?").get(owner)).toEqual({ count: 0 })
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([])
  })

  it("returns an empty revision list when deleting a user with no affected readers", async () => {
    run("INSERT INTO user (id, email, name, discriminator) VALUES ('lonely_user', 'lonely@example.com', 'Lonely', '8301')")
    const snapshot = await getAccountDeletionSnapshot(db, "lonely_user")

    expect(snapshot).not.toBeNull()
    await expect(deleteAccountRows(db, snapshot!)).resolves.toEqual({
      deleted: true,
      readStateRevisions: [],
    })
  })

  it("keeps community_attachment alive when deleting the last message reference of a community_page archive", async () => {
    const now = "2026-09-08T00:00:00.000Z"
    run("INSERT INTO user (id, email, name, discriminator) VALUES ('page_owner', 'page_owner@example.com', 'PageOwner', '8401')")
    run("INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES ('page_bot', 'page_bot@example.com', 'PageBot', '8402', 1, 'page_owner')")
    run("INSERT INTO community_channel (id, type, message_count, last_message_at, created_at) VALUES ('page_dm', 'dm', 2, ?, ?)", now, now)
    run(
      "INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('msg_soft', 'page_owner', 'with page archive', ?, 'page_dm', 1), ('msg_hard', 'page_bot', 'hard delete', ?, 'page_dm', 2)",
      now, now,
    )
    run(
      "INSERT INTO community_attachment (id, uploader_id, r2_key, filename, created_at) VALUES ('att_page_soft', 'page_bot', 'community/pages/soft.zip', 'soft.zip', ?), ('att_page_hard', 'page_bot', 'community/pages/hard.zip', 'hard.zip', ?), ('att_msg_only', 'page_bot', 'community/msgs/only.txt', 'only.txt', ?)",
      now, now, now,
    )
    run(
      "INSERT INTO community_page (id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at) VALUES ('page_soft', 'art_soft', 'att_page_soft', 'page_owner', 'page_bot', 'page', 'Soft', ?), ('page_hard', 'art_hard', 'att_page_hard', 'page_owner', 'page_bot', 'page', 'Hard', ?)",
      now, now,
    )
    run(
      "INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('msg_soft', 'att_page_soft', 0), ('msg_soft', 'att_msg_only', 1), ('msg_hard', 'att_page_hard', 0)",
    )

    const softResult = await softDeleteMessage(db, { messageId: "msg_soft", channelId: "page_dm" })
    expect(softResult.deleted).toBe(true)
    expect(softResult.orphanedR2Keys).toEqual(["community/msgs/only.txt"])
    expect(sqlite.prepare("SELECT id, r2_key FROM community_attachment ORDER BY id").all()).toEqual([
      { id: "att_page_hard", r2_key: "community/pages/hard.zip" },
      { id: "att_page_soft", r2_key: "community/pages/soft.zip" },
    ])

    run("DELETE FROM community_message WHERE id = 'msg_hard'")
    expect(sqlite.prepare("SELECT id, r2_key FROM community_attachment ORDER BY id").all()).toEqual([
      { id: "att_page_hard", r2_key: "community/pages/hard.zip" },
      { id: "att_page_soft", r2_key: "community/pages/soft.zip" },
    ])
    expect(sqlite.prepare("SELECT id FROM community_page ORDER BY id").all()).toEqual([
      { id: "page_hard" },
      { id: "page_soft" },
    ])
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([])
  })

  it("deletes an account owning community_pages and cleans up unreferenced page attachments with foreign_keys ON", async () => {
    const now = "2026-09-08T00:00:00.000Z"
    run(
      "INSERT INTO user (id, email, name, discriminator) VALUES ('acct_owner', 'acct_owner@example.com', 'AcctOwner', '8501'), ('surviving_peer', 'peer@example.com', 'Peer', '8503')",
    )
    run("INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES ('acct_bot', 'acct_bot@example.com', 'AcctBot', '8502', 1, 'acct_owner')")
    run("INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('acct_srv', 'AcctSrv', '8504', 'acct_owner', ?)", now)
    run("INSERT INTO community_channel (id, server_id, name, type, message_count, last_message_at, created_at) VALUES ('acct_srv_ch', 'acct_srv', 'general', 'text', 1, ?, ?)", now, now)
    run("INSERT INTO community_channel (id, type, message_count, last_message_at, created_at) VALUES ('acct_dm', 'dm', 2, ?, ?)", now, now)
    run(
      "INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('srv_msg', 'acct_bot', 'srv', ?, 'acct_srv_ch', 1), ('dm_owner_msg', 'acct_owner', 'dm', ?, 'acct_dm', 1), ('dm_peer_msg', 'surviving_peer', 'peer', ?, 'acct_dm', 2)",
      now, now, now,
    )
    run(
      "INSERT INTO community_attachment (id, uploader_id, r2_key, filename, created_at) VALUES ('att_page_only', 'acct_bot', 'community/p1.zip', 'p1.zip', ?), ('att_page_dm', 'acct_owner', 'community/p2.zip', 'p2.zip', ?), ('att_page_srv', 'acct_bot', 'community/p3.zip', 'p3.zip', ?), ('att_page_shared_msg', 'acct_owner', 'community/p4.zip', 'p4.zip', ?)",
      now, now, now, now,
    )
    run(
      "INSERT INTO community_page (id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at) VALUES ('p_only', 'art_1', 'att_page_only', 'acct_owner', 'acct_bot', 'page', 'Only', ?), ('p_dm', 'art_2', 'att_page_dm', 'acct_owner', 'acct_bot', 'page', 'DM', ?), ('p_srv', 'art_3', 'att_page_srv', 'acct_owner', 'acct_bot', 'page', 'Srv', ?), ('p_shared', 'art_4', 'att_page_shared_msg', 'acct_owner', 'acct_bot', 'page', 'Shared', ?)",
      now, now, now, now,
    )
    run(
      "INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('dm_owner_msg', 'att_page_dm', 0), ('srv_msg', 'att_page_srv', 0), ('dm_peer_msg', 'att_page_shared_msg', 0)",
    )
    run("INSERT INTO community_message_page (message_id, page_id) VALUES ('dm_peer_msg', 'p_shared')")

    const snapshot = await getAccountDeletionSnapshot(db, "acct_owner")
    expect(snapshot).not.toBeNull()
    const result = await deleteAccountRows(db, snapshot!)
    expect(result.deleted).toBe(true)

    expect(sqlite.prepare("SELECT id FROM user ORDER BY id").all()).toEqual([{ id: "surviving_peer" }])
    expect(sqlite.prepare("SELECT id FROM community_page").all()).toEqual([])
    expect(sqlite.prepare("SELECT id FROM community_attachment ORDER BY id").all()).toEqual([
      { id: "att_page_shared_msg" },
    ])
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([])
  })

  it("preserves another surviving user's community_page attachment and R2 key when deleting a referencing account", async () => {
    const now = "2026-09-08T00:00:00.000Z"
    run(
      "INSERT INTO user (id, email, name, discriminator) VALUES ('leaving_user', 'leaving@example.com', 'Leaving', '8601'), ('staying_user', 'staying@example.com', 'Staying', '8602')",
    )
    run("INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES ('staying_bot', 'staying_bot@example.com', 'StayingBot', '8603', 1, 'staying_user')")
    run("INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('leaving_srv', 'LeavingSrv', '8604', 'leaving_user', ?)", now)
    run("INSERT INTO community_channel (id, server_id, name, type, message_count, last_message_at, created_at) VALUES ('leaving_srv_ch', 'leaving_srv', 'general', 'text', 1, ?, ?)", now, now)
    run("INSERT INTO community_channel (id, type, message_count, last_message_at, created_at) VALUES ('shared_dm', 'dm', 1, ?, ?)", now, now)
    run(
      "INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('leaving_dm_msg', 'leaving_user', 'ref1', ?, 'shared_dm', 1), ('leaving_srv_msg', 'leaving_user', 'ref2', ?, 'leaving_srv_ch', 1)",
      now, now,
    )
    run(
      "INSERT INTO community_attachment (id, uploader_id, r2_key, filename, created_at) VALUES ('other_page_att_1', 'staying_bot', 'community/other-page/archive-1.zip', 'archive-1.zip', ?), ('other_page_att_2', 'leaving_user', 'community/other-page/archive-2.zip', 'archive-2.zip', ?)",
      now, now,
    )
    run(
      "INSERT INTO community_page (id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at) VALUES ('other_page_1', 'art_other_1', 'other_page_att_1', 'staying_user', 'staying_bot', 'page', 'Other 1', ?), ('other_page_2', 'art_other_2', 'other_page_att_2', 'staying_user', 'staying_bot', 'page', 'Other 2', ?)",
      now, now,
    )
    run(
      "INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('leaving_dm_msg', 'other_page_att_1', 0), ('leaving_srv_msg', 'other_page_att_2', 0)",
    )

    const snapshot = await getAccountDeletionSnapshot(db, "leaving_user")
    expect(snapshot).not.toBeNull()
    expect(snapshot!.media.communityExactKeys).not.toContain("community/other-page/archive-1.zip")
    expect(snapshot!.media.communityExactKeys).not.toContain("community/other-page/archive-2.zip")
    expect(snapshot!.media.communityPrefixes.some((prefix) => "community/other-page/archive-1.zip".startsWith(prefix))).toBe(false)
    expect(snapshot!.media.communityPrefixes.some((prefix) => "community/other-page/archive-2.zip".startsWith(prefix))).toBe(false)

    const result = await deleteAccountRows(db, snapshot!)
    expect(result.deleted).toBe(true)

    expect(sqlite.prepare("SELECT id FROM user WHERE id = 'leaving_user'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id, archive_attachment_id FROM community_page ORDER BY id").all()).toEqual([
      { id: "other_page_1", archive_attachment_id: "other_page_att_1" },
      { id: "other_page_2", archive_attachment_id: "other_page_att_2" },
    ])
    expect(sqlite.prepare("SELECT id, r2_key FROM community_attachment ORDER BY id").all()).toEqual([
      { id: "other_page_att_1", r2_key: "community/other-page/archive-1.zip" },
      { id: "other_page_att_2", r2_key: "community/other-page/archive-2.zip" },
    ])
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([])
  })

  it("deletes an account owning community_user_meme rows without trigger/FK errors and preserves forwarded meme attachments", async () => {
    const now = "2026-12-15T00:00:00.000Z"
    run(
      "INSERT INTO user (id, email, name, discriminator) VALUES ('meme_owner', 'meme_owner@example.com', 'MemeOwner', '8701'), ('meme_peer', 'meme_peer@example.com', 'MemePeer', '8702')",
    )
    run("INSERT INTO community_channel (id, type, message_count, last_message_at, created_at) VALUES ('meme_dm', 'dm', 2, ?, ?)", now, now)
    run(
      "INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('meme_owner_msg', 'meme_owner', '', ?, 'meme_dm', 1), ('meme_peer_fwd', 'meme_peer', '', ?, 'meme_dm', 2)",
      now, now,
    )
    run(
      "INSERT INTO community_attachment (id, uploader_id, r2_key, thumbnail_r2_key, filename, display_mode, created_at) VALUES ('att_meme_unsent', 'meme_owner', 'memes/meme_owner/unsent', 'meme-thumbnails/meme_owner/unsent', 'u.webp', 'sticker', ?), ('att_meme_own_msg', 'meme_owner', 'memes/meme_owner/own', 'meme-thumbnails/meme_owner/own', 'o.gif', 'sticker', ?), ('att_meme_fwd', 'meme_owner', 'memes/meme_owner/fwd', 'meme-thumbnails/meme_owner/fwd', 'f.gif', 'sticker', ?)",
      now, now, now,
    )
    run(
      "INSERT INTO community_user_meme (id, owner_user_id, attachment_id, source_hash, tag, created_at) VALUES ('um_unsent', 'meme_owner', 'att_meme_unsent', 'h1', 'u', 1000), ('um_own', 'meme_owner', 'att_meme_own_msg', 'h2', 'o', 2000), ('um_fwd', 'meme_owner', 'att_meme_fwd', 'h3', 'f', 3000)",
    )
    run(
      "INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('meme_owner_msg', 'att_meme_own_msg', 0), ('meme_peer_fwd', 'att_meme_fwd', 0)",
    )

    const snapshot = await getAccountDeletionSnapshot(db, "meme_owner")
    expect(snapshot).not.toBeNull()
    const result = await deleteAccountRows(db, snapshot!)
    expect(result.deleted).toBe(true)

    expect(sqlite.prepare("SELECT id FROM user ORDER BY id").all()).toEqual([{ id: "meme_peer" }])
    expect(sqlite.prepare("SELECT id FROM community_user_meme").all()).toEqual([])
    expect(sqlite.prepare("SELECT id FROM community_attachment ORDER BY id").all()).toEqual([
      { id: "att_meme_fwd" },
    ])
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([])
  })
})
