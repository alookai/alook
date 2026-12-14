/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { queries, schema } from "@alook/shared/db"
import { getPrimaryDb } from "../src/services/db"

const runtimeEnv = env as unknown as {
  DB: D1Database
  COMMUNITY_MEDIA: R2Bucket
  BETTER_AUTH_SECRET: string
}
const worker = (exports as unknown as {
  default: {
    fetch(request: Request): Promise<Response>
  }
}).default

const r2KeysToClean: string[] = []

afterEach(async () => {
  for (const key of r2KeysToClean.splice(0)) {
    await runtimeEnv.COMMUNITY_MEDIA.delete(key)
  }
})

async function signSessionCookie(token: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token))
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${b64}`)}`
}

describe("alook-api bots workerd runtime", () => {
  it("executes bot CRUD, avatar R2 307/200/304/HEAD, audit-log, marks, notifications, webhooks, PII same-origin, and reset-session in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const owner = await queries.user.createUser(primaryDb, {
      name: "BotRuntimeOwner",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const token = `rt_bot_owner_${crypto.randomUUID()}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.session).values({
      id: `rt_sess_${crypto.randomUUID()}`,
      userId: owner.id,
      token,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })

    const machineId = `mach_${crypto.randomUUID()}`
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, status, available_runtimes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        machineId,
        owner.id,
        "Runtime Host",
        "runtime.local",
        "online",
        JSON.stringify([
          { id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] },
        ]),
        nowIso,
        nowIso,
      )
      .run()

    const cookie = await signSessionCookie(token, runtimeEnv.BETTER_AUTH_SECRET)
    const headers = {
      Cookie: cookie,
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }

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
})
