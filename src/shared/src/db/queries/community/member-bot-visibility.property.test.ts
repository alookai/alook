import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import * as fc from "fast-check"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  findRestrictedBotsForPrivateChannelAdd,
  getBotCoMemberAudienceSplit,
  listVisibleServerIdsForBots,
} from "./member-bot-visibility"
import { evaluateResolvedAuthRow } from "../../../community/kernel/authorize-eval"
import type { Database } from "../.."

const SEED = 20261224
const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../../../../web/migrations")

function openMigratedDb(): { sqlite: Sqlite.Database; db: Database } {
  const sqlite = new Sqlite(":memory:")
  sqlite.pragma("foreign_keys = OFF")
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(resolve(MIGRATIONS_DIR, file), "utf8"))
  }
  return { sqlite, db: drizzle(sqlite) as unknown as Database }
}

describe("member-bot-visibility SQLite property invariants", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeAll(() => {
    const opened = openMigratedDb()
    sqlite = opened.sqlite
    db = opened.db
  })

  afterAll(() => {
    sqlite.close()
  })

  it("never leaks hidden bots in visible server lists, co-member audience splits, or private-channel add oracles", async () => {
    const insertUser = sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, isBot, ownerUserId, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    )
    const insertServer = sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
       VALUES (?, ?, '0001', ?, '2026-01-01T00:00:00Z')`,
    )
    const insertMember = sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, allow_bot_in_private_without_owner, joined_at)
       VALUES (?, ?, ?, 'member', ?, ?, '2026-01-01T00:00:00Z')`,
    )

    await fc.assert(
      fc.property(
        fc.array(
          fc.record({
            hideMyBots: fc.boolean(),
            allowInPrivateWithoutOwner: fc.boolean(),
            ownerInServer: fc.boolean(),
            hasOtherCoMember: fc.boolean(),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        async (servers) => {
          sqlite.exec(`
            DELETE FROM community_channel_member;
            DELETE FROM community_server_member;
            DELETE FROM community_server;
            DELETE FROM user;
          `)

          insertUser.run("owner_1", "Owner", "owner@test.local", 0, null)
          insertUser.run("bot_1", "Bot", "bot@test.local", 1, "owner_1")
          insertUser.run("bystander_1", "Bystander", "bystander@test.local", 0, null)

          const expectedVisibleServers = new Set<string>()
          let bystanderSharesVisibleServer = false
          let bystanderSharesAnyServer = false

          servers.forEach((srv, idx) => {
            const sid = `srv_${idx}`
            insertServer.run(sid, `Server${idx}`, "owner_1")
            insertMember.run(`m_bot_${idx}`, sid, "bot_1", 0, 0)
            if (srv.ownerInServer) {
              insertMember.run(
                `m_owner_${idx}`,
                sid,
                "owner_1",
                srv.hideMyBots ? 1 : 0,
                srv.allowInPrivateWithoutOwner ? 1 : 0,
              )
              if (!srv.hideMyBots) expectedVisibleServers.add(sid)
            }
            if (srv.hasOtherCoMember) {
              insertMember.run(`m_bystander_${idx}`, sid, "bystander_1", 0, 0)
              bystanderSharesAnyServer = true
              if (srv.ownerInServer && !srv.hideMyBots) {
                bystanderSharesVisibleServer = true
              }
            }
          })

          const visibleMap = await listVisibleServerIdsForBots(db, ["bot_1"])
          expect(new Set(visibleMap.get("bot_1") ?? [])).toEqual(expectedVisibleServers)

          const split = await getBotCoMemberAudienceSplit(db, "bot_1")
          if (bystanderSharesVisibleServer) {
            expect(split.visibleCoMembers).toContain("bystander_1")
            expect(split.hiddenOnlyCoMembers).not.toContain("bystander_1")
          } else if (bystanderSharesAnyServer) {
            expect(split.visibleCoMembers).not.toContain("bystander_1")
            expect(split.hiddenOnlyCoMembers).toContain("bystander_1")
          } else {
            expect(split.visibleCoMembers).not.toContain("bystander_1")
            expect(split.hiddenOnlyCoMembers).not.toContain("bystander_1")
          }

          // Private channel add oracle check on server 0 (owner NOT in private channel):
          // Hidden bots (or bots whose owner isn't in server) MUST NEVER appear in restricted set!
          const srv0 = servers[0]!
          const restricted = await findRestrictedBotsForPrivateChannelAdd(db, {
            serverId: "srv_0",
            candidateUserIds: ["bot_1"],
            plannedMemberUserIds: ["bystander_1"],
          })
          const shouldAppearInRestricted =
            srv0.ownerInServer && !srv0.hideMyBots && !srv0.allowInPrivateWithoutOwner
          expect(restricted.has("bot_1")).toBe(shouldAppearInRestricted)
        },
      ),
      { seed: SEED, numRuns: 40 },
    )
  })

  it("enforces evaluateResolvedAuthRow hidden-bot & unattended private-channel gating across random flags", async () => {
    await fc.assert(
      fc.property(
        fc.record({
          hideMyBots: fc.constantFrom(0, 1, null),
          allowWithoutOwner: fc.constantFrom(0, 1, null),
          isPrivate: fc.constantFrom(0, 1),
          ownerInChannel: fc.boolean(),
          botHasAccess: fc.boolean(),
        }),
        (tc) => {
          const res = evaluateResolvedAuthRow(
            {
              ch: {
                id: "ch_1",
                serverId: "srv_1",
                categoryId: "cat_1",
                parentChannelId: null,
                parentMessageId: null,
                creatorId: "creator_1",
                name: "general",
                type: "text",
                topic: null,
                position: 0,
                createdAt: "2026-01-01T00:00:00Z",
                archived: 0,
                lastSeq: 1,
                lastVisibleSeq: 1,
                lastMessageAt: null,
                messageCount: 1,
                postingPolicy: "all",
                botDefaultPermission: "read",
                defaultNotificationLevel: null,
              },
              selfUserId: "bot_1",
              selfIsBot: 1,
              selfOwnerUserId: "owner_1",
              selfDeletedAt: null,
              selfBotActive: 1,
              selfAccessId: tc.botHasAccess ? "acc_bot" : null,
              anchorCategoryPrivate: tc.isPrivate,
              serverMemberId: "sm_bot",
              serverMemberRole: "member",
              botOwnerHideMyBots: tc.hideMyBots,
              botOwnerAllowInPrivate: tc.allowWithoutOwner,
              botOwnerAccessId: tc.ownerInChannel ? "acc_owner" : null,
            },
            "bot_1",
            { includeCommunicationChecks: true },
          )

          const unattendedBlocked =
            tc.isPrivate === 1 && !tc.ownerInChannel && tc.allowWithoutOwner !== 1
          if (tc.isPrivate === 1 && (!tc.botHasAccess || unattendedBlocked)) {
            expect(res.ok).toBe(false)
          } else {
            expect(res.ok).toBe(true)
            if (res.ok) {
              // Fail-closed: only explicit 0 reveals a bot; 1 or null hides it
              expect(res.resolved.isHiddenBot).toBe(tc.hideMyBots !== 0)
              if (tc.hideMyBots !== 0) {
                expect(res.resolved.canWrite).toBe(true)
              }
            }
          }
        },
      ),
      { seed: SEED, numRuns: 80 },
    )
  })
})
