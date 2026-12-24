import { afterEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, CommunityConversationEntryReadSchema, extractBotTriggerRequestEmbed, type CommunityMessageResource } from "@alook/shared"
import { type Database } from "@alook/shared/db"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import { readCommunityConversationEntry } from "./conversation-entry"
import { hydrateBrowserMessage, loadCommittedMessageCore, resolveAudienceAndWake } from "./message-dispatcher-core"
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

  it.each(["batched", "non-batched"] as const)(
    "hydrates and validates all owner-authored work_thread newBoundary.target shapes (%s) without ZodError",
    async (mode) => {
      const store = createMigratedDb()
      openDbs.push(store)
      const db: Database =
        mode === "batched"
          ? store.db
          : new Proxy(store.db, {
              get(target, prop, receiver) {
                if (prop === "batch") return undefined
                return Reflect.get(target, prop, receiver)
              },
            })
      const stamp = "2026-11-04T00:10:00.000Z"

      store.sqlite
        .prepare(
          'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?)',
        )
        .run("viewer", "viewer@example.test", "Viewer", "0001", stamp, stamp)

      const scenarios: Array<{
        channelId: string
        messageId: string
        authorRole: "member" | "work_agent"
        type: string
        content: string
        clientNonce: string | null
        seedRequest?: () => void
        assertMessage: (msg: CommunityMessageResource) => void
      }> = [
        {
          channelId: "wt-bot-create",
          messageId: "m-bot-create",
          authorRole: "work_agent",
          type: "bot_creation_request",
          content: "Request to create 1 bot",
          clientNonce: "bot-creation:req-bc-1",
          seedRequest: () => {
            store.sqlite
              .prepare(
                "INSERT INTO community_bot_creation_request (id,requester_id,owner_id,channel_id,message_id,status,bots,created_at) VALUES (?,?,?,?,?,'pending',?,?)",
              )
              .run(
                "req-bc-1",
                "viewer",
                "viewer",
                "wt-bot-create",
                "m-bot-create",
                JSON.stringify([{
                  itemId: "item-1",
                  name: "Helper",
                  description: "Assists",
                  model: "claude-sonnet-4-6",
                  reasoningEffort: "medium",
                  backendId: "claude",
                  reason: "Help",
                  machineId: "mach-1",
                  machineName: "Dev",
                  createdBot: null,
                }]),
                stamp,
              )
          },
          assertMessage: (msg) => {
            expect(msg.authorRole).toBe("work_agent")
            expect(msg.botCreation?.requestId).toBe("req-bc-1")
          },
        },
        {
          channelId: "wt-orphan-create",
          messageId: "m-orphan-create",
          authorRole: "member",
          type: "bot_creation_request",
          content: "Orphaned approval card",
          clientNonce: null,
          assertMessage: (msg) => {
            expect(msg.authorRole).toBe("work_agent")
            expect(msg.botCreation).toBeUndefined()
          },
        },
        {
          channelId: "wt-srv-setup",
          messageId: "m-srv-setup",
          authorRole: "work_agent",
          type: "server_setup_request",
          content: "Request to setup server",
          clientNonce: "server-setup:req-ss-1",
          seedRequest: () => {
            store.sqlite
              .prepare(
                "INSERT INTO community_server_setup_request (id,requester_id,owner_id,channel_id,message_id,status,spec,created_at) VALUES (?,?,?,?,?,'pending',?,?)",
              )
              .run(
                "req-ss-1",
                "viewer",
                "viewer",
                "wt-srv-setup",
                "m-srv-setup",
                JSON.stringify({
                  name: "Ops",
                  slug: "ops",
                  description: "",
                  reason: "Team",
                  members: [{
                    userId: "viewer",
                    name: "Viewer",
                    discriminator: "0001",
                    isBot: false,
                    isOwner: true,
                  }],
                  categories: [{
                    name: "General",
                    private: false,
                    channels: [{ name: "general", type: "text" }],
                  }],
                }),
                stamp,
              )
          },
          assertMessage: (msg) => {
            expect(msg.authorRole).toBe("work_agent")
            expect(msg.serverSetup?.requestId).toBe("req-ss-1")
          },
        },
        {
          channelId: "wt-trg-webhook",
          messageId: "m-trg-webhook",
          authorRole: "work_agent",
          type: "bot_trigger_request",
          content: "Webhook trigger request",
          clientNonce: "bot-trigger:req-tw-1",
          seedRequest: () => {
            store.sqlite
              .prepare(
                "INSERT INTO community_bot_trigger_request (id,requester_id,owner_id,channel_id,message_id,status,spec,created_at) VALUES (?,?,?,?,?,'pending',?,?)",
              )
              .run(
                "req-tw-1",
                "viewer",
                "viewer",
                "wt-trg-webhook",
                "m-trg-webhook",
                JSON.stringify({
                  action: "create",
                  provider: "github",
                  category: "webhook",
                  transport: "cloud_webhook",
                  targetTriggerId: null,
                  targetName: "PR Hook",
                  reason: "Track PRs",
                }),
                stamp,
              )
          },
          assertMessage: (msg) => {
            expect(msg.authorRole).toBe("work_agent")
            expect(msg.botTrigger?.requestId).toBe("req-tw-1")
          },
        },
        {
          channelId: "wt-trg-email",
          messageId: "m-trg-email",
          authorRole: "work_agent",
          type: "bot_trigger_request",
          content: "Email trigger request",
          clientNonce: "bot-trigger:req-te-1",
          seedRequest: () => {
            store.sqlite
              .prepare(
                "INSERT INTO community_bot_trigger_request (id,requester_id,owner_id,channel_id,message_id,status,spec,created_at) VALUES (?,?,?,?,?,'pending',?,?)",
              )
              .run(
                "req-te-1",
                "viewer",
                "viewer",
                "wt-trg-email",
                "m-trg-email",
                JSON.stringify({
                  action: "create",
                  provider: "gmail",
                  category: "email",
                  transport: "daemon_poll",
                  targetTriggerId: null,
                  targetName: "Inbox",
                  reason: "Watch inbox",
                }),
                stamp,
              )
          },
          assertMessage: (msg) => {
            expect(msg.authorRole).toBe("work_agent")
            expect(msg.botTrigger).toBeUndefined()
            expect(extractBotTriggerRequestEmbed(msg.embeds)?.requestId).toBe("req-te-1")
          },
        },
        {
          channelId: "wt-plain-agent",
          messageId: "m-plain-agent",
          authorRole: "work_agent",
          type: "default",
          content: "Non-embed work agent reply",
          clientNonce: "srv:work-turn:turn-no-embed",
          assertMessage: (msg) => {
            expect(msg.authorRole).toBe("work_agent")
            expect(msg.clientNonce).toBeNull()
            expect(msg.embeds).toBeUndefined()
          },
        },
      ]

      for (const scenario of scenarios) {
        store.sqlite
          .prepare(
            "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,last_seq,last_visible_seq,created_at,creator_id) VALUES (?,NULL,?,'work_thread','',0,0,2,2,2,?,'viewer')",
          )
          .run(scenario.channelId, scenario.channelId, stamp)
        store.sqlite
          .prepare(
            "INSERT INTO community_message (id,author_id,author_role,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES (?,'viewer','member','Prompt','default',?,1,?,NULL,?)",
          )
          .run(`${scenario.channelId}-p1`, scenario.channelId, `${scenario.channelId}-p1`, stamp)
        store.sqlite
          .prepare(
            "INSERT INTO community_message (id,author_id,author_role,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES (?,'viewer',?,?,?,?,2,?,NULL,?)",
          )
          .run(
            scenario.messageId,
            scenario.authorRole,
            scenario.content,
            scenario.type,
            scenario.channelId,
            scenario.clientNonce,
            "2026-11-04T00:10:01.000Z",
          )
        scenario.seedRequest?.()
        store.sqlite
          .prepare(
            "INSERT OR REPLACE INTO account_channel_cursor (account_id,channel_id,participating,floor_seq,read_seq,read_message_id,read_at,has_unread,updated_rev) VALUES ('viewer',?,1,0,1,?,?,1,0)",
          )
          .run(scenario.channelId, `${scenario.channelId}-p1`, stamp)

        const resolved = await resolveMessageTarget(db, "viewer", { id: scenario.channelId }, "human")
        if (!resolved.ok) throw new Error(JSON.stringify(resolved))

        const result = await readCommunityConversationEntry(db, {
          viewerId: "viewer",
          target: resolved.value,
          window: parseCommunityMessageWindow(new URLSearchParams()),
          preferTail: true,
        })
        if (!result.ok) throw new Error(JSON.stringify(result))

        expect(result.entry.newBoundary).toEqual({
          afterSeq: 1,
          target: { id: scenario.messageId, channelId: scenario.channelId, seq: 2, authorId: "viewer" },
        })
        const promptMsg = result.entry.messages.find((m) => m.id === `${scenario.channelId}-p1`)
        expect(promptMsg?.authorRole).toBeUndefined()
        const targetMsg = result.entry.messages.find((m) => m.id === scenario.messageId)
        expect(targetMsg).toBeDefined()
        scenario.assertMessage(targetMsg!)
        expect(CommunityConversationEntryReadSchema.parse(result.entry)).toEqual(result.entry)
      }
    },
  )

  it("emits authorRole work_agent and hydrates work_thread bot_trigger_request cards on MESSAGE_CREATE WS broadcast", async () => {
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
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,last_seq,last_visible_seq,created_at,creator_id) VALUES ('wt-ws',NULL,'WS Work','work_thread','',0,0,4,4,4,?,'owner')",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,author_role,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('ws-u1','owner','member','Prompt','default','wt-ws',1,'u-1',NULL,?)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,author_role,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('ws-a1','owner','work_agent','Plain turn','default','wt-ws',2,'srv:work-turn:t-ws',NULL,?)",
      )
      .run("2026-11-04T00:10:01.000Z")
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,author_role,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('ws-tw1','owner','work_agent','Webhook card','bot_trigger_request','wt-ws',3,'bot-trigger:req-ws-w',NULL,?)",
      )
      .run("2026-11-04T00:10:02.000Z")
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,author_role,content,type,channel_id,seq,client_nonce,embeds,created_at) VALUES ('ws-te1','owner','work_agent','Email card','bot_trigger_request','wt-ws',4,'bot-trigger:req-ws-e',NULL,?)",
      )
      .run("2026-11-04T00:10:03.000Z")
    store.sqlite
      .prepare(
        "INSERT INTO community_bot_trigger_request (id,requester_id,owner_id,channel_id,message_id,status,spec,created_at) VALUES ('req-ws-w','owner','owner','wt-ws','ws-tw1','pending',?,?), ('req-ws-e','owner','owner','wt-ws','ws-te1','pending',?,?)",
      )
      .run(
        JSON.stringify({
          action: "create",
          provider: "github",
          category: "webhook",
          transport: "cloud_webhook",
          targetTriggerId: null,
          targetName: "WS Hook",
          reason: "Watch",
        }),
        stamp,
        JSON.stringify({
          action: "create",
          provider: "gmail",
          category: "email",
          transport: "daemon_poll",
          targetTriggerId: null,
          targetName: "WS Mail",
          reason: "Watch mail",
        }),
        stamp,
      )

    const userCore = await loadCommittedMessageCore(store.db, "ws-u1", {})
    const userHydrated = await hydrateBrowserMessage(store.db, userCore, BUSINESS_SCHEMA_VERSION)
    expect(userHydrated.messageEvent.message.authorRole).toBeUndefined()

    const agentCore = await loadCommittedMessageCore(store.db, "ws-a1", {})
    const agentHydrated = await hydrateBrowserMessage(store.db, agentCore, BUSINESS_SCHEMA_VERSION)
    expect(agentHydrated.messageEvent.message.authorRole).toBe("work_agent")
    expect(agentHydrated.messageEvent.message.clientNonce).toBeNull()

    const webhookCore = await loadCommittedMessageCore(store.db, "ws-tw1", {})
    const webhookHydrated = await hydrateBrowserMessage(store.db, webhookCore, BUSINESS_SCHEMA_VERSION)
    expect(webhookHydrated.messageEvent.message.authorRole).toBe("work_agent")
    expect(webhookHydrated.messageEvent.message.botTrigger?.requestId).toBe("req-ws-w")

    const emailCore = await loadCommittedMessageCore(store.db, "ws-te1", {})
    const emailHydrated = await hydrateBrowserMessage(store.db, emailCore, BUSINESS_SCHEMA_VERSION)
    expect(emailHydrated.messageEvent.message.authorRole).toBe("work_agent")
    expect(emailHydrated.messageEvent.message.botTrigger).toBeUndefined()
    expect(extractBotTriggerRequestEmbed(emailHydrated.messageEvent.message.embeds)?.requestId).toBe("req-ws-e")
  })

  it("skips legacy thread_created rows (projected as wire type system) when resolving peer newBoundary.target", async () => {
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
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?)',
      )
      .run("peer", "peer@example.test", "Peer", "0002", stamp, stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_server (id,name,discriminator,owner_id,created_at) VALUES ('srv-tc','Test','0001','viewer',?)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_server_member (id,server_id,user_id,role,joined_at) VALUES ('sm-v','srv-tc','viewer','owner',?), ('sm-p','srv-tc','peer','member',?)",
      )
      .run(stamp, stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,last_seq,last_visible_seq,created_at,creator_id) VALUES ('ch-tc-only','srv-tc','tc-only','text','',0,0,2,2,2,?,'viewer'), ('ch-tc-next','srv-tc','tc-next','text','',1,0,3,3,3,?,'viewer')",
      )
      .run(stamp, stamp)

    // Case 1: only a legacy thread_created row exists after lastReadSeq -> newBoundary.target must be null (no 500)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES ('tc-o1','viewer','Hi','default','ch-tc-only',1,?), ('tc-o2','peer','Started thread','thread_created','ch-tc-only',2,?)",
      )
      .run(stamp, "2026-11-04T00:10:01.000Z")
    store.sqlite
      .prepare(
        "INSERT INTO account_channel_cursor (account_id,channel_id,participating,floor_seq,read_seq,read_message_id,read_at,has_unread,updated_rev) VALUES ('viewer','ch-tc-only',1,0,1,'tc-o1',?,1,0)",
      )
      .run(stamp)

    // Case 2: legacy thread_created at seq 2 followed by normal peer chat at seq 3 -> newBoundary.target skips seq 2 and lands on seq 3
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES ('tc-n1','viewer','Hi','default','ch-tc-next',1,?), ('tc-n2','peer','Started thread','thread_created','ch-tc-next',2,?), ('tc-n3','peer','Hello after thread','default','ch-tc-next',3,?)",
      )
      .run(stamp, "2026-11-04T00:10:01.000Z", "2026-11-04T00:10:02.000Z")
    store.sqlite
      .prepare(
        "INSERT INTO account_channel_cursor (account_id,channel_id,participating,floor_seq,read_seq,read_message_id,read_at,has_unread,updated_rev) VALUES ('viewer','ch-tc-next',1,0,1,'tc-n1',?,1,0)",
      )
      .run(stamp)

    const resolvedOnly = await resolveMessageTarget(store.db, "viewer", { id: "ch-tc-only" }, "human")
    if (!resolvedOnly.ok) throw new Error(JSON.stringify(resolvedOnly))
    const onlyResult = await readCommunityConversationEntry(store.db, {
      viewerId: "viewer",
      target: resolvedOnly.value,
      window: parseCommunityMessageWindow(new URLSearchParams()),
      preferTail: true,
    })
    if (!onlyResult.ok) throw new Error(JSON.stringify(onlyResult))
    expect(onlyResult.entry.newBoundary).toEqual({ afterSeq: 1, target: null })
    expect(onlyResult.entry.messages.find((m) => m.id === "tc-o2")).toMatchObject({
      type: "system",
      systemKind: "thread",
    })
    expect(CommunityConversationEntryReadSchema.parse(onlyResult.entry)).toEqual(onlyResult.entry)

    const resolvedNext = await resolveMessageTarget(store.db, "viewer", { id: "ch-tc-next" }, "human")
    if (!resolvedNext.ok) throw new Error(JSON.stringify(resolvedNext))
    const nextResult = await readCommunityConversationEntry(store.db, {
      viewerId: "viewer",
      target: resolvedNext.value,
      window: parseCommunityMessageWindow(new URLSearchParams()),
      preferTail: true,
    })
    if (!nextResult.ok) throw new Error(JSON.stringify(nextResult))
    expect(nextResult.entry.newBoundary).toEqual({
      afterSeq: 1,
      target: { id: "tc-n3", channelId: "ch-tc-next", seq: 3, authorId: "peer" },
    })
    expect(nextResult.entry.messages.find((m) => m.id === "tc-n2")).toMatchObject({
      type: "system",
      systemKind: "thread",
    })
    expect(CommunityConversationEntryReadSchema.parse(nextResult.entry)).toEqual(nextResult.entry)
  })

  it("includes pinnedMessageIds for server channels in batched and fallback entry reads and omits them for work_thread and forum channels", async () => {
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
        "INSERT INTO community_server (id,name,discriminator,owner_id,created_at) VALUES ('srv-pins','Pin Server','0002','viewer',?)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_server_member (id,server_id,user_id,role,joined_at) VALUES ('sm-pins-v','srv-pins','viewer','owner',?)",
      )
      .run(stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,last_seq,last_visible_seq,created_at,creator_id) VALUES ('ch-pins','srv-pins','general','text','',0,0,2,2,2,?,'viewer'), ('ch-forum-pins','srv-pins','forum','forum','',1,0,0,0,0,?,'viewer'), ('wt-no-pins',NULL,'work','work_thread','',0,0,0,0,0,?,'viewer')",
      )
      .run(stamp, stamp, stamp)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES ('mp-1','viewer','Pinned root','default','ch-pins',1,?), ('mp-2','viewer','Latest reply','default','ch-pins',2,?)",
      )
      .run(stamp, "2026-11-04T00:10:01.000Z")
    store.sqlite
      .prepare(
        "INSERT INTO community_pin (id,channel_id,message_id,pinned_by,created_at) VALUES ('pin-1','ch-pins','mp-1','viewer',?)",
      )
      .run(stamp)

    const resolved = await resolveMessageTarget(store.db, "viewer", { id: "ch-pins" }, "human")
    if (!resolved.ok) throw new Error(JSON.stringify(resolved))

    const batched = await readCommunityConversationEntry(store.db, {
      viewerId: "viewer",
      target: resolved.value,
      window: parseCommunityMessageWindow(new URLSearchParams()),
      preferTail: true,
    })
    if (!batched.ok) throw new Error(JSON.stringify(batched))
    expect(batched.entry.pinnedMessageIds).toEqual(["mp-1"])
    expect(CommunityConversationEntryReadSchema.parse(batched.entry)).toEqual(batched.entry)

    // Hide `select` on the single `canEntryBatch` probe so execution enters the real non-batched fallback calling `listPinnedMessageIds`.
    let hidSelectCheck = false
    const fallbackDb = new Proxy(store.db, {
      get(target, prop, receiver) {
        if (prop === "select" && !hidSelectCheck) {
          hidSelectCheck = true
          return undefined
        }
        return Reflect.get(target, prop, receiver)
      },
    }) as typeof store.db
    const fallback = await readCommunityConversationEntry(fallbackDb, {
      viewerId: "viewer",
      target: resolved.value,
      window: parseCommunityMessageWindow(new URLSearchParams()),
      preferTail: true,
    })
    if (!fallback.ok) throw new Error(JSON.stringify(fallback))
    expect(hidSelectCheck).toBe(true)
    expect(fallback.entry.pinnedMessageIds).toEqual(["mp-1"])
    expect(CommunityConversationEntryReadSchema.parse(fallback.entry)).toEqual(fallback.entry)

    // Forum and work_thread entries must omit pinnedMessageIds
    for (const channelId of ["ch-forum-pins", "wt-no-pins"] as const) {
      const target = await resolveMessageTarget(store.db, "viewer", { id: channelId }, "human")
      if (!target.ok) throw new Error(JSON.stringify(target))
      const res = await readCommunityConversationEntry(store.db, {
        viewerId: "viewer",
        target: target.value,
        window: parseCommunityMessageWindow(new URLSearchParams()),
        preferTail: true,
      })
      if (!res.ok) throw new Error(JSON.stringify(res))
      expect(res.entry.pinnedMessageIds).toBeUndefined()
    }
  })
})
