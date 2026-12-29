/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "../src/services/db"
import {
  cleanupR2Keys,
  createRuntimeHuman,
  getRuntimeWorker,
  insertRuntimeMachine,
} from "./helpers"

const runtimeEnv = env as unknown as {
  DB: D1Database
  COMMUNITY_MEDIA: R2Bucket
  BETTER_AUTH_SECRET: string
}
const worker = getRuntimeWorker(exports)

const r2KeysToClean: string[] = []

afterEach(async () => {
  await cleanupR2Keys(runtimeEnv.COMMUNITY_MEDIA, r2KeysToClean)
})

describe("alook-api bots workerd runtime", () => {
  it("executes bot CRUD, avatar R2 307/200/304/HEAD, audit-log, marks, notifications, webhooks, PII same-origin, and reset-session in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const ownerSession = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "BotRuntimeOwner",
      tokenPrefix: "rt_bot_owner",
    })
    const machineId = await insertRuntimeMachine(runtimeEnv.DB, {
      userId: ownerSession.user.id,
      displayName: "Runtime Host",
      hostname: "runtime.local",
      availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
    })
    const cookie = ownerSession.cookie
    const headers = ownerSession.headers()

    // 1. POST /api/community/bots -> 201
    const createRes = await worker.fetch(
      new Request("https://alook.ai/api/community/bots", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "WorkerdBot",
          description: "Runtime verified bot",
          machineId,
          runtime: "claude",
          model: "claude-sonnet-4-6",
          greet: false,
        }),
      }),
    )
    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as { bot: { id: string } }
    const botId = created.bot.id

    // 2. GET /api/community/bots & /usage
    const listRes = await worker.fetch(
      new Request("https://alook.ai/api/community/bots", { headers }),
    )
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { bots: Array<{ id: string }> }
    expect(listJson.bots.map((b) => b.id)).toContain(botId)

    const usageRes = await worker.fetch(
      new Request("https://alook.ai/api/community/bots/usage", { headers }),
    )
    expect(usageRes.status).toBe(200)
    const usageJson = (await usageRes.json()) as { usageByBotId: Record<string, { days: unknown[] }> }
    expect(usageJson.usageByBotId[botId]?.days).toHaveLength(30)

    // 3. POST & GET/HEAD/307/304 /api/community/bots/:id/avatar (real workerd R2)
    const avatarForm = new FormData()
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    avatarForm.append("file", new File([pngBytes], "avatar.png", { type: "image/png" }))
    const uploadRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/avatar`, {
        method: "POST",
        headers,
        body: avatarForm,
      }),
    )
    expect(uploadRes.status).toBe(200)
    const { url: avatarUrl, avatarVersion } = (await uploadRes.json()) as {
      url: string
      avatarVersion: number
    }
    expect(avatarVersion).toBe(1)
    const liveAvatar = await queries.communityBot.getLiveBotAvatar(primaryDb, botId)
    if (liveAvatar?.avatarObjectKey) r2KeysToClean.push(liveAvatar.avatarObjectKey)
    r2KeysToClean.push(`bot-avatar/${botId}`)

    const redirectAvatar = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/avatar?v=99`, {
        headers: { Cookie: cookie },
        redirect: "manual",
      }),
    )
    expect(redirectAvatar.status).toBe(307)
    expect(redirectAvatar.headers.get("Location")).toBe(avatarUrl)

    const freshAvatar = await worker.fetch(
      new Request(`https://alook.ai${avatarUrl}`, { headers: { Cookie: cookie } }),
    )
    expect(freshAvatar.status).toBe(200)
    const etag = freshAvatar.headers.get("ETag")!
    expect(etag.startsWith('"')).toBe(true)
    expect(freshAvatar.headers.get("Vary")).toBe("Authorization, X-Alook-Bot-Id")
    expect(new Uint8Array(await freshAvatar.arrayBuffer())).toEqual(pngBytes)

    const weak304 = await worker.fetch(
      new Request(`https://alook.ai${avatarUrl}`, {
        headers: { Cookie: cookie, "If-None-Match": `W/${etag}` },
      }),
    )
    expect(weak304.status).toBe(304)
    expect(weak304.body).toBeNull()

    const malformedFallback = await worker.fetch(
      new Request(`https://alook.ai${avatarUrl}`, {
        headers: { Cookie: cookie, "If-None-Match": "unquoted-etag" },
      }),
    )
    expect(malformedFallback.status).toBe(200)

    const headAvatar = await worker.fetch(
      new Request(`https://alook.ai${avatarUrl}`, {
        method: "HEAD",
        headers: { Cookie: cookie },
      }),
    )
    expect(headAvatar.status).toBe(200)
    expect(headAvatar.body).toBeNull()

    // 4. GET audit-log & marks
    const auditRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/audit-log`, { headers }),
    )
    expect(auditRes.status).toBe(200)
    await expect(auditRes.json()).resolves.toEqual({ events: [], nextCursor: null })

    const marksRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/marks`, { headers }),
    )
    expect(marksRes.status).toBe(200)
    await expect(marksRes.json()).resolves.toEqual({ marked: [] })

    // 5. Webhooks CRUD + deliveries + test delivery
    const whCreate = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/webhooks`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "CI Alerts",
          provider: "github",
          instruction: "Triage failures",
        }),
      }),
    )
    expect(whCreate.status).toBe(201)
    const whCreated = (await whCreate.json()) as {
      webhook: { id: string }
      webhookUrl: string
      signingSecret: string
    }
    expect(whCreated.webhookUrl).toContain("/api/webhooks/bot/bwh_")
    expect(whCreated.signingSecret).toMatch(/^whsec_/)
    const webhookId = whCreated.webhook.id

    const whList = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/webhooks`, { headers }),
    )
    expect(whList.status).toBe(200)
    const whListJson = (await whList.json()) as { webhooks: Array<{ id: string }> }
    expect(whListJson.webhooks.map((w) => w.id)).toEqual([webhookId])

    const whTest = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/webhooks/${webhookId}/test`, {
        method: "POST",
        headers,
      }),
    )
    expect(whTest.status).toBe(200)

    const whDeliveries = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/webhooks/${webhookId}/deliveries`, {
        headers,
      }),
    )
    expect(whDeliveries.status).toBe(200)
    const whDeliveriesJson = (await whDeliveries.json()) as { deliveries: Array<{ eventType: string }> }
    expect(whDeliveriesJson.deliveries[0]?.eventType).toBe("test")

    const whDelete = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/webhooks/${webhookId}`, {
        method: "DELETE",
        headers,
      }),
    )
    expect(whDelete.status).toBe(200)

    // 6. POST /pii same-origin enforcement & 202 dispatch
    const piiCrossOrigin = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/pii`, {
        method: "POST",
        headers: {
          ...headers,
          Origin: "https://evil.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ requestId: "rt-pii-1", operation: { action: "list" } }),
      }),
    )
    expect(piiCrossOrigin.status).toBe(403)

    const piiOk = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/pii`, {
        method: "POST",
        headers: {
          ...headers,
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ requestId: "rt-pii-1", operation: { action: "list" } }),
      }),
    )
    expect(piiOk.status).toBe(202)
    await expect(piiOk.json()).resolves.toEqual({ dispatched: true, requestId: "rt-pii-1" })

    // 7. POST /reset-session (zero-D1-write getDb allowlisted)
    const resetRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/reset-session`, {
        method: "POST",
        headers,
      }),
    )
    expect(resetRes.status).toBe(200)
    await expect(resetRes.json()).resolves.toEqual({ ok: true })

    // 8. PATCH /active & DELETE /bots/:id
    const activeRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}/active`, {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ active: false }),
      }),
    )
    expect(activeRes.status).toBe(200)

    const deleteRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/${botId}`, {
        method: "DELETE",
        headers,
      }),
    )
    expect(deleteRes.status).toBe(204)
  })

  it("cleans approval requests on DELETE /api/community/messages/:id and returns 404 on approve for soft-deleted and orphan cards", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const nowIso = new Date().toISOString()
    const ownerSession = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "ApprovalDelOwner",
      tokenPrefix: "rt_appdel",
    })
    const owner = ownerSession.user
    const machineId = await insertRuntimeMachine(runtimeEnv.DB, {
      userId: owner.id,
      displayName: "Approval Host",
      hostname: "approval.local",
      availableRuntimes: [{ id: "codex-cli", status: "healthy", models: [{ id: "gpt-5.4" }] }],
    })
    const headers = ownerSession.headers({ "Content-Type": "application/json" })

    const botCreate = await worker.fetch(
      new Request("https://alook.ai/api/community/bots", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "CardRequesterBot",
          machineId,
          runtime: "codex-cli",
          model: "gpt-5.4",
          greet: false,
        }),
      }),
    )
    expect(botCreate.status).toBe(201)
    const botId = ((await botCreate.json()) as { bot: { id: string } }).bot.id

    const bcId = `req_bc_${crypto.randomUUID()}`
    const btId = `req_bt_${crypto.randomUUID()}`
    const ssId = `req_ss_${crypto.randomUUID()}`
    const bc = await queries.communityBotCreation.submitCreationRequest(primaryDb, owner.id, botId, {
      requestId: bcId,
      bots: [{ name: "ChildBot", machineId, backendId: "codex-cli", model: "gpt-5.4", reason: "Help" }],
    })
    const bt = await queries.communityBotTriggerRequest.submitBotTriggerRequest(primaryDb, owner.id, botId, {
      requestId: btId,
      action: "create",
      provider: "telegram",
      name: "TG Trigger",
      instruction: "Reply",
      reason: "Alerts",
    })
    const ss = await queries.communityServerSetup.submitServerSetupRequest(primaryDb, owner.id, botId, {
      requestId: ssId,
      name: "DeletedCardSpace",
      reason: "Work",
    })

    // Owner soft-deletes all 3 bot-authored approval card messages through HTTP DELETE.
    for (const msgId of [bc.row.messageId, bt.row.messageId, ss.row.messageId]) {
      const del = await worker.fetch(
        new Request(`https://alook.ai/api/community/messages/${msgId}`, {
          method: "DELETE",
          headers,
        }),
      )
      expect(del.status).toBe(204)
    }

    // Approving any of the 3 soft-deleted cards returns 404.
    const approveBc = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/creation-requests/${bcId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ decision: "approve" }),
      }),
    )
    expect(approveBc.status).toBe(404)

    const approveBt = await worker.fetch(
      new Request(`https://alook.ai/api/community/bots/trigger-requests/${btId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ decision: "approve", botToken: "123:test" }),
      }),
    )
    expect(approveBt.status).toBe(404)

    const approveSs = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/setup-requests/${ssId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ decision: "approve" }),
      }),
    )
    expect(approveSs.status).toBe(404)

    // Pre-existing legacy orphan card (row still present while message.deleted_at IS NOT NULL) also returns 404.
    const orphanSsId = `req_ss_orphan_${crypto.randomUUID()}`
    const orphanSs = await queries.communityServerSetup.submitServerSetupRequest(primaryDb, owner.id, botId, {
      requestId: orphanSsId,
      name: "OrphanCardSpace",
      reason: "Orphan",
    })
    await runtimeEnv.DB.prepare("UPDATE community_message SET deleted_at = ? WHERE id = ?")
      .bind(nowIso, orphanSs.row.messageId)
      .run()

    const approveOrphanSs = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/setup-requests/${orphanSsId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ decision: "approve" }),
      }),
    )
    expect(approveOrphanSs.status).toBe(404)
  })

  it("returns unreachable-mention hint for bot sends in private channel and side thread in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const ownerSession = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "HintOwner",
      tokenPrefix: "rt_hint_owner",
    })
    const headers = ownerSession.headers()
    const machineId = await insertRuntimeMachine(runtimeEnv.DB, {
      userId: ownerSession.user.id,
      displayName: "Hint Host",
      hostname: "hint.local",
      availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
    })

    const createBot = async (name: string) => {
      const res = await worker.fetch(
        new Request("https://alook.ai/api/community/bots", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            description: "Mention hint test bot",
            machineId,
            runtime: "claude",
            model: "claude-sonnet-4-6",
            greet: false,
          }),
        }),
      )
      expect(res.status).toBe(201)
      return ((await res.json()) as { bot: { id: string; name: string; discriminator: string } }).bot
    }

    const senderBot = await createBot("SenderBot")
    const outsideBot = await createBot("OutsideBot")
    const senderKey = await queries.communityMachine.mintAgentRunnerKey(primaryDb, {
      userId: ownerSession.user.id,
      machineId,
      agentId: senderBot.id,
    })

    // Create server + add both bots, create private category + private channel with only owner & senderBot.
    const srvRes = await worker.fetch(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "HintSpace" }),
      }),
    )
    expect(srvRes.status).toBe(201)
    const server = ((await srvRes.json()) as { server: { id: string; name: string; discriminator: string } }).server
    for (const botId of [senderBot.id, outsideBot.id]) {
      await queries.communityMember.addMember(primaryDb, { serverId: server.id, userId: botId, role: "member" })
    }

    const catRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/${server.id}/categories`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "PrivateVault", private: true }),
      }),
    )
    expect(catRes.status).toBe(201)
    const catJson = (await catRes.json()) as { id?: string; category?: { id: string } }
    const category = catJson.category?.id ?? catJson.id!

    const chRes = await worker.fetch(
      new Request("https://alook.ai/api/community/channels", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ serverId: server.id, name: "vault", type: "text", categoryId: category }),
      }),
    )
    expect(chRes.status).toBe(201)
    const chJson = (await chRes.json()) as { id?: string; channel?: { id: string } }
    const channel = chJson.channel?.id ?? chJson.id!
    await queries.communityChannel.createChannelMember(primaryDb, {
      channelId: channel,
      userId: senderBot.id,
      addedBy: ownerSession.user.id,
    })

    const channelRef = `/${server.name}#${server.discriminator}/vault`
    const botHeaders = {
      Authorization: `Bearer ${senderKey.runnerKey}`,
      "Content-Type": "application/json",
    }

    // 1. Private channel send mentioning outsideBot -> sent + hint naming outsideBot.
    const sendMissing = await worker.fetch(
      new Request("https://alook.ai/api/community/channels/resolve/messages", {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({
          channel: channelRef,
          content: { text: `Paging @${outsideBot.name}#${outsideBot.discriminator} here` },
        }),
      }),
    )
    expect(sendMissing.status).toBe(200)
    const sendMissingJson = (await sendMissing.json()) as { state: string; message: { seq: string }; hint?: string }
    expect(sendMissingJson.state).toBe("sent")
    expect(sendMissingJson.hint).toBe(
      `@${outsideBot.name}#${outsideBot.discriminator} is not in this channel and cannot see your message.`,
    )

    // 2. Private channel send mentioning owner (member) -> sent, NO hint.
    const sendMember = await worker.fetch(
      new Request("https://alook.ai/api/community/channels/resolve/messages", {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({
          channel: channelRef,
          content: { text: `Ping @${ownerSession.user.name}#${ownerSession.user.discriminator}` },
        }),
      }),
    )
    expect(sendMember.status).toBe(200)
    expect(((await sendMember.json()) as { hint?: string }).hint).toBeUndefined()

    // 3. Side thread under private channel -> checks parent channel -> hint naming outsideBot.
    const sendThread = await worker.fetch(
      new Request("https://alook.ai/api/community/channels/resolve/messages", {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({
          channel: `${channelRef}/#1`,
          content: { text: `Thread ping @${outsideBot.name}#${outsideBot.discriminator}` },
        }),
      }),
    )
    expect(sendThread.status).toBe(200)
    const sendThreadJson = (await sendThread.json()) as { state: string; hint?: string }
    expect(sendThreadJson.state).toBe("sent")
    expect(sendThreadJson.hint).toBe(
      `@${outsideBot.name}#${outsideBot.discriminator} is not in the parent channel and cannot see your message.`,
    )
  })

  it(
    "hides orphan bots on channel permissions/override clear while enforcing botDefaultPermission cleanup in workerd",
    async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const adminSession = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "OrphPermAdmin",
      tokenPrefix: "rt_orph_admin",
    })
    const leftOwner = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "OrphLeftOwner",
      tokenPrefix: "rt_orph_left",
    })
    const machineId = await insertRuntimeMachine(runtimeEnv.DB, {
      userId: leftOwner.user.id,
      displayName: "OrphHost",
      hostname: "orph.local",
      availableRuntimes: [{ id: "claude", status: "healthy" }],
    })
    const orphanBotRes = await worker.fetch(
      new Request("https://alook.ai/api/community/bots", {
        method: "POST",
        headers: { ...leftOwner.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "OrphRuntimeBot",
          description: "Orphan bot",
          machineId,
          runtime: "claude",
          greet: false,
        }),
      }),
    )
    expect(orphanBotRes.status).toBe(201)
    const orphanBot = ((await orphanBotRes.json()) as { bot: { id: string } }).bot
    const headers = adminSession.headers()

    const srvRes = await worker.fetch(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "OrphPermSrv" }),
      }),
    )
    expect(srvRes.status).toBe(201)
    const srvJson = (await srvRes.json()) as { server?: { id: string }; id?: string }
    const serverId = srvJson.server?.id ?? srvJson.id!

    // Add orphanBot directly to server with hide_my_bots = 0 while leftOwner is NOT a member.
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at)
       VALUES (?, ?, ?, 'member', 0, ?)`,
    )
      .bind(`sm_orph_${orphanBot.id}`, serverId, orphanBot.id, new Date().toISOString())
      .run()

    const chRes = await worker.fetch(
      new Request("https://alook.ai/api/community/channels", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ serverId, name: "orph-policy", type: "text" }),
      }),
    )
    expect(chRes.status).toBe(201)
    const chJson = (await chRes.json()) as { id?: string; channel?: { id: string } }
    const channelId = chJson.channel?.id ?? chJson.id!

    // Seed a follow for orphanBot, then tighten botDefaultPermission -> "none".
    const nowIso = new Date().toISOString()
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(orphanBot.id, channelId, serverId, nowIso, nowIso)
      .run()

    const patchRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channelId}`, {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ botDefaultPermission: "none" }),
      }),
    )
    expect(patchRes.status).toBe(200)

    // A-P2-1: orphanBot's follow was cleaned up when tightening to "none".
    const followRow = await runtimeEnv.DB.prepare(
      `SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = ? AND bot_id = ?`,
    )
      .bind(channelId, orphanBot.id)
      .first()
    expect(followRow).toBeNull()

    // A-P1-2: GET /permissions omits orphanBot from noAccessUserIds.
    const permListRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channelId}/permissions`, { headers }),
    )
    expect(permListRes.status).toBe(200)
    const permListJson = (await permListRes.json()) as { noAccessUserIds: string[] }
    expect(permListJson.noAccessUserIds).not.toContain(orphanBot.id)

    // A-P1-2: Grant read override, re-add follow, then DELETE override -> human parity response + follow cleaned up.
    const putRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channelId}/permissions/${orphanBot.id}`, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ permission: "read" }),
      }),
    )
    expect(putRes.status).toBe(200)
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(orphanBot.id, channelId, serverId, nowIso, nowIso)
      .run()

    const delRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channelId}/permissions/${orphanBot.id}`, {
        method: "DELETE",
        headers,
      }),
    )
    expect(delRes.status).toBe(200)
    const delJson = (await delRes.json()) as { permission: string | null; resultingPermission: string }
    expect(delJson).toMatchObject({ permission: null, resultingPermission: "write" })

    const followAfterClear = await runtimeEnv.DB.prepare(
      `SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = ? AND bot_id = ?`,
    )
      .bind(channelId, orphanBot.id)
      .first()
    expect(followAfterClear).toBeNull()
  })
})
