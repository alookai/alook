import { afterEach, describe, expect, it } from "vitest"
import { CommunityConversationEntryReadSchema } from "@alook/shared"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import { readCommunityConversationEntry } from "./conversation-entry"
import { loadCommittedMessageCore, resolveAudienceAndWake } from "./message-dispatcher-core"
import { parseCommunityMessageWindow } from "./message-window"
import { resolveMessageTarget } from "./resolve-ref"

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
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('wt-m3','viewer','Assistant done','default','wt-entry',3,'srv:work-turn:t-1',?,?)",
      )
      .run(
        JSON.stringify([{ kind: "work_turn", turnId: "t-1", runtime: "claude", status: "completed", blocks: [] }]),
        "2026-11-04T00:10:02.000Z",
      )
    store.sqlite
      .prepare(
        "INSERT INTO community_read_state (id,user_id,channel_id,last_read_at,last_read_message_id,last_read_seq) VALUES ('read-wt','viewer','wt-entry',?,'wt-m1',1)",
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
        "INSERT INTO community_read_state (id,user_id,channel_id,last_read_at,last_read_message_id,last_read_seq) VALUES ('read-owner','owner','wt-approval',?,'wt-u1',1)",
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
})
