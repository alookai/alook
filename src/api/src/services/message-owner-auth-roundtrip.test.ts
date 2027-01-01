import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  OWNER_AUTH_CERT_DOMAIN,
  OWNER_AUTH_CAPABILITY_HEADER,
  OWNER_AUTH_MSG_DOMAIN,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_DEVICE_CERT_MAX_TTL_MS,
  OWNER_DEVICE_MAX_LIFETIME_MS,
  OWNER_REVOCATION_MAX_TTL_MS,
  buildOwnerSigningInput,
  normalizeOwnerSignedPayload,
  type OwnerDeviceCert,
  type OwnerMessageAuthInput,
  type OwnerSignedPayload,
} from "@alook/shared/owner-auth"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createKernelHarness, type KernelHarness } from "../../test/messaging-kernel-v2/kernel-fixture.harness"
import {
  OwnerMessageTrust,
  signOutboundBotMessageBuffer,
} from "../../../daemon/src/auth/owner-message-trust"
import {
  OwnerTrustStore,
  computeOwnerKeyIdSync,
  computeOwnerPayloadHashSync,
  computeSha256HexSync,
} from "../../../daemon/src/auth/owner-trust-store"
import type { Message } from "../../../daemon/src/server/contract"

interface KeyPair {
  priv: crypto.KeyObject
  pubKey: string
  keyId: string
  sign: (input: string) => string
}

function makeKeyPair(): KeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
  const spki = publicKey.export({ format: "der", type: "spki" })
  const rawPub = spki.subarray(spki.length - 32)
  return {
    priv: privateKey,
    pubKey: rawPub.toString("base64url"),
    keyId: computeOwnerKeyIdSync(rawPub),
    sign: (input: string) => crypto.sign(null, Buffer.from(input, "utf8"), privateKey).toString("base64url"),
  }
}

function signOwnerWireAuth(
  root: KeyPair,
  payload: Extract<OwnerSignedPayload, { type: "message:send" | "message:forward" }>,
  nowMs: number,
): OwnerMessageAuthInput {
  const norm = normalizeOwnerSignedPayload(payload)
  const payloadHash = computeOwnerPayloadHashSync(norm)
  const nonce = crypto.randomBytes(16).toString("base64url")
  const signingInput = buildOwnerSigningInput(OWNER_AUTH_MSG_DOMAIN, {
    v: 1,
    ownerUserId: payload.senderUserId,
    scope: "message:send",
    keyId: root.keyId,
    iat: nowMs,
    nonce,
    payloadHash,
  })
  return {
    envelope: {
      v: 1,
      alg: "ed25519",
      scope: "message:send",
      ownerUserId: payload.senderUserId,
      keyId: root.keyId,
      pubKey: root.pubKey,
      nonce,
      iat: nowMs,
      payloadHash,
      sig: root.sign(signingInput),
    },
    clientMsgId: payload.clientMsgId,
    ...(payload.type === "message:send" && payload.attachmentIds.length > 0
      ? { attachmentIds: [...payload.attachmentIds] }
      : {}),
  }
}

describe("Real wire roundtrip: signer -> API send/forward -> toAgentMessages -> OwnerMessageTrust", () => {
  let h: KernelHarness
  let tmpDir: string
  let store: OwnerTrustStore
  let verifier: OwnerMessageTrust
  let root: KeyPair
  let nowMs: number

  beforeEach(async () => {
    h = await createKernelHarness()
    nowMs = Date.now()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-owner-roundtrip-"))
    root = makeKeyPair()
    store = new OwnerTrustStore({ daemonDir: tmpDir, machineId: "mach-alice", now: () => nowMs })
    const revUnsigned = {
      v: 1 as const,
      ownerUserId: "alice",
      rev: 0,
      revokedKeyIds: [] as string[],
      issuedAt: nowMs - 1_000,
      expiresAt: nowMs + OWNER_REVOCATION_MAX_TTL_MS - 1_000,
      issuerKeyId: root.keyId,
    }
    const revList = {
      ...revUnsigned,
      issuerSig: root.sign(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, revUnsigned)),
    }
    const boot = store.bootstrap({
      ownerUserId: "alice",
      ownerHandle: "Alice#0001",
      ownerRootPubKey: root.pubKey,
      revocationList: revList,
      seedBotIds: ["bot-rw", "bot-ro"],
      seedBotProfiles: {
        "bot-rw": { name: "BotRW", discriminator: "1001" },
        "bot-ro": { name: "BotRO", discriminator: "1002" },
      },
    })
    expect(boot.ok).toBe(true)
    const ma = store.ensureMachineAuthKey()!
    const certUnsigned = {
      v: 1 as const,
      ownerUserId: "alice",
      deviceKeyId: ma.keyId,
      devicePubKey: ma.pubKey,
      deviceLabel: "Machine Bot Signer",
      allowedScopes: ["bot:message"] as ["bot:message"],
      issuedAt: nowMs - 1_000,
      expiresAt: nowMs + OWNER_DEVICE_CERT_MAX_TTL_MS - 1_000,
      enrolledAt: nowMs - 1_000,
      maxLifetimeExp: nowMs + OWNER_DEVICE_MAX_LIFETIME_MS - 1_000,
      issuerKeyId: root.keyId,
    }
    const botCert: OwnerDeviceCert = {
      ...certUnsigned,
      issuerSig: root.sign(buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, certUnsigned)),
    }
    expect(store.installMachineBotCert(botCert, nowMs).ok).toBe(true)
    verifier = new OwnerMessageTrust(store, { now: () => nowMs })

    // Let bot-ro participate in forum, side-thread, group DM, and bot-to-bot DM for full 5-surface coverage
    const oldIso = new Date(nowMs - 3_600_000).toISOString()
    h.sqlite.prepare(
      `INSERT OR IGNORE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('cm-gdm-botro', 'gdm00001', 'bot-ro', 'access', 'added', ?, 0),
              ('cm-side-botro', 'ch-side-thread', 'bot-ro', 'notify', 'added', ?, 0),
              ('cm-fpost-botro', 'ch-forum-post', 'bot-ro', 'notify', 'added', ?, 0),
              ('cm-gdm-th-botro', 'ch-gdm-thread', 'bot-ro', 'notify', 'added', ?, 0)`,
    ).run(oldIso, oldIso, oldIso, oldIso)
    h.sqlite.prepare(
      `INSERT OR REPLACE INTO account_channel_cursor
         (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
       VALUES ('bot-ro', 'ch-forum', 0, 0, 2, 'msg-fpost-2', ?, 0, 0),
              ('bot-ro', 'ch-forum-post', 1, 0, 1, 'msg-fpost-reply-1', ?, 0, 0),
              ('bot-ro', 'ch-side-thread', 1, 0, 1, 'msg-side-1', ?, 0, 0),
              ('bot-ro', 'gdm00001', 1, 0, 1, 'msg-gdm-root', ?, 0, 0),
              ('bot-ro', 'ch-gdm-thread', 1, 0, 1, 'msg-gdm-th-1', ?, 0, 0)`,
    ).run(oldIso, oldIso, oldIso, oldIso, oldIso)
    // Add accepted friendship between bot-rw and bot-ro + seed 1:1 DM
    h.sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
       VALUES ('fr-bots', 'bot-rw', 'bot-ro', 'accepted', ?, ?)`,
    ).run(oldIso, oldIso)
    // Set notification level = all on server so bots receive every message without requiring @mention
    h.sqlite.prepare(
      `INSERT OR REPLACE INTO community_notification_setting (id, user_id, server_id, channel_id, level)
       VALUES ('ns-bot-ro', 'bot-ro', 'srv-kernel', NULL, 'all'),
              ('ns-bot-rw', 'bot-rw', 'srv-kernel', NULL, 'all')`,
    ).run()
  })

  afterEach(async () => {
    await h.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  const seedAttachment = (id: string, uploaderId: string, uploadScope: "bot" | "human", filename = "note.txt") => {
    h.sqlite.prepare(
      `INSERT INTO community_attachment
         (id, uploader_id, filename, content_type, size, r2_key, upload_scope, created_at)
       VALUES (?, ?, ?, 'text/plain', 12, ?, ?, ?)`,
    ).run(id, uploaderId, filename, `r2/${id}`, uploadScope, new Date(nowMs - 10_000).toISOString())
  }

  const seedPage = (id: string, ownerUserId: string, botId: string | null, type = "docs", title = "Design Doc") => {
    const iso = new Date(nowMs - 10_000).toISOString()
    const archAttId = `arch_${id}`
    seedAttachment(archAttId, botId ?? ownerUserId, botId ? "bot" : "human", `${id}.md`)
    h.sqlite.prepare(
      `INSERT INTO community_page
         (id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, `art_${id}`, archAttId, ownerUserId, botId, type, title, iso)
  }

  const sendSignedBot = async (
    bearer: string,
    botSelfHandle: string,
    body: Record<string, unknown>,
    isForward = false,
  ) => {
    const signedBuf = signOutboundBotMessageBuffer({
      body: Buffer.from(JSON.stringify(body), "utf8"),
      botSelfHandle,
      ownerTrustStore: store,
      isForward,
      nowMs,
    })
    const endpoint = isForward
      ? "/api/community/messages/forward"
      : "/api/community/channels/resolve/messages"
    const res = await h.callApi(endpoint, {
      method: "POST",
      headers: h.botHeaders(bearer),
      body: signedBuf.toString("utf8"),
    })
    return res
  }

  const pullAndVerify = async (bearer: string, botId: string, botSelfHandle: string) => {
    const res = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(bearer, { [OWNER_AUTH_CAPABILITY_HEADER]: "1" }),
      body: JSON.stringify({ max: 50, ackPulled: true }),
    })
    expect(res.status).toBe(200)
    const data = (await res.json()) as { messages: Message[] }
    const drops: Array<{ kind: string; code: string }> = []
    const verified = verifier.verifyInboxMessages(data.messages, {
      actorKey: botId,
      botSelfUserId: botId,
      botSelfHandle,
      fallbackOwnerHandle: "Alice#0001",
      nowMs,
      onDrop: (info) => drops.push(info),
    })
    return { raw: data.messages, verified, drops }
  }

  it("verifies household_bot across all 5 surfaces and all 7 shapes", async () => {
    seedAttachment("att_bot_1", "bot-rw", "bot", "report.txt")
    seedAttachment("att_bot_ui", "bot-rw", "bot", "card.jsx")
    seedAttachment("att_bot_forum", "bot-rw", "bot", "spec.md")
    seedPage("page_bot_1", "alice", "bot-rw", "docs", "Bot Spec")

    // 1. Server channel: text + replyTo + attachments
    expect((await sendSignedBot(h.tokens.botRwBearer, "BotRW#1001", {
      channel: "/Kernel#0001/general",
      content: { text: "Hello channel\r\nline 2" },
      replyToSeq: 1,
      attachments: ["att_bot_1"],
      nonce: "b_ch_1",
    })).status).toBe(200)

    // 2. Server channel: --ui (attachment + [alook-ui](id) marker)
    expect((await sendSignedBot(h.tokens.botRwBearer, "BotRW#1001", {
      channel: "/Kernel#0001/general",
      content: { text: "Interactive view\n\n[alook-ui](att_bot_ui)" },
      attachments: ["att_bot_ui"],
      nonce: "b_ui_1",
    })).status).toBe(200)

    // 3. Server channel: --page (docs)
    expect((await sendSignedBot(h.tokens.botRwBearer, "BotRW#1001", {
      channel: "/Kernel#0001/general",
      content: { text: "Published spec" },
      page: { id: "page_bot_1" },
      nonce: "b_pg_1",
    })).status).toBe(200)

    // 4. Server channel: --ask (decision card) with replyTo
    expect((await sendSignedBot(h.tokens.botRwBearer, "BotRW#1001", {
      channel: "/Kernel#0001/general",
      content: { text: "" },
      replyToSeq: 1,
      question: {
        mentions: ["@BotRO#1002"],
        summary: "Approve deploy",
        questions: [{
          header: "Release",
          question: "Ship patch?",
          options: [{ label: "Ship", recommended: true }, { label: "Hold", description: "Wait" }],
        }],
      },
      nonce: "b_ask_1",
    })).status).toBe(200)

    // 5. Side thread: text
    expect((await sendSignedBot(h.tokens.botRwBearer, "BotRW#1001", {
      channel: "/Kernel#0001/general/#1",
      content: { text: "Thread update" },
      nonce: "b_th_1",
    })).status).toBe(200)

    // 6. Group DM: forward from server channel
    expect((await sendSignedBot(h.tokens.botRwBearer, "BotRW#1001", {
      target: "/.group/gdm00001",
      messageRefs: ["/Kernel#0001/general#1"],
      comment: "Forwarding root",
      nonce: "b_fwd_1",
    }, true)).status).toBe(200)

    // 7. 1:1 DM (bot-rw -> bot-ro)
    expect((await sendSignedBot(h.tokens.botRwBearer, "BotRW#1001", {
      channel: "/.dm/BotRO#1002",
      content: { text: "Private bot sync" },
      nonce: "b_dm_1",
    })).status).toBe(200)

    // 8. Forum opener (title only) succeeds and verifies cleanly
    const forumCreateRes = await sendSignedBot(h.tokens.botRwBearer, "BotRW#1001", {
      channel: "/Kernel#0001/ideas",
      content: { text: "Forum proposal title" },
      nonce: "b_forum_1",
    })
    expect(forumCreateRes.status).toBe(200)

    // 9. Forum opener with unsupported signed fields (attachments, replyToSeq, question) must fail 400
    const badForumAtt = await sendSignedBot(h.tokens.botRwBearer, "BotRW#1001", {
      channel: "/Kernel#0001/ideas",
      content: { text: "Forum opener with file" },
      attachments: ["att_bot_forum"],
      nonce: "b_forum_bad_att",
    })
    expect(badForumAtt.status).toBe(400)

    const badForumReply = await sendSignedBot(h.tokens.botRwBearer, "BotRW#1001", {
      channel: "/Kernel#0001/ideas",
      content: { text: "Forum reply invalid" },
      replyToSeq: 1,
      nonce: "b_forum_bad_reply",
    })
    expect(badForumReply.status).toBe(400)

    const badForumQuestion = await sendSignedBot(h.tokens.botRwBearer, "BotRW#1001", {
      channel: "/Kernel#0001/ideas",
      content: { text: "" },
      question: {
        summary: "Forum decision",
        questions: [{
          id: "fq1",
          header: "Vote",
          question: "Approve?",
          multiSelect: false,
          allowOther: false,
          options: [{ id: "fo1", label: "Yes" }, { id: "fo2", label: "No" }],
        }],
      },
      nonce: "b_forum_bad_q",
    })
    expect(badForumQuestion.status).toBe(400)

    const pulled = await pullAndVerify(h.tokens.botRoBearer, "bot-ro", "BotRO#1002")
    expect(pulled.drops).toEqual([])
    expect(pulled.verified).toHaveLength(8)
    expect(pulled.verified.every((m) => m.relation === "household_bot")).toBe(true)

    const pageMsg = pulled.verified.find((m) => m.content.pages?.length)
    expect(pageMsg?.content.pages?.[0]?.type).toBe("docs")
    expect(pageMsg?.content.pages?.[0]?.id).toBe("page_bot_1")

    const askMsg = pulled.verified.find((m) => m.content.question !== undefined)
    expect(askMsg?.content.question).toMatchObject({
      summary: "Approve deploy",
      mentions: ["@BotRO#1002"],
    })
    expect(askMsg?.content.replyTo).toEqual({ seq: "#1", sender: "" })

    const forumMsg = pulled.verified.find((m) => m.channel === "/Kernel#0001/ideas")
    expect(forumMsg?.content.text).toBe("Forum proposal title")

    const dmMsg = pulled.verified.find((m) => m.channel === "/.dm/BotRW#1001")
    expect(dmMsg?.content.text).toBe("Private bot sync")
  })

  it("verifies owner messages across all 5 surfaces and shapes (incl. HTML page & deleted reply)", async () => {
    seedAttachment("att_owner_1", "alice", "human", "photo.txt")
    seedPage("page_owner_1", "alice", null, "docs", "Owner Roadmap")
    seedPage("page_owner_html", "alice", null, "page", "Owner HTML App")

    const postOwner = async (
      channelId: string,
      conversationRef: string,
      body: {
        content: string
        replyToId?: string
        replyToRef?: string | null
        attachments?: string[]
        page?: { id: string }
        dmRecipientHandle?: string
        nonce: string
      },
    ) => {
      const ownerMessageAuth = signOwnerWireAuth(root, {
        type: "message:send",
        conversationRef,
        senderUserId: "alice",
        clientMsgId: body.nonce,
        textHash: computeSha256HexSync(body.content),
        attachmentIds: body.attachments ?? [],
        replyToRef: body.replyToRef ?? null,
        ...(body.dmRecipientHandle ? { dmRecipientHandle: body.dmRecipientHandle } : {}),
        ...(body.page ? { pageId: body.page.id } : {}),
      }, nowMs)
      const res = await h.callApi(`/api/community/channels/${channelId}/messages`, {
        method: "POST",
        headers: h.humanHeaders(h.tokens.aliceCookie),
        body: JSON.stringify({
          content: body.content,
          ...(body.replyToId ? { replyToId: body.replyToId } : {}),
          ...(body.attachments ? { attachments: body.attachments } : {}),
          ...(body.page ? { page: body.page } : {}),
          nonce: body.nonce,
          ownerMessageAuth,
        }),
      })
      expect(res.status).toBe(201)
    }

    // 1. Server channel: page shares (both "docs" and HTML "page" types)
    await postOwner("ch-pub", "/Kernel#0001/general", {
      content: "Please review this page",
      page: { id: "page_owner_1" },
      nonce: "o_pg_1",
    })
    await postOwner("ch-pub", "/Kernel#0001/general", {
      content: "Please open this HTML page",
      page: { id: "page_owner_html" },
      nonce: "o_pg_html",
    })

    // 2. Server channel: replyTo + attachment + lowercased conversationRef tolerance
    await postOwner("ch-pub", "/kernel#0001/general", {
      content: "With file and reply",
      replyToId: "msg-pub-root",
      replyToRef: "#1",
      attachments: ["att_owner_1"],
      nonce: "o_att_1",
    })

    // 3. 1:1 DM (alice -> bot-rw)
    await postOwner("ch-dm-abot", "/.dm/Alice#0001", {
      content: "Direct task for BotRW",
      dmRecipientHandle: "botrw#1001",
      nonce: "o_dm_1",
    })

    // 4. Side thread
    await postOwner("ch-side-thread", "/Kernel#0001/general/#1", {
      content: "Side thread note",
      nonce: "o_th_1",
    })

    // 5. Group DM: forward
    const fwdAuth = signOwnerWireAuth(root, {
      type: "message:forward",
      conversationRef: "/.group/gdm00001",
      senderUserId: "alice",
      clientMsgId: "o_fwd_1",
      commentHash: computeSha256HexSync("See this"),
      sourceMessageIds: ["msg-pub-root"],
    }, nowMs)
    const fwdRes = await h.callApi("/api/community/messages/forward", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        sourceChannelId: "ch-pub",
        targetChannelId: "gdm00001",
        messageIds: ["msg-pub-root"],
        comment: "See this",
        nonce: "o_fwd_1",
        ownerMessageAuth: fwdAuth,
      }),
    })
    expect(fwdRes.status).toBe(201)

    // 6. Forum opener (signed step 1 without inline initialReply)
    await postOwner("ch-forum", "/Kernel#0001/ideas", {
      content: "Signed forum topic",
      nonce: "o_forum_1",
    })

    // 7. Signed owner forum opener carrying attachments or replyToId must fail 400
    const badOwnerForumAuth = signOwnerWireAuth(root, {
      type: "message:send",
      conversationRef: "/Kernel#0001/ideas",
      senderUserId: "alice",
      clientMsgId: "o_forum_bad_att",
      textHash: computeSha256HexSync("Bad signed forum opener"),
      attachmentIds: ["att_owner_1"],
      replyToRef: null,
    }, nowMs)
    const badOwnerForumRes = await h.callApi("/api/community/channels/ch-forum/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Bad signed forum opener",
        attachments: ["att_owner_1"],
        nonce: "o_forum_bad_att",
        ownerMessageAuth: badOwnerForumAuth,
      }),
    })
    expect(badOwnerForumRes.status).toBe(400)

    const badOwnerForumReplyAuth = signOwnerWireAuth(root, {
      type: "message:send",
      conversationRef: "/Kernel#0001/ideas",
      senderUserId: "alice",
      clientMsgId: "o_forum_bad_reply",
      textHash: computeSha256HexSync("Bad signed forum reply"),
      attachmentIds: [],
      replyToRef: "#1",
    }, nowMs)
    const badOwnerForumReplyRes = await h.callApi("/api/community/channels/ch-forum/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Bad signed forum reply",
        replyToId: "msg-fpost-1",
        nonce: "o_forum_bad_reply",
        ownerMessageAuth: badOwnerForumReplyAuth,
      }),
    })
    expect(badOwnerForumReplyRes.status).toBe(400)

    // Soft-delete replied-to msg-pub-root (#1) before inbox/pull — both post-commit and pre-commit
    // signed replies to the soft-deleted target must verify without OWNER_PAYLOAD_HASH_MISMATCH!
    h.sqlite.prepare("UPDATE community_message SET deleted_at = ? WHERE id = 'msg-pub-root'")
      .run(new Date(nowMs).toISOString())

    await postOwner("ch-pub", "/Kernel#0001/general", {
      content: "Reply to already-deleted parent",
      replyToId: "msg-pub-root",
      replyToRef: "#1",
      nonce: "o_reply_deleted",
    })

    const pulled = await pullAndVerify(h.tokens.botRwBearer, "bot-rw", "BotRW#1001")
    expect(pulled.drops).toEqual([])
    expect(pulled.verified).toHaveLength(8)
    expect(pulled.verified.every((m) => m.relation === "owner")).toBe(true)

    const ownerDocPage = pulled.verified.find((m) => m.content.pages?.[0]?.id === "page_owner_1")
    expect(ownerDocPage?.content.pages?.[0]?.type).toBe("docs")

    const ownerHtmlPage = pulled.verified.find((m) => m.content.pages?.[0]?.id === "page_owner_html")
    expect(ownerHtmlPage?.content.pages?.[0]?.type).toBe("page")

    const deletedParentReply = pulled.verified.find((m) => m.content.text === "With file and reply")
    expect(deletedParentReply?.content.replyTo).toEqual({ seq: "#1", sender: "" })

    const preDeletedParentReply = pulled.verified.find((m) => m.content.text === "Reply to already-deleted parent")
    expect(preDeletedParentReply?.content.replyTo).toEqual({ seq: "#1", sender: "" })

    const ownerDm = pulled.verified.find((m) => m.channel === "/.dm/Alice#0001")
    expect(ownerDm?.content.text).toBe("Direct task for BotRW")
  })

  it("preserves ownerMessageAuth verification when Task Detail replies include unblockTaskMessageId", async () => {
    const { queries } = await import("@alook/shared/db")
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-rw",
      channelId: "ch-pub",
      messageId: "msg-pub-root",
      note: "Need signed confirmation",
      blocked: true,
      blockedBy: ["alice"],
    })

    const content = "Signed task detail reply"
    const nonce = "o_task_detail_unblock_1"
    const auth = signOwnerWireAuth(root, {
      type: "message:send",
      conversationRef: "/Kernel#0001/general",
      senderUserId: "alice",
      clientMsgId: nonce,
      textHash: computeSha256HexSync(content),
      attachmentIds: [],
      replyToRef: "#1",
    }, nowMs)

    const res = await h.callApi("/api/community/channels/ch-pub/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content,
        replyToId: "msg-pub-root",
        nonce,
        unblockTaskMessageId: "msg-pub-root",
        ownerMessageAuth: auth,
      }),
    })
    expect(res.status).toBe(201)
    await h.flushWaitUntil()

    const updatedMark = await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-pub-root")
    expect(updatedMark).toMatchObject({ blocked: false, blockedBy: [], note: "Need signed confirmation" })

    const pulled = await pullAndVerify(h.tokens.botRwBearer, "bot-rw", "BotRW#1001")
    expect(pulled.drops).toEqual([])
    const target = pulled.verified.find((m) => m.content.text === content)
    expect(target).toBeDefined()
    expect(target?.relation).toBe("owner")
  })
})
