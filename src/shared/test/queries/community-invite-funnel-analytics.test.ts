import type Sqlite from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import { claimPendingEvents } from "../../src/db/queries/community/funnel-analytics"
import { listServerManagerUserIds, useInvite } from "../../src/db/queries/community/invite"
import { createMigratedDb } from "../helpers/migrated-db"

describe("invite membership funnel boundary", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }))
    sqlite.prepare("INSERT INTO user (id, name, email, isBot, ownerUserId) VALUES (?, ?, ?, ?, ?)")
      .run("owner", "Owner", "owner@example.test", 0, null)
    sqlite.prepare("INSERT INTO user (id, name, email, isBot, ownerUserId) VALUES (?, ?, ?, ?, ?)")
      .run("human", "Human", "human@example.test", 0, null)
    sqlite.prepare("INSERT INTO user (id, name, email, isBot, ownerUserId) VALUES (?, ?, ?, ?, ?)")
      .run("bot", "Bot", "bot@example.test", 1, "owner")
  })

  afterEach(() => sqlite.close())

  function insertInvite(id: string, token: string) {
    sqlite.prepare(`
      INSERT INTO community_server_invite
        (id, server_id, created_by, token, max_uses, uses, created_at)
      VALUES (?, 'server', 'owner', ?, 10, 0, '2026-09-14T00:00:00.000Z')
    `).run(id, token)
  }

  it("commits one inviter-owned event with a fresh human membership", async () => {
    insertInvite("invite-human", "token-human")

    await expect(useInvite(db, "token-human", "human")).resolves.toMatchObject({
      invite: { id: "invite-human", createdBy: "owner" },
      member: { userId: "human", userName: "Human" },
    })
    await expect(claimPendingEvents(db, "owner", "invited_human_joined")).resolves.toEqual([
      { event: "invited_human_joined", surface: "community" },
    ])
    expect(sqlite.prepare("SELECT uses FROM community_server_invite WHERE id = ?").get("invite-human"))
      .toEqual({ uses: 1 })
  })

  it("commits a bot membership without manufacturing a human-join event", async () => {
    insertInvite("invite-bot", "token-bot")

    await expect(useInvite(db, "token-bot", "bot")).resolves.toMatchObject({
      member: { userId: "bot" },
    })
    await expect(claimPendingEvents(db, "owner", "invited_human_joined")).resolves.toEqual([])
  })

  it("lists only server owner and admin userIds via indexed server_id lookup (RedTeam #2)", async () => {
    sqlite.prepare(
      "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, ?, ?)",
    ).run("m_owner", "srv_mgr", "owner", "owner", "2026-09-14T00:00:00.000Z")
    sqlite.prepare(
      "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, ?, ?)",
    ).run("m_admin", "srv_mgr", "human", "admin", "2026-09-14T00:00:00.000Z")
    sqlite.prepare(
      "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, ?, ?)",
    ).run("m_member", "srv_mgr", "bot", "member", "2026-09-14T00:00:00.000Z")

    const managers = await listServerManagerUserIds(db, "srv_mgr")
    expect(managers.sort()).toEqual(["human", "owner"])
  })
})
