import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createDb, queries } from "@alook/shared/db"
import { app } from "../../app"
import {
  createBudgetedD1,
  createMigratedBudgetSqlite,
} from "../../../../shared/test/helpers/budget-d1"
import type { ApiEnv } from "../../types"

const TEST_SECRET = "forward-bot-integration-secret"

describe("POST /api/community/messages/forward (real migrated SQLite D1 integration)", () => {
  let sqlite: DatabaseSync
  let budgeted: ReturnType<typeof createBudgetedD1>
  let env: ApiEnv
  let botBearer: string
  let wsDoPayloads: Array<{ url: string; body: string }> = []

  const nowIso = "2026-12-28T10:00:00.000Z"
  const oldIso = "2026-12-28T09:00:00.000Z"
  const waitUntilPromises: Promise<unknown>[] = []
  const execCtx = {
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilPromises.push(promise)
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext

  const execSql = (sql: string, ...params: SQLInputValue[]) => sqlite.prepare(sql).run(...params)
  const countRows = (table: string) =>
    (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n

  const botForward = (body: Record<string, unknown>) =>
    app.fetch(
      new Request("http://localhost:3000/api/community/messages/forward", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${botBearer}`,
        },
        body: JSON.stringify(body),
      }),
      env,
      execCtx,
    )

  const flushWaitUntil = async () => {
    while (waitUntilPromises.length > 0) {
      await Promise.allSettled(waitUntilPromises.splice(0))
    }
  }

  beforeAll(async () => {
    sqlite = createMigratedBudgetSqlite()

    const seedUser = (id: string, name: string, disc: string, ownerId: string | null = null) =>
      execSql(
        `INSERT INTO user (
          id, name, email, emailVerified, image, createdAt, updatedAt,
          discriminator, isBot, ownerUserId, deletedAt
        ) VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL)`,
        id,
        name,
        ownerId ? `${name}@bots.local` : `${name}@example.com`,
        oldIso,
        oldIso,
        disc,
        ownerId ? 1 : 0,
        ownerId,
      )
    const seedServer = (id: string, name: string, disc: string, owner: string) =>
      execSql(
        `INSERT INTO community_server (
          id, name, discriminator, description, owner_id, icon, official, created_at
        ) VALUES (?, ?, ?, '', ?, NULL, 0, ?)`,
        id,
        name,
        disc,
        owner,
        oldIso,
      )
    const seedServerMember = (
      id: string,
      srv: string,
      uid: string,
      role: string,
      hideMyBots: 0 | 1,
    ) =>
      execSql(
        `INSERT INTO community_server_member (
          id, server_id, user_id, role, hide_my_bots, joined_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        srv,
        uid,
        role,
        hideMyBots,
        oldIso,
      )
    const seedCategory = (id: string, srv: string, name: string, pos: number, priv: 0 | 1) =>
      execSql(
        `INSERT INTO community_category (id, server_id, name, position, private)
         VALUES (?, ?, ?, ?, ?)`,
        id,
        srv,
        name,
        pos,
        priv,
      )
    const seedChan = (
      id: string,
      serverId: string | null,
      categoryId: string | null,
      name: string | null,
      type: string,
      opts?: {
        pos?: number
        parent?: string | null
        parentMsg?: string | null
        creator?: string
        botPerm?: string
        lastSeq?: number
      },
    ) => {
      const seq = opts?.lastSeq ?? 0
      execSql(
        `INSERT INTO community_channel (
          id, server_id, category_id, name, type, topic, position, parent_channel_id,
          creator_id, message_count, archived, parent_message_id, last_message_at,
          created_at, posting_policy, bot_default_permission, last_seq, last_visible_seq
        ) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, 0, ?, ?, ?, 'everyone', ?, ?, ?)`,
        id,
        serverId,
        categoryId,
        name,
        type,
        opts?.pos ?? 0,
        opts?.parent ?? null,
        opts?.creator ?? "u-alice",
        seq,
        opts?.parentMsg ?? null,
        seq > 0 ? nowIso : null,
        oldIso,
        opts?.botPerm ?? "write",
        seq,
        seq,
      )
    }
    const seedMember = (
      id: string,
      channelId: string,
      userId: string,
      relation = "access",
    ) =>
      execSql(
        `INSERT INTO community_channel_member (
          id, channel_id, user_id, relation, source, added_at, has_unread
        ) VALUES (?, ?, ?, ?, 'added', ?, 0)`,
        id,
        channelId,
        userId,
        relation,
        oldIso,
      )
    const seedMsg = (
      id: string,
      channelId: string,
      authorId: string,
      content: string,
      seq: number,
      embeds: string | null = null,
    ) =>
      execSql(
        `INSERT INTO community_message (
          id, channel_id, author_id, content, type, mention_type, reply_to_id,
          embeds, created_at, seq, client_nonce
        ) VALUES (?, ?, ?, ?, 'default', NULL, NULL, ?, ?, ?, NULL)`,
        id,
        channelId,
        authorId,
        content,
        embeds,
        nowIso,
        seq,
      )
    const seedCursor = (accountId: string, channelId: string, readSeq: number) =>
      execSql(
        `INSERT OR REPLACE INTO account_channel_cursor (
          account_id, channel_id, participating, floor_seq, read_seq,
          read_message_id, read_at, has_unread, updated_rev
        ) VALUES (?, ?, 1, 0, ?, NULL, ?, 0, 0)`,
        accountId,
        channelId,
        readSeq,
        nowIso,
      )

    seedUser("u-alice", "alice", "1001")
    seedUser("u-bob", "bob", "1002")
    seedUser("u-charlie", "charlie", "1003")
    seedUser("b-main", "maia", "2001", "u-alice")

    execSql(
      `INSERT INTO community_machine (
        id, user_id, display_name, hostname, platform, arch, os_release,
        daemon_version, available_runtimes, status, created_at, updated_at
      ) VALUES ('mach-1', 'u-alice', 'Mac', 'host', 'darwin', 'arm64', '24.0',
        '1.0.0', '[]', 'online', ?, ?)`,
      oldIso,
      oldIso,
    )
    execSql(
      `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES ('b-main', 'mach-1', 'claude', 1, ?)`,
      oldIso,
    )

    // srv-1 (studio#0042): hide_my_bots = 0 so bot_default_permission ('read'/'none') applies
    seedServer("srv-1", "studio", "0042", "u-alice")
    seedServerMember("sm-1-alice", "srv-1", "u-alice", "owner", 0)
    seedServerMember("sm-1-bob", "srv-1", "u-bob", "member", 0)
    seedServerMember("sm-1-charlie", "srv-1", "u-charlie", "member", 0)
    seedServerMember("sm-1-bot", "srv-1", "b-main", "member", 0)
    seedCategory("cat-1-pub", "srv-1", "Public", 0, 0)
    seedCategory("cat-1-priv", "srv-1", "Private", 1, 1)

    seedChan("ch-gen", "srv-1", "cat-1-pub", "general", "text", { pos: 0, lastSeq: 4 })
    seedChan("ch-digest", "srv-1", "cat-1-pub", "digest", "text", { pos: 1, lastSeq: 1 })
    seedChan("ch-ro", "srv-1", "cat-1-pub", "readonly", "text", {
      pos: 2,
      botPerm: "read",
      lastSeq: 1,
    })
    seedChan("ch-none", "srv-1", "cat-1-pub", "bot-none", "text", {
      pos: 3,
      botPerm: "none",
      lastSeq: 1,
    })
    seedChan("ch-secret", "srv-1", "cat-1-priv", "secret", "text", { pos: 4, lastSeq: 1 })
    seedMember("cm-secret-alice", "ch-secret", "u-alice")

    // srv-hidden (hidden#0099): hide_my_bots = 1
    seedServer("srv-hidden", "hidden", "0099", "u-charlie")
    seedServerMember("sm-h-charlie", "srv-hidden", "u-charlie", "owner", 1)
    seedServerMember("sm-h-alice", "srv-hidden", "u-alice", "member", 1)
    seedServerMember("sm-h-bot", "srv-hidden", "b-main", "member", 1)
    seedCategory("cat-h-pub", "srv-hidden", "Open", 0, 0)
    seedCategory("cat-h-priv", "srv-hidden", "Board", 1, 1)
    seedChan("ch-h-open", "srv-hidden", "cat-h-pub", "open", "text", { pos: 0, lastSeq: 1 })
    // Unattended private channel: b-main is member WITHOUT owner u-alice (hide_my_bots=1 blocks!)
    seedChan("ch-h-unattended", "srv-hidden", "cat-h-priv", "unattended", "text", {
      pos: 1,
      creator: "u-charlie",
      lastSeq: 1,
    })
    seedMember("cm-h-unatt-charlie", "ch-h-unattended", "u-charlie")
    seedMember("cm-h-unatt-bot", "ch-h-unattended", "b-main")

    // 1:1 DM between b-main and u-alice + DM side-thread
    seedChan("ch-dm-alice", null, null, null, "dm", { lastSeq: 1 })
    seedMember("cm-dm-a-1", "ch-dm-alice", "b-main")
    seedMember("cm-dm-a-2", "ch-dm-alice", "u-alice")
    seedMsg("msg-dm-1", "ch-dm-alice", "u-alice", "Private 1:1 DM note", 1)

    seedChan("ch-dm-alice-th", null, null, "DM thread", "thread", {
      parent: "ch-dm-alice",
      parentMsg: "msg-dm-1",
      lastSeq: 1,
    })
    seedMember("cm-dm-th-1", "ch-dm-alice-th", "b-main", "participant")
    seedMember("cm-dm-th-2", "ch-dm-alice-th", "u-alice", "participant")
    seedMsg("msg-dm-th-1", "ch-dm-alice-th", "u-alice", "Private DM thread note", 1)

    // Accepted friendship b-main <-> u-bob WITHOUT existing DM channel (for P1-1 test!)
    execSql(
      `INSERT INTO community_friendship (
        id, requester_id, addressee_id, status, needs_owner_approval,
        blocker_id, created_at, updated_at, resolved_at
      ) VALUES ('fr-bob', 'b-main', 'u-bob', 'accepted', NULL, NULL, ?, ?, ?)`,
      oldIso,
      oldIso,
      oldIso,
    )

    // Group DMs: gdm00001 (b-main is member) and gdm00002 (b-main is NOT member)
    seedChan("gdm00001", null, null, "Team GDM", "group_dm", { lastSeq: 2 })
    seedMember("cm-gdm-m-alice", "gdm00001", "u-alice")
    seedMember("cm-gdm-m-bot", "gdm00001", "b-main")
    seedMsg("msg-gdm-1", "gdm00001", "u-alice", "Team group note", 1)
    seedMsg("msg-gdm-2", "gdm00001", "u-alice", "Team group with DM attachment", 2)

    seedChan("gdm00002", null, null, "Other GDM", "group_dm", {
      creator: "u-charlie",
      lastSeq: 1,
    })
    seedMember("cm-gdm-f-charlie", "gdm00002", "u-charlie")
    seedMsg("msg-gdm-f-1", "gdm00002", "u-charlie", "Outsider group note", 1)

    // Messages in server channels
    seedMsg("msg-gen-1", "ch-gen", "u-alice", "Clean public update", 1)
    seedMsg("msg-gen-2", "ch-gen", "u-alice", "Has remote_clone attachment", 2)
    seedMsg("msg-gen-3", "ch-gen", "u-alice", "Has DM-origin Page", 3)
    seedMsg("msg-gen-4", "ch-gen", "u-charlie", "Has foreign Page", 4)
    seedMsg("msg-digest-1", "ch-digest", "u-alice", "Digest root post", 1)
    seedMsg("msg-ro-1", "ch-ro", "u-alice", "Read-only notice", 1)
    seedMsg("msg-none-1", "ch-none", "u-alice", "No-bot notice", 1)
    seedMsg("msg-secret-1", "ch-secret", "u-alice", "Top secret", 1)
    seedMsg("msg-h-open-1", "ch-h-open", "u-charlie", "Cross-server open update", 1)
    seedMsg("msg-h-unatt-1", "ch-h-unattended", "u-charlie", "Unattended private note", 1)

    // Attachments: att-pub (public channel), att-dm (DM/group_dm-only), plus unique Page archives
    execSql(
      `INSERT INTO community_attachment (
        id, uploader_id, r2_key, filename, content_type, size, created_at
      ) VALUES
        ('att-pub', 'u-alice', 'r2/pub.txt', 'pub.txt', 'text/plain', 32, ?),
        ('att-dm', 'u-alice', 'r2/dm.txt', 'dm.txt', 'text/plain', 32, ?),
        ('att-arch-pub', 'u-alice', 'r2/apub.tar', 'apub.tar', 'application/x-tar', 64, ?),
        ('att-arch-dm', 'u-alice', 'r2/adm.tar', 'adm.tar', 'application/x-tar', 64, ?),
        ('att-arch-for', 'u-charlie', 'r2/afor.tar', 'afor.tar', 'application/x-tar', 64, ?)`,
      oldIso,
      oldIso,
      oldIso,
      oldIso,
      oldIso,
    )
    execSql(
      `INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES
        ('msg-gen-1', 'att-pub', 0),
        ('msg-dm-1', 'att-dm', 0),
        ('msg-gdm-2', 'att-dm', 0)`,
    )

    // Pages: page-pub (household public), page-dm (household DM-origin), page-foreign (charlie)
    execSql(
      `INSERT INTO community_page (
        id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at
      ) VALUES
        ('page-pub', 'art-pub', 'att-arch-pub', 'u-alice', 'b-main', 'docs', 'Public Doc', ?),
        ('page-dm', 'art-dm', 'att-arch-dm', 'u-alice', 'b-main', 'docs', 'DM Doc', ?),
        ('page-foreign', 'art-for', 'att-arch-for', 'u-charlie', NULL, 'docs', 'Charlie Doc', ?)`,
      oldIso,
      oldIso,
      oldIso,
    )
    // Mark msg-gen-3 as forwarded so page-dm's ONLY non-forwarded binding is msg-dm-1 (DM-origin!)
    execSql(
      `UPDATE community_message SET embeds = ? WHERE id = 'msg-gen-3'`,
      JSON.stringify([{ kind: "forwarded_message", sourceKind: "dm", items: [] }]),
    )
    execSql(
      `INSERT INTO community_message_page (message_id, page_id) VALUES
        ('msg-gen-1', 'page-pub'),
        ('msg-dm-1', 'page-dm'),
        ('msg-gen-3', 'page-dm'),
        ('msg-gen-4', 'page-foreign')`,
    )

    // Align b-main cursors across readable targets
    seedCursor("b-main", "ch-digest", 1)
    seedCursor("b-main", "ch-dm-alice", 1)
    seedCursor("b-main", "gdm00001", 2)
    seedCursor("b-main", "ch-ro", 1)

    budgeted = createBudgetedD1(sqlite)
    const sharedDb = createDb(budgeted.d1)
    botBearer = (
      await queries.communityMachine.mintAgentRunnerKey(sharedDb, {
        userId: "u-alice",
        machineId: "mach-1",
        agentId: "b-main",
      })
    ).runnerKey

    env = {
      DB: budgeted.d1,
      BETTER_AUTH_SECRET: TEST_SECRET,
      BETTER_AUTH_URL: "http://localhost:3000",
      WS_INTERNAL_SECRET: "ws-secret",
      WS_DO_WORKER: {
        fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
          const body = typeof init?.body === "string" ? init.body : ""
          wsDoPayloads.push({ url, body })
          return new Response(
            JSON.stringify({ allowed: true, remaining: 99, sent: 1, failedUserIds: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }),
      },
    } as unknown as ApiEnv
  })

  beforeEach(() => {
    wsDoPayloads = []
    budgeted.reset()
  })

  afterAll(() => {
    sqlite.close()
  })

  it("enforces 1:1 DM & DM side-thread outward 403 and allows same-DM forward", async () => {
    const dmOut = await botForward({
      target: "/studio#0042/digest",
      messageRefs: ["/.dm/alice#1001#1"],
    })
    expect(dmOut.status).toBe(403)
    await expect(dmOut.json()).resolves.toMatchObject({ code: "DM_FORWARD_FORBIDDEN" })

    const dmThOut = await botForward({
      target: "/studio#0042/digest",
      messageRefs: ["/.dm/alice#1001/#1#1"],
    })
    expect(dmThOut.status).toBe(403)
    await expect(dmThOut.json()).resolves.toMatchObject({ code: "DM_FORWARD_FORBIDDEN" })

    const dmThToRoot = await botForward({
      target: "/.dm/alice#1001",
      messageRefs: ["/.dm/alice#1001/#1#1"],
    })
    expect(dmThToRoot.status).toBe(403)
    await expect(dmThToRoot.json()).resolves.toMatchObject({ code: "DM_FORWARD_FORBIDDEN" })

    const sameDm = await botForward({
      target: "/.dm/alice#1001",
      messageRefs: ["/.dm/alice#1001#1"],
    })
    await flushWaitUntil()
    expect(sameDm.status).toBe(200)
  })

  it("enforces BotPolicy read-only target 403 and unreadable source 404 anti-oracle", async () => {
    const roTarget = await botForward({
      target: "/studio#0042/readonly",
      messageRefs: ["/studio#0042/general#1"],
    })
    expect(roTarget.status).toBe(403)

    const noneTarget = await botForward({
      target: "/studio#0042/bot-none",
      messageRefs: ["/studio#0042/general#1"],
    })
    expect(noneTarget.status).toBe(404)

    const secretSource = await botForward({
      target: "/studio#0042/digest",
      messageRefs: ["/studio#0042/secret#1"],
    })
    expect(secretSource.status).toBe(404)

    const noneSource = await botForward({
      target: "/studio#0042/digest",
      messageRefs: ["/studio#0042/bot-none#1"],
    })
    expect(noneSource.status).toBe(404)
  })

  it("rejects DM attachment/Page & foreign Page with 0 channels created on missing DM/thread", async () => {
    const channelsBefore = countRows("community_channel")
    const messagesBefore = countRows("community_message")

    // Blocked DM/group_dm-origin attachment to NON-EXISTENT DM (/.dm/bob#1002) -> 403, 0 channels!
    const attToNewDm = await botForward({
      target: "/.dm/bob#1002",
      messageRefs: ["/.group/gdm00001#2"],
    })
    expect(attToNewDm.status).toBe(403)
    await expect(attToNewDm.json()).resolves.toMatchObject({
      code: "ATTACHMENT_FORWARD_FORBIDDEN",
    })

    // Blocked DM-origin Page to NON-EXISTENT side-thread (/studio#0042/digest/#1) -> 403, 0 threads!
    const pageToNewThread = await botForward({
      target: "/studio#0042/digest/#1",
      messageRefs: ["/studio#0042/general#3"],
    })
    expect(pageToNewThread.status).toBe(403)
    await expect(pageToNewThread.json()).resolves.toMatchObject({
      code: "PAGE_FORWARD_FORBIDDEN",
      error: queries.communityPage.BOT_PAGE_PUBLISH_FORBIDDEN_ERROR,
    })

    // Blocked foreign-household Page -> 403 with accurate non-DM error copy
    const foreignPage = await botForward({
      target: "/studio#0042/digest",
      messageRefs: ["/studio#0042/general#4"],
    })
    expect(foreignPage.status).toBe(403)
    await expect(foreignPage.json()).resolves.toMatchObject({
      code: "PAGE_FORWARD_FORBIDDEN",
      error: "Page cannot be published to this channel",
    })

    await flushWaitUntil()
    expect(countRows("community_channel")).toBe(channelsBefore)
    expect(countRows("community_message")).toBe(messagesBefore)
    expect(wsDoPayloads.some((p) => p.body.includes("CHANNEL_CREATE"))).toBe(false)

    // Clean server attachment + household Page forwards atomically with real SQL bindings
    const clean = await botForward({
      target: "/studio#0042/digest",
      messageRefs: ["/studio#0042/general#1"],
      comment: "Clean digest",
    })
    await flushWaitUntil()
    expect(clean.status).toBe(200)
    const sent = (await clean.json()) as { state: string; message: { id?: string; seq: string } }
    expect(sent.state).toBe("sent")
    const latestMsg = sqlite
      .prepare(
        `SELECT id FROM community_message WHERE channel_id = 'ch-digest' ORDER BY seq DESC LIMIT 1`,
      )
      .get() as { id: string }
    const attLinks = sqlite
      .prepare(`SELECT attachment_id FROM community_message_attachment WHERE message_id = ?`)
      .all(latestMsg.id) as Array<{ attachment_id: string }>
    const pageLinks = sqlite
      .prepare(`SELECT page_id FROM community_message_page WHERE message_id = ?`)
      .all(latestMsg.id) as Array<{ page_id: string }>
    expect(attLinks.map((r) => r.attachment_id)).toEqual(["att-pub"])
    expect(pageLinks.map((r) => r.page_id)).toEqual(["page-pub"])

    // Clean message forwarded to non-existent DM (/.dm/bob#1002) creates DM only AFTER authz passes
    const cleanToNewDm = await botForward({
      target: "/.dm/bob#1002",
      messageRefs: ["/studio#0042/general#1"],
    })
    await flushWaitUntil()
    expect(cleanToNewDm.status).toBe(200)
    expect(countRows("community_channel")).toBe(channelsBefore + 1)
  })

  it("enforces hide_my_bots=1 cross-server and Group DM anti-oracle boundaries", async () => {
    // Unattended private channel under hide_my_bots=1 -> 404 anti-oracle (same as missing)
    const unattended = await botForward({
      target: "/studio#0042/digest",
      messageRefs: ["/hidden#0099/unattended#1"],
    })
    expect(unattended.status).toBe(404)

    // Non-member Group DM -> 404 anti-oracle
    const foreignGdm = await botForward({
      target: "/studio#0042/digest",
      messageRefs: ["/.group/gdm00002#1"],
    })
    expect(foreignGdm.status).toBe(404)

    // Cross-server forward from hidden#0099/open -> studio#0042/digest suppresses sourceLabel/Ref
    const crossServer = await botForward({
      target: "/studio#0042/digest",
      messageRefs: ["/hidden#0099/open#1"],
      seenUpToSeq: 2,
    })
    await flushWaitUntil()
    expect(crossServer.status).toBe(200)
    const crossRow = sqlite
      .prepare(
        `SELECT embeds FROM community_message WHERE channel_id = 'ch-digest' ORDER BY seq DESC LIMIT 1`,
      )
      .get() as { embeds: string }
    const crossEmbed = JSON.parse(crossRow.embeds)[0] as {
      sourceKind: string
      sourceLabel?: string
      sourceRef?: string
    }
    expect(crossEmbed.sourceKind).toBe("channel")
    expect(crossEmbed.sourceLabel).toBeUndefined()
    expect(crossEmbed.sourceRef).toBeUndefined()

    // Member Group DM forward -> suppresses sourceLabel/sourceRef
    const memberGdm = await botForward({
      target: "/studio#0042/digest",
      messageRefs: ["/.group/gdm00001#1"],
      seenUpToSeq: 3,
    })
    await flushWaitUntil()
    expect(memberGdm.status).toBe(200)
    const gdmRow = sqlite
      .prepare(
        `SELECT embeds FROM community_message WHERE channel_id = 'ch-digest' ORDER BY seq DESC LIMIT 1`,
      )
      .get() as { embeds: string }
    const gdmEmbed = JSON.parse(gdmRow.embeds)[0] as {
      sourceKind: string
      sourceLabel?: string
      sourceRef?: string
    }
    expect(gdmEmbed.sourceKind).toBe("group_dm")
    expect(gdmEmbed.sourceLabel).toBeUndefined()
    expect(gdmEmbed.sourceRef).toBeUndefined()
  })
})
