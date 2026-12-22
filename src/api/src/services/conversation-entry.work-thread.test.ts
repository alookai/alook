import { afterEach, describe, expect, it, vi } from "vitest"
import { CommunityConversationEntryReadSchema } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import { readCommunityConversationEntry } from "./conversation-entry"
import { loadCommittedMessageCore, resolveAudienceAndWake } from "./message-dispatcher-core"
import { parseCommunityMessageWindow } from "./message-window"
import { resolveMessageTarget, resolveTargetForMember } from "./resolve-ref"

const openDbs: Array<{ sqlite: { close(): void } }> = []

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.sqlite.close()
  }
})

describe("readCommunityConversationEntry work_thread New boundary", () => {
  it("resolves work_thread New boundary to the first unread assistant work_turn message", async () => {
    const store = createMigratedDb()
    openDbs.push(store)
    const stamp = "2026-11-04T00:10:00.000Z"

    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?)',
      )
      .run("viewer", "viewer@example.test", "Viewer", "0001", stamp, stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('wt-entry',NULL,'Work Entry','work_thread','',0,0,3,?,'viewer')",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('wt-m1','viewer','Prompt 1','default','wt-entry',1,'user-1',NULL,?)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('wt-m2','viewer','Prompt 2','default','wt-entry',2,'user-2',NULL,?)",
      )
      .run("2026-11-04T00:10:01.000Z")
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,author_role,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('wt-m3','viewer','work_agent','Assistant done','default','wt-entry',3,'srv:work-turn:t-1',?,?)",
      )
      .run(
        JSON.stringify([{ kind: "work_turn", turnId: "t-1", runtime: "claude", status: "completed", blocks: [] }]),
        "2026-11-04T00:10:02.000Z",
      )
    store.sqlite
      .prepare(
        "INSERT OR REPLACE INTO account_channel_cursor (account_id,channel_id,participating,floor_seq,read_seq,read_message_id,read_at,has_unread,updated_rev) VALUES ('viewer','wt-entry',1,0,1,'wt-m1',?,1,0)",
      )
      .run(stamp)

    const resolved = await resolveMessageTarget(store.db, "viewer", { id: "wt-entry" }, "human")
    if (!resolved.ok) throw new Error(JSON.stringify(resolved))

    const result = await readCommunityConversationEntry(store.db, {
      viewerId: "viewer",
      target: resolved.value,
      window: parseCommunityMessageWindow(new URLSearchParams()),
      preferTail: true,
    })
    if (!result.ok) throw new Error(JSON.stringify(result))

    expect(result.entry.newBoundary).toEqual({
      afterSeq: 1,
      target: { id: "wt-m3", channelId: "wt-entry", seq: 3, authorId: "viewer" },
    })
    expect(CommunityConversationEntryReadSchema.parse(result.entry)).toEqual(result.entry)
  })

  it("retains the owner in real-time unread.bump audience for work_thread approval cards while still excluding normal owner messages", async () => {
    const store = createMigratedDb()
    openDbs.push(store)
    const stamp = "2026-11-04T00:10:00.000Z"

    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?)',
      )
      .run("owner", "owner@example.test", "Owner", "0001", stamp, stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('wt-approval',NULL,'Work Approval','work_thread','',0,0,2,?,'owner')",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel_member (id,channel_id,user_id,relation,source,added_at) VALUES ('ccm-owner','wt-approval','owner','access','added',?)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('wt-u1','owner','Create bot','default','wt-approval',1,'user-1',NULL,?)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT OR REPLACE INTO account_channel_cursor (account_id,channel_id,participating,floor_seq,read_seq,read_message_id,read_at,has_unread,updated_rev) VALUES ('owner','wt-approval',1,0,1,'wt-u1',?,1,0)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('wt-app1','owner','','bot_creation_request','wt-approval',2,NULL,NULL,?)",
      )
      .run("2026-11-04T00:10:01.000Z")

    const userCore = await loadCommittedMessageCore(store.db, "wt-u1", {})
    await userCore.replyTargetPromise
    expect(userCore.notificationUserIds).not.toContain("owner")

    const approvalCore = await loadCommittedMessageCore(store.db, "wt-app1", {})
    await approvalCore.replyTargetPromise
    expect(approvalCore.notificationUserIds).toContain("owner")

    const audience = await resolveAudienceAndWake(store.db, approvalCore)
    expect([...audience.unreadPlainUserIds, ...audience.unreadPassiveUserIds]).toContain("owner")
    expect(audience.unreadPassiveUserIds).toContain("owner")
  })

  it("includes the owner in real-time content and unread.bump audience for legacy pre-PR#2157 work_threads without an owner channel_member row", async () => {
    const store = createMigratedDb()
    openDbs.push(store)
    const stamp = "2026-11-04T00:10:00.000Z"

    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","isBot","ownerUserId","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?,?,?)',
      )
      .run("owner", "owner@example.test", "Owner", "0001", 0, null, stamp, stamp)
    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","isBot","ownerUserId","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?,?,?)',
      )
      .run("bot-1", "bot1@example.test", "HelperBot", "2001", 1, "owner", stamp, stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('wt-legacy',NULL,'Legacy Work','work_thread','',0,0,3,?,'owner')",
      )
      .run(stamp)
    // Only the invited bot has a channel_member row (simulates pre-PR#2157 thread with no owner access row)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel_member (id,channel_id,user_id,relation,source,added_at) VALUES ('ccm-bot','wt-legacy','bot-1','access','added',?)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('wt-leg-u1','owner','Check status','default','wt-legacy',1,'user-1',NULL,?)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT OR REPLACE INTO account_channel_cursor (account_id,channel_id,participating,floor_seq,read_seq,read_message_id,read_at,has_unread,updated_rev) VALUES ('owner','wt-legacy',1,0,1,'wt-leg-u1',?,1,0)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('wt-leg-b1','bot-1','Audit passed','default','wt-legacy',2,'bot-1',NULL,?)",
      )
      .run("2026-11-04T00:10:01.000Z")
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('wt-leg-app1','owner','','bot_creation_request','wt-legacy',3,NULL,NULL,?)",
      )
      .run("2026-11-04T00:10:02.000Z")

    const ownerMsgCore = await loadCommittedMessageCore(store.db, "wt-leg-u1", {})
    await ownerMsgCore.replyTargetPromise
    expect(ownerMsgCore.contentUserIds).toContain("owner")
    expect(ownerMsgCore.notificationUserIds).not.toContain("owner")

    const botMsgCore = await loadCommittedMessageCore(store.db, "wt-leg-b1", {})
    await botMsgCore.replyTargetPromise
    expect(botMsgCore.contentUserIds).toContain("owner")
    expect(botMsgCore.notificationUserIds).toContain("owner")
    const botAudience = await resolveAudienceAndWake(store.db, botMsgCore)
    expect([...botAudience.unreadPlainUserIds, ...botAudience.unreadPassiveUserIds]).toContain("owner")

    const approvalCore = await loadCommittedMessageCore(store.db, "wt-leg-app1", {})
    await approvalCore.replyTargetPromise
    expect(approvalCore.contentUserIds).toContain("owner")
    expect(approvalCore.notificationUserIds).toContain("owner")
    const approvalAudience = await resolveAudienceAndWake(store.db, approvalCore)
    expect([...approvalAudience.unreadPlainUserIds, ...approvalAudience.unreadPassiveUserIds]).toContain("owner")
  })

  it("allows work_thread owner in resolveTargetForMember without an access membership row (P2-1)", async () => {
    const store = createMigratedDb()
    openDbs.push(store)
    const stamp = "2026-11-04T00:10:00.000Z"
    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","isBot","ownerUserId","createdAt","updatedAt") VALUES (?,?,?,?,null,0,0,null,?,?)',
      )
      .run("owner", "owner@example.test", "Owner", "0001", stamp, stamp)
    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","isBot","ownerUserId","createdAt","updatedAt") VALUES (?,?,?,?,null,0,0,null,?,?)',
      )
      .run("stranger", "stranger@example.test", "Stranger", "0002", stamp, stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('wt-owner-no-acc',NULL,'Work','work_thread','',0,0,0,?,'owner')",
      )
      .run(stamp)

    const ownerRes = await resolveTargetForMember(store.db, "owner", "/.work/wt-owner-no-acc")
    expect(ownerRes).toEqual({
      kind: "channel",
      channelId: "wt-owner-no-acc",
      canonicalRef: "/.work/wt-owner-no-acc",
    })

    const strangerRes = await resolveTargetForMember(store.db, "stranger", "/.work/wt-owner-no-acc")
    expect(strangerRes).toEqual({ error: 404, message: "work thread not found" })
  })

  it("includes access.isPrivate on server channel and child thread conversation entries", async () => {
    const store = createMigratedDb()
    openDbs.push(store)
    const stamp = "2026-11-04T00:10:00.000Z"

    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?)',
      )
      .run("viewer", "viewer@example.test", "Viewer", "0001", stamp, stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_server (id,name,discriminator,description,owner_id,created_at) VALUES ('srv-priv','Guild','1001','','viewer',?)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_server_member (id,server_id,user_id,role,joined_at) VALUES ('sm-1','srv-priv','viewer','owner',?)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_category (id,server_id,name,position,private) VALUES ('cat-pub','srv-priv','Public',0,0), ('cat-priv','srv-priv','Secret',1,1)",
      )
      .run()
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,category_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('ch-pub','srv-priv','cat-pub','general','text','',0,0,0,?,'viewer'), ('ch-priv','srv-priv','cat-priv','secret','text','',1,0,0,?,'viewer')",
      )
      .run(stamp, stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,category_id,parent_channel_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('th-priv','srv-priv','cat-priv','ch-priv','side-thread','thread','',0,0,0,?,'viewer')",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel_member (id,channel_id,user_id,relation,source,added_at) VALUES ('ccm-priv','ch-priv','viewer','access','added',?)",
      )
      .run(stamp)

    for (const [channelId, expectedPrivate] of [["ch-pub", false], ["ch-priv", true], ["th-priv", true]] as const) {
      const resolved = await resolveMessageTarget(store.db, "viewer", { id: channelId }, "human")
      if (!resolved.ok) throw new Error(JSON.stringify(resolved))
      const result = await readCommunityConversationEntry(store.db, {
        viewerId: "viewer",
        target: resolved.value,
        window: parseCommunityMessageWindow(new URLSearchParams()),
        preferTail: true,
      })
      if (!result.ok) throw new Error(JSON.stringify(result))
      expect(result.entry.access.isPrivate).toBe(expectedPrivate)
      expect(CommunityConversationEntryReadSchema.parse(result.entry)).toEqual(result.entry)
    }
  })
})
