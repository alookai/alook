/// <reference types="@cloudflare/vitest-plugin/types" />

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test"
import { env, exports } from "cloudflare:workers"
import {
  BUSINESS_SCHEMA_VERSION,
  WS_UPGRADE_AUTH_HEADER,
  signWsUpgradeAuth,
} from "@alook/shared"
import { describe, expect, it } from "vitest"
import { resolveRateLimitShardName } from "../src/rate-limit-sharding"
import { sendRuntimeWsJson } from "../src/test/ws-frame-validator"

const runtimeEnv = env as unknown as {
  DB: D1Database
  RATE_LIMIT_DO: DurableObjectNamespace
  WS_DO: DurableObjectNamespace
}

const worker = (exports as unknown as {
  default: { fetch(request: Request): Promise<Response> }
}).default

describe("ws-do workerd runtime", () => {
  it("loads production migrations and serves the production entrypoint", async () => {
    const schema = await runtimeEnv.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).bind("community_machine").first<{ name: string }>()
    expect(schema?.name).toBe("community_machine")

    const response = await worker.fetch(new Request("https://worker.test/health"))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: "ok" })

    const ready = await worker.fetch(new Request("https://worker.test/internal/ready"))
    expect(ready.status).toBe(200)
    expect(ready.headers.get("Cache-Control")).toBe("no-store")
    const readyBody = (await ready.json()) as {
      ok: boolean
      service: string
      schemaVersion: number
      versionId: string | null
      versionTimestamp: string | null
    }
    expect(readyBody).toEqual({
      ok: true,
      service: "alook-ws-do",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      versionId: expect.any(String),
      versionTimestamp: expect.any(String),
    })
    expect(readyBody.versionId?.length).toBeGreaterThan(0)

    const readyHead = await worker.fetch(new Request("https://worker.test/internal/ready", { method: "HEAD" }))
    expect(readyHead.status).toBe(200)
    expect(readyHead.headers.get("Cache-Control")).toBe("no-store")
    expect(await readyHead.text()).toBe("")

    const readyCrossOrigin = await worker.fetch(new Request("https://worker.test/internal/ready", {
      headers: { Origin: "https://evil.example" },
    }))
    expect(readyCrossOrigin.status).toBe(403)
  })

  it("uses a real Durable Object for strongly consistent rate limits", async () => {
    const key = crypto.randomUUID()
    const check = () => worker.fetch(new Request("https://worker.test/rate-limit/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "runtime-test", key, windowMs: 60_000, max: 2 }),
    }))

    await expect((await check()).json()).resolves.toEqual({ allowed: true })
    await expect((await check()).json()).resolves.toEqual({ allowed: true })
    await expect((await check()).json()).resolves.toMatchObject({ allowed: false })
  })

  it("isolates keys and scopes on sharded warm DOs with zero storage writes or alarms while keeping >60s limits durable", async () => {
    const baseKey = `user:${crypto.randomUUID()}`
    const shortCheck = (name: string, key: string, windowMs = 10_000, max = 1) =>
      worker.fetch(new Request("https://worker.test/rate-limit/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, key, windowMs, max }),
      }))

    const shardName = resolveRateLimitShardName("community:msgSend", baseKey)
    expect(shardName).toMatch(/^wnam-shard:(?:[0-9]|1[0-5])$/)

    await expect((await shortCheck("community:msgSend", baseKey, 10_000, 1)).json()).resolves.toEqual({ allowed: true })
    await expect((await shortCheck("community:msgSend", baseKey, 10_000, 1)).json()).resolves.toMatchObject({
      allowed: false,
      retryAfterSec: expect.any(Number),
    })

    // Colon-containing scope/key boundaries stay isolated even on the same shard DO directly.
    const shardStub = runtimeEnv.RATE_LIMIT_DO.get(runtimeEnv.RATE_LIMIT_DO.idFromName(shardName))
    const directSharded = (body: unknown) => shardStub.fetch(new Request("https://worker.test/check-sharded", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }))
    const tag = crypto.randomUUID()
    await expect((await directSharded({ scope: `a:${tag}`, key: "b", windowMs: 10_000, max: 1 })).json()).resolves.toEqual({ allowed: true })
    await expect((await directSharded({ scope: `a:${tag}`, key: "b", windowMs: 10_000, max: 1 })).json()).resolves.toMatchObject({ allowed: false })
    await expect((await directSharded({ scope: "a", key: `${tag}:b`, windowMs: 10_000, max: 1 })).json()).resolves.toEqual({ allowed: true })

    // Sharded hot path performs zero SQLite storage writes and schedules no alarm.
    await runInDurableObject(shardStub, async (_instance, state) => {
      const entries = await state.storage.list()
      expect(entries.size).toBe(0)
      expect(await state.storage.getAlarm()).toBeNull()
    })

    // Long fixed windows (> 60s) remain on durable per-key wnam: DOs with storage + cleanup alarm.
    const longKey = `feedback-${crypto.randomUUID()}`
    await expect((await shortCheck("community:feedback", longKey, 3_600_000, 2)).json()).resolves.toEqual({ allowed: true })
    const longStub = runtimeEnv.RATE_LIMIT_DO.get(
      runtimeEnv.RATE_LIMIT_DO.idFromName(`wnam:community:feedback:${longKey}`),
    )
    await runInDurableObject(longStub, async (_instance, state) => {
      expect(await state.storage.get("state")).toMatchObject({ count: 1 })
      expect(await state.storage.getAlarm()).toBeTypeOf("number")
    })

    // Upfront router validation and strict /check-sharded boundary validation reject invalid inputs with 400.
    expect((await shortCheck("community:msgSend", baseKey, 0, 1)).status).toBe(400)
    expect((await shortCheck("community:msgSend", baseKey, 10_000, -1)).status).toBe(400)
    expect((await directSharded({ scope: "community:feedback", key: baseKey, windowMs: 60_001, max: 1 })).status).toBe(400)
    expect((await directSharded({ scope: "", key: baseKey, windowMs: 10_000, max: 1 })).status).toBe(400)
    expect((await directSharded({ scope: "community:msgSend", key: "", windowMs: 10_000, max: 1 })).status).toBe(400)
    expect((await shardStub.fetch(new Request("https://worker.test/check-sharded", {
      method: "POST",
      body: "not-json",
    }))).status).toBe(400)
  })

  it("persists the counter across stubs for the same Durable Object id", async () => {
    const id = runtimeEnv.RATE_LIMIT_DO.idFromName(`runtime-${crypto.randomUUID()}`)
    const request = () => new Request("https://worker.test/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ windowMs: 60_000, max: 1 }),
    })

    const first = await runtimeEnv.RATE_LIMIT_DO.get(id).fetch(request())
    await expect(first.json()).resolves.toEqual({ allowed: true })

    const second = await runtimeEnv.RATE_LIMIT_DO.get(id).fetch(request())
    expect(second.status).toBe(200)
    await expect(second.json()).resolves.toMatchObject({
      allowed: false,
      retryAfterSec: expect.any(Number),
    })
  })

  it("resets expired storage and rejects invalid Durable Object requests", async () => {
    // 1. Cold hydration resets pre-existing expired storage row on first check.
    const coldId = runtimeEnv.RATE_LIMIT_DO.idFromName(`runtime-cold-${crypto.randomUUID()}`)
    const coldStub = runtimeEnv.RATE_LIMIT_DO.get(coldId)
    await runInDurableObject(coldStub, async (_instance, state) => {
      await state.storage.put("state", { count: 1, windowStart: Date.now() - 60_001 })
    })
    const checkCold = () => coldStub.fetch(new Request("https://worker.test/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ windowMs: 60_000, max: 1 }),
    }))
    await expect((await checkCold()).json()).resolves.toEqual({ allowed: true })
    await expect((await checkCold()).json()).resolves.toMatchObject({ allowed: false })
    await runInDurableObject(coldStub, async (_instance, state) => {
      await state.storage.put("state", { count: 1, windowStart: Date.now() - 2_000, windowEnd: Date.now() - 1_000 })
      await state.storage.setAlarm(Date.now() - 1_000)
    })
    expect(await runDurableObjectAlarm(coldStub)).toBe(true)
    await runInDurableObject(coldStub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull()
    })

    // 2. Warm in-memory hot window rolls over automatically after windowMs elapses without short alarms.
    const id = runtimeEnv.RATE_LIMIT_DO.idFromName(`runtime-${crypto.randomUUID()}`)
    const stub = runtimeEnv.RATE_LIMIT_DO.get(id)
    const checkWarm = (windowMs: number) => stub.fetch(new Request("https://worker.test/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ windowMs, max: 1 }),
    }))
    await expect((await checkWarm(60_000)).json()).resolves.toEqual({ allowed: true })
    await expect((await checkWarm(60_000)).json()).resolves.toMatchObject({ allowed: false })
    await new Promise((resolve) => setTimeout(resolve, 25))
    await expect((await checkWarm(10)).json()).resolves.toEqual({ allowed: true })
    // Deterministically expire and drain the 60s cleanup alarm without racing a live short timer.
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put("state", { count: 1, windowStart: Date.now() - 2_000, windowEnd: Date.now() - 1_000 })
      await state.storage.setAlarm(Date.now() - 1_000)
    })
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull()
    })

    const invalid = await stub.fetch(new Request("https://worker.test/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ windowMs: 0, max: -1 }),
    }))
    expect(invalid.status).toBe(400)

    const malformed = await stub.fetch(new Request("https://worker.test/check", {
      method: "POST",
      body: "not json",
    }))
    expect(malformed.status).toBe(400)

    const missing = await stub.fetch(new Request("https://worker.test/missing", {
      method: "POST",
    }))
    expect(missing.status).toBe(404)
  })

  it("upgrades through the real WebSocket Durable Object", async () => {
    const id = runtimeEnv.WS_DO.idFromName(`runtime-${crypto.randomUUID()}`)
    const response = await runtimeEnv.WS_DO.get(id).fetch(new Request(
      "https://worker.test/?userId=runtime-user",
      { headers: { Upgrade: "websocket" } },
    ))

    expect(response.status).toBe(101)
    expect(response.webSocket).not.toBeNull()
    const client = response.webSocket!
    client.accept()
    const closed = new Promise<CloseEvent>((resolve) => {
      client.addEventListener("close", resolve, { once: true })
    })
    client.close(1000, "runtime test complete")

    await expect(closed).resolves.toMatchObject({
      code: 1000,
      reason: "runtime test complete",
      wasClean: true,
    })
  })

  it("forwards single-user and bulk broadcasts with bounded timeout signals through real Durable Objects", async () => {
    const userId = `runtime-broadcast-${crypto.randomUUID()}`
    const single = await worker.fetch(new Request(`https://worker.test/broadcast/user/${userId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "runtime.ping" }),
    }))
    expect(single.status).toBe(200)
    await expect(single.json()).resolves.toEqual({ sent: 0 })

    const bulk = await worker.fetch(new Request("https://worker.test/broadcast/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userIds: [userId], message: { type: "runtime.ping" } }),
    }))
    expect(bulk.status).toBe(200)
    await expect(bulk.json()).resolves.toEqual({ sent: 0 })
  })

  it("allows N-1 headerless bodyless POSTs to machine control routes in workerd while still rejecting text/plain and Origin", async () => {
    const id = crypto.randomUUID()
    for (const path of [
      `/community-machine/do-${id}/force-close`,
      `/community-machine/by-id/mach-${id}/forward-stop`,
      `/community-machine/by-id/mach-${id}/forward-refresh`,
      `/community-machine/by-id/mach-${id}/forward-update`,
    ]) {
      const res = await worker.fetch(new Request(`https://worker.test${path}`, { method: "POST" }))
      expect(res.status).not.toBe(415)
      expect(res.status).toBe(200)
    }

    const wrongType = await worker.fetch(new Request(`https://worker.test/broadcast/user/u-${id}`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ type: "runtime.ping" }),
    }))
    expect(wrongType.status).toBe(415)

    const crossOrigin = await worker.fetch(new Request(`https://worker.test/broadcast/user/u-${id}`, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ type: "runtime.ping" }),
    }))
    expect(crossOrigin.status).toBe(403)
  })

  it("delivers 1-RTT auth.ok, auth.error+1008 on stale contract, and 1008 on invalid session in workerd", async () => {
    const secret = "workerd-upgrade-secret"
    const userId = `u_upgrade_${crypto.randomUUID().slice(0, 8)}`
    const sessionToken = `tok_${crypto.randomUUID()}`
    const now = new Date().toISOString()
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString()
    await runtimeEnv.DB.prepare(
      "INSERT INTO user (id, name, discriminator, email, emailVerified, isBot, createdAt, updatedAt)"
      + " VALUES (?, ?, ?, ?, 1, 0, ?, ?)",
    ).bind(userId, "UpgradeUser", "1234", `${userId}@example.test`, now, now).run()
    await runtimeEnv.DB.prepare(
      "INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(`sess_${userId}`, sessionToken, userId, expiresAt, now, now).run()

    const stub = runtimeEnv.WS_DO.get(runtimeEnv.WS_DO.idFromName(`user:${userId}`))
    let prevInternalToken: string | undefined
    await runInDurableObject(stub, async (instance) => {
      const targetEnv = (instance as unknown as { env: { ALOOK_INTERNAL_TOKEN?: string } }).env
      prevInternalToken = targetEnv.ALOOK_INTERNAL_TOKEN
      targetEnv.ALOOK_INTERNAL_TOKEN = secret
    })

    try {
      // 1. Valid 1-RTT upgrade -> receives auth.ok without sending any client frame, 0 DO alarms
      const okAuth = (await signWsUpgradeAuth(userId, String(BUSINESS_SCHEMA_VERSION), sessionToken, secret))!
      const okRes = await stub.fetch(new Request(
        `https://worker.test/ws?userId=${userId}&communityContract=${BUSINESS_SCHEMA_VERSION}&clientKind=web`,
        {
          headers: {
            Upgrade: "websocket",
            [WS_UPGRADE_AUTH_HEADER]: okAuth,
          },
        },
      ))
      expect(okRes.status).toBe(101)
      const okWs = okRes.webSocket!
      const firstFrame = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for 1-RTT auth.ok")), 3_000)
        okWs.addEventListener("message", (event) => {
          clearTimeout(timer)
          resolve(JSON.parse(String(event.data)) as Record<string, unknown>)
        }, { once: true })
      })
      okWs.accept()
      try {
        await expect(firstFrame).resolves.toEqual({
          type: "auth.ok",
          communityContract: BUSINESS_SCHEMA_VERSION,
        })
        await runInDurableObject(stub, async (_instance, state) => {
          expect(await state.storage.getAlarm()).toBeNull()
        })
      } finally {
        okWs.close(1000, "done")
      }

      // 2. Stale contract on Upgrade -> falls back to post-101 auth so auth.error + 1008 deliver cleanly in workerd
      const staleContract = String(BUSINESS_SCHEMA_VERSION - 1)
      const staleAuth = (await signWsUpgradeAuth(userId, staleContract, sessionToken, secret))!
      const staleRes = await stub.fetch(new Request(
        `https://worker.test/ws?userId=${userId}&communityContract=${staleContract}`,
        {
          headers: {
            Upgrade: "websocket",
            [WS_UPGRADE_AUTH_HEADER]: staleAuth,
          },
        },
      ))
      expect(staleRes.status).toBe(101)
      const staleWs = staleRes.webSocket!
      const staleEvents = new Promise<{ frame: Record<string, unknown>; close: { code: number; reason: string } }>(
        (resolve, reject) => {
          let frame: Record<string, unknown> | null = null
          const timer = setTimeout(() => reject(new Error("timed out waiting for auth.error + close")), 3_000)
          staleWs.addEventListener("message", (event) => {
            frame = JSON.parse(String(event.data)) as Record<string, unknown>
          }, { once: true })
          staleWs.addEventListener("close", (event) => {
            clearTimeout(timer)
            resolve({ frame: frame ?? {}, close: { code: event.code, reason: event.reason } })
          }, { once: true })
        },
      )
      staleWs.accept()
      sendRuntimeWsJson(staleWs, {
        type: "auth",
        token: sessionToken,
        communityContract: BUSINESS_SCHEMA_VERSION - 1,
      }, { allowInvalid: true })
      await expect(staleEvents).resolves.toEqual({
        frame: {
          type: "auth.error",
          error: "Unsupported community contract",
          communityContract: BUSINESS_SCHEMA_VERSION,
        },
        close: { code: 1008, reason: "Unsupported community contract" },
      })

      // 3. Invalid session on Upgrade -> falls back to post-101 auth, then closes 1008 Unauthorized cleanly in workerd
      const badAuth = (await signWsUpgradeAuth(
        userId,
        String(BUSINESS_SCHEMA_VERSION),
        "nonexistent-session",
        secret,
      ))!
      const badRes = await stub.fetch(new Request(
        `https://worker.test/ws?userId=${userId}&communityContract=${BUSINESS_SCHEMA_VERSION}`,
        {
          headers: {
            Upgrade: "websocket",
            [WS_UPGRADE_AUTH_HEADER]: badAuth,
          },
        },
      ))
      expect(badRes.status).toBe(101)
      const badWs = badRes.webSocket!
      const badClose = new Promise<{ code: number; reason: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for 1008 close")), 3_000)
        badWs.addEventListener("close", (event) => {
          clearTimeout(timer)
          resolve({ code: event.code, reason: event.reason })
        }, { once: true })
      })
      badWs.accept()
      sendRuntimeWsJson(badWs, {
        type: "auth",
        token: "nonexistent-session",
        communityContract: BUSINESS_SCHEMA_VERSION,
      })
      await expect(badClose).resolves.toEqual({ code: 1008, reason: "Unauthorized" })
    } finally {
      await runInDurableObject(stub, async (instance) => {
        const targetEnv = (instance as unknown as { env: { ALOOK_INTERNAL_TOKEN?: string } }).env
        if (prevInternalToken === undefined) delete targetEnv.ALOOK_INTERNAL_TOKEN
        else targetEnv.ALOOK_INTERNAL_TOKEN = prevInternalToken
      })
    }
  })
})
