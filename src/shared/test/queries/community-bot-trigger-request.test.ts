import { beforeEach, afterEach, describe, it, expect } from "vitest"
import { readFileSync, readdirSync } from "node:fs"
import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { getTableName } from "drizzle-orm"
import { getTableConfig } from "drizzle-orm/sqlite-core"
import { communityBotTriggerRequest } from "../../src/db/bot-trigger-request-schema"
import type { Database } from "../../src/db"
import {
  claimBotTriggerRequestForApproval,
  declineBotTriggerRequest,
  finalizeBotTriggerRequestApproval,
  getBotTriggerRequest,
  hydrateBotTriggerRequestsForDmMessages,
  releaseBotTriggerRequestClaim,
  submitBotTriggerRequest,
} from "../../src/db/queries/community/bot-trigger-request"
import { createBotWebhook } from "../../src/db/queries/community/bot-webhook"

let sqlite: Sqlite.Database
let db: Database

beforeEach(() => {
  sqlite = new Sqlite(":memory:")
  sqlite.pragma("foreign_keys = ON")
  const root = new URL("../../../web/migrations/", import.meta.url)
  for (const file of readdirSync(root).filter((file) => file.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(file, root), "utf8"))
  }
  const orm = drizzle(sqlite)
  db = orm as unknown as Database
  ;(db as any).batch = async (statements: any[]) =>
    sqlite.transaction(() =>
      statements.map((statement) =>
        sqlite.prepare(statement.toSQL().sql).reader ? statement.all() : statement.run(),
      ),
    )()

  sqlite
    .prepare("INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("owner", "Owner", "owner@test.local", 1, "now", "now", 0, null, "0001")
  sqlite
    .prepare("INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("stranger", "Stranger", "stranger@test.local", 1, "now", "now", 0, null, "0099")
  sqlite
    .prepare("INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("bot-1", "Maia", "bot1@test.local", 1, "now", "now", 1, "owner", "0002")
  sqlite
    .prepare("INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("bot-2", "Sibling", "bot2@test.local", 1, "now", "now", 1, "owner", "0003")
})

afterEach(() => sqlite.close())

describe("bot trigger requests on real migrated SQLite", () => {
  it("matches migrated foreign keys, lookup indexes and constraints", () => {
    const config = getTableConfig(communityBotTriggerRequest)
    const declared = config.foreignKeys
      .map((key) => {
        const reference = key.reference()
        return {
          from: reference.columns[0]!.name,
          table: getTableName(reference.foreignTable),
          to: reference.foreignColumns[0]!.name,
          on_delete: key.onDelete!.toUpperCase(),
        }
      })
      .sort((a, b) => a.from.localeCompare(b.from))
    const migrated = (sqlite.pragma("foreign_key_list(community_bot_trigger_request)") as typeof declared)
      .map(({ from, table, to, on_delete }) => ({ from, table, to, on_delete }))
      .sort((a, b) => a.from.localeCompare(b.from))

    expect(declared).toHaveLength(4)
    expect(migrated).toEqual(declared)
    expect(config.indexes.map((index) => index.config.name).sort()).toEqual([
      "idx_bot_trigger_req_channel",
      "idx_bot_trigger_req_owner",
      "idx_bot_trigger_req_requester",
    ])
  })

  it("submits create proposal idempotently, hydrates DM card, and supports claim -> release retry -> finalize", async () => {
    const first = await submitBotTriggerRequest(db, "owner", "bot-1", {
      requestId: "req-create-1",
      action: "create",
      provider: "telegram",
      name: "Telegram DM",
      instruction: "Reply concisely",
      accessPolicy: "allowlist",
      requireMentionInGroups: true,
      reason: "Connect owner Telegram bot",
    })
    expect(first.isNew).toBe(true)
    expect(first.row.status).toBe("pending")
    expect(first.row.spec.action).toBe("create")
    expect(first.row.spec.provider).toBe("telegram")

    const duplicate = await submitBotTriggerRequest(db, "owner", "bot-1", {
      requestId: "req-create-1",
      action: "create",
      provider: "telegram",
      name: "Telegram DM",
      instruction: "Reply concisely",
      reason: "Connect owner Telegram bot",
    })
    expect(duplicate.isNew).toBe(false)
    expect(duplicate.row.messageId).toBe(first.row.messageId)

    const hydrated = await hydrateBotTriggerRequestsForDmMessages(db, [first.row.messageId], "owner")
    expect(hydrated.get(first.row.messageId)).toMatchObject({
      requestId: "req-create-1",
      status: "pending",
      action: "create",
      provider: "telegram",
      targetName: "Telegram DM",
    })

    const claim1 = await claimBotTriggerRequestForApproval(db, "owner", "req-create-1")
    expect(claim1.kind).toBe("claimed")
    if (claim1.kind !== "claimed") throw new Error("expected claim")

    await expect(claimBotTriggerRequestForApproval(db, "owner", "req-create-1")).rejects.toMatchObject({
      code: "DECISION_IN_PROGRESS",
      status: 409,
    })

    await releaseBotTriggerRequestClaim(db, "owner", "req-create-1", claim1.decisionNonce)

    const claim2 = await claimBotTriggerRequestForApproval(db, "owner", "req-create-1")
    expect(claim2.kind).toBe("claimed")
    if (claim2.kind !== "claimed") throw new Error("expected second claim after release")

    const finalized = await finalizeBotTriggerRequestApproval(db, "owner", "req-create-1", claim2.decisionNonce, {
      triggerId: "wh_created_1",
      name: "Telegram DM",
      provider: "telegram",
      category: "im",
      transport: "cloud_webhook",
      connectionStatus: "pairing_required",
      botUsername: "my_tg_bot",
    })
    expect(finalized.changed).toBe(true)
    expect(finalized.row.status).toBe("approved")
    expect(finalized.row.result?.triggerId).toBe("wh_created_1")

    const afterDone = await claimBotTriggerRequestForApproval(db, "owner", "req-create-1")
    expect(afterDone.kind).toBe("already_decided")
  })

  it("enforces self-only trigger ownership on update/delete/allow_sender and declines cleanly", async () => {
    const siblingTrigger = await createBotWebhook(db, {
      ownerUserId: "owner",
      botUserId: "bot-2",
      name: "Sibling Hook",
      provider: "github",
      category: "webhook",
      transport: "cloud_webhook",
      tokenHash: "hash_sibling",
      signingSecretEnc: "enc_1",
      config: null,
      outboundCredsEnc: null,
      eventFilter: null,
      instruction: "",
    })
    if (!siblingTrigger.ok) throw new Error("expected sibling webhook")

    await expect(
      submitBotTriggerRequest(db, "owner", "bot-1", {
        requestId: "req-cross-bot",
        action: "delete",
        targetTriggerId: siblingTrigger.webhook.id,
        reason: "Try deleting sibling trigger",
      }),
    ).rejects.toMatchObject({ code: "TRIGGER_NOT_FOUND", status: 404 })
    expect(await getBotTriggerRequest(db, "req-cross-bot", { requesterId: "bot-1" })).toBeNull()

    const ownTrigger = await createBotWebhook(db, {
      ownerUserId: "owner",
      botUserId: "bot-1",
      name: "Own TG",
      provider: "telegram",
      category: "im",
      transport: "cloud_webhook",
      tokenHash: "hash_own",
      signingSecretEnc: "enc_2",
      config: { accessPolicy: "allowlist", allowedSenders: [], requireMentionInGroups: true },
      outboundCredsEnc: "enc_creds",
      eventFilter: null,
      instruction: "",
    })
    if (!ownTrigger.ok) throw new Error("expected own webhook")

    const allowReq = await submitBotTriggerRequest(db, "owner", "bot-1", {
      requestId: "req-allow-1",
      action: "allow_sender",
      targetTriggerId: ownTrigger.webhook.id,
      senderId: "tg:12345",
      reason: "Owner asked to allow Alice",
    })
    expect(allowReq.isNew).toBe(true)
    expect(allowReq.row.spec.allowSender?.senderId).toBe("tg:12345")

    const declined = await declineBotTriggerRequest(db, "owner", "req-allow-1")
    expect(declined.changed).toBe(true)
    expect(declined.row.status).toBe("declined")

    const declinedAgain = await declineBotTriggerRequest(db, "owner", "req-allow-1")
    expect(declinedAgain.changed).toBe(false)
  })

  it("persists payloadFilter and coalesce on webhook create/update requests and rejects them on IM triggers", async () => {
    const payloadFilter = {
      match: "all" as const,
      rules: [{ path: "workflow_run.conclusion", op: "eq" as const, value: "failure" }],
    }
    const coalesce = { windowSec: 60, keyPath: "workflow_run.name" }

    // Reject payloadFilter on IM create
    await expect(
      submitBotTriggerRequest(db, "owner", "bot-1", {
        requestId: "req-im-bad-1",
        action: "create",
        provider: "telegram",
        name: "TG Bad",
        payloadFilter,
        instruction: "",
        reason: "Should fail on IM",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PROPOSAL", status: 400, details: { field: "payloadFilter" } })

    // Create webhook request round-trips payloadFilter + coalesce
    const createReq = await submitBotTriggerRequest(db, "owner", "bot-1", {
      requestId: "req-wh-pf-1",
      action: "create",
      provider: "github",
      name: "CI Failures",
      eventFilter: ["workflow_run.completed"],
      payloadFilter,
      coalesce,
      instruction: "Inspect failures",
      reason: "Reduce CI noise",
    })
    expect(createReq.isNew).toBe(true)
    expect(createReq.row.spec.create?.payloadFilter).toEqual(payloadFilter)
    expect(createReq.row.spec.create?.coalesce).toEqual(coalesce)

    // Update webhook request supports clearing with null
    const existingWebhook = await createBotWebhook(db, {
      ownerUserId: "owner",
      botUserId: "bot-1",
      name: "CI Failures",
      provider: "github",
      tokenHash: "hash_wh_pf",
      signingSecretEnc: "enc_1",
      eventFilter: ["workflow_run.completed"],
      payloadFilter,
      coalesce,
      instruction: "Inspect failures",
    })
    if (!existingWebhook.ok) throw new Error("expected webhook")

    const updateReq = await submitBotTriggerRequest(db, "owner", "bot-1", {
      requestId: "req-wh-pf-upd",
      action: "update",
      targetTriggerId: existingWebhook.webhook.id,
      payloadFilter: null,
      coalesce: { windowSec: 120 },
      reason: "Clear filter and adjust cooldown",
    })
    expect(updateReq.isNew).toBe(true)
    expect(updateReq.row.spec.update?.payloadFilter).toBeNull()
    expect(updateReq.row.spec.update?.coalesce).toEqual({ windowSec: 120 })

    // Reject coalesce on IM update
    const existingIm = await createBotWebhook(db, {
      ownerUserId: "owner",
      botUserId: "bot-1",
      name: "Slack IM",
      provider: "slack",
      category: "im",
      transport: "cloud_webhook",
      tokenHash: "hash_im_pf",
      signingSecretEnc: "enc_2",
      outboundCredsEnc: "enc_3",
      eventFilter: null,
      instruction: "",
    })
    if (!existingIm.ok) throw new Error("expected IM trigger")

    await expect(
      submitBotTriggerRequest(db, "owner", "bot-1", {
        requestId: "req-im-bad-upd",
        action: "update",
        targetTriggerId: existingIm.webhook.id,
        coalesce,
        reason: "Should fail on IM update",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PROPOSAL", status: 400, details: { field: "coalesce" } })

    // Symmetrically reject IM access fields on webhook create & update proposals
    await expect(
      submitBotTriggerRequest(db, "owner", "bot-1", {
        requestId: "req-wh-im-create",
        action: "create",
        provider: "github",
        name: "Bad GH",
        accessPolicy: "anyone",
        instruction: "",
        reason: "Should fail on webhook create",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PROPOSAL", status: 400, details: { field: "accessPolicy" } })

    await expect(
      submitBotTriggerRequest(db, "owner", "bot-1", {
        requestId: "req-wh-im-upd",
        action: "update",
        targetTriggerId: existingWebhook.webhook.id,
        allowedSenders: ["tg:123"],
        reason: "Should fail on webhook update",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PROPOSAL", status: 400, details: { field: "allowedSenders" } })
  })

  it("enforces email trigger proposal compatibility on create, update, and allow_sender", async () => {
    const gmailCreate = await submitBotTriggerRequest(db, "owner", "bot-1", {
      requestId: "req-gm-create",
      action: "create",
      provider: "gmail",
      name: "Work Gmail",
      accountEmail: "owner@gmail.com",
      folderOrLabel: "Work",
      outboundPolicy: "approval_required",
      readScope: "allowed_senders",
      allowedSenders: ["owner@gmail.com"],
      instruction: "Triage work inbox",
      reason: "Connect work Gmail",
    })
    expect(gmailCreate.isNew).toBe(true)
    expect(gmailCreate.row.spec.create).toMatchObject({
      accountEmail: "owner@gmail.com",
      folderOrLabel: "Work",
      outboundPolicy: "approval_required",
      readScope: "allowed_senders",
      allowedSenders: ["owner@gmail.com"],
    })

    // Reject IM-only accessPolicy on email create
    await expect(
      submitBotTriggerRequest(db, "owner", "bot-1", {
        requestId: "req-gm-bad-im-field",
        action: "create",
        provider: "gmail",
        name: "Bad Gmail",
        accessPolicy: "anyone",
        instruction: "",
        reason: "Invalid IM field on email",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PROPOSAL", status: 400, details: { field: "accessPolicy" } })

    // Reject email-only fields on non-email triggers (accountEmail, folderOrLabel, outboundPolicy, readScope)
    for (const [reqId, extra, expectedField] of [
      ["req-gh-em-1", { accountEmail: "owner@gmail.com" }, "accountEmail"],
      ["req-gh-em-2", { folderOrLabel: "INBOX" }, "folderOrLabel"],
      ["req-gh-em-3", { outboundPolicy: "auto_send" as const }, "outboundPolicy"],
      ["req-gh-em-4", { readScope: "folder" as const }, "readScope"],
    ] as const) {
      await expect(
        submitBotTriggerRequest(db, "owner", "bot-1", {
          requestId: reqId,
          action: "create",
          provider: "github",
          name: "Bad GH Email Field",
          instruction: "",
          reason: "Should reject email field on webhook",
          ...extra,
        }),
      ).rejects.toMatchObject({ code: "INVALID_PROPOSAL", status: 400, details: { field: expectedField } })
    }

    // Create stored Gmail trigger + verify update with email fields and allow_sender both succeed
    const existingGmail = await createBotWebhook(db, {
      ownerUserId: "owner",
      botUserId: "bot-1",
      name: "Work Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      tokenHash: "hash_gm_1",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
    })
    if (!existingGmail.ok) throw new Error("expected gmail trigger")

    const gmailUpd = await submitBotTriggerRequest(db, "owner", "bot-1", {
      requestId: "req-gm-upd",
      action: "update",
      targetTriggerId: existingGmail.webhook.id,
      accountEmail: "owner2@gmail.com",
      folderOrLabel: "VIP",
      outboundPolicy: "auto_send",
      readScope: "folder",
      reason: "Update email settings",
    })
    expect(gmailUpd.row.spec.update).toMatchObject({
      accountEmail: "owner2@gmail.com",
      folderOrLabel: "VIP",
      outboundPolicy: "auto_send",
      readScope: "folder",
    })

    const gmailAllow = await submitBotTriggerRequest(db, "owner", "bot-1", {
      requestId: "req-gm-allow",
      action: "allow_sender",
      targetTriggerId: existingGmail.webhook.id,
      senderId: "boss@example.com",
      reason: "Allow boss email",
    })
    expect(gmailAllow.row.spec.allowSender?.senderId).toBe("boss@example.com")

    // Reject allow_sender on webhook trigger
    const existingWebhook = await createBotWebhook(db, {
      ownerUserId: "owner",
      botUserId: "bot-1",
      name: "GH Hook",
      provider: "github",
      tokenHash: "hash_gh_allow",
      signingSecretEnc: "enc_1",
      eventFilter: null,
      instruction: "",
    })
    if (!existingWebhook.ok) throw new Error("expected webhook")
    await expect(
      submitBotTriggerRequest(db, "owner", "bot-1", {
        requestId: "req-gh-allow",
        action: "allow_sender",
        targetTriggerId: existingWebhook.webhook.id,
        senderId: "boss@example.com",
        reason: "Invalid allow_sender on webhook",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PROPOSAL", status: 400, details: { field: "targetTriggerId" } })
  })
})
