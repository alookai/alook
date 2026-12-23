/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { queries, schema } from "@alook/shared/db"
import { getDb, getPrimaryDb } from "../src/services/db"

const runtimeEnv = env as unknown as {
  DB: D1Database
  COMMUNITY_MEDIA: R2Bucket
  BUG_REPORTS: R2Bucket
  BETTER_AUTH_SECRET: string
}
const worker = (exports as unknown as {
  default: {
    fetch(request: Request): Promise<Response>
    scheduled(controller?: { cron?: string; scheduledTime?: number }): Promise<unknown>
  }
}).default

const r2KeysToClean: string[] = []
const bugReportKeysToClean: string[] = []

afterEach(async () => {
  for (const key of r2KeysToClean.splice(0)) {
    await runtimeEnv.COMMUNITY_MEDIA.delete(key)
  }
  for (const key of bugReportKeysToClean.splice(0)) {
    await runtimeEnv.BUG_REPORTS.delete(key)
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

describe("alook-api workerd runtime", () => {
  it("loads production D1 migrations and serves GET /api/health", async () => {
    const table = await runtimeEnv.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).bind("community_message").first<{ name: string }>()
    expect(table?.name).toBe("community_message")

    const response = await worker.fetch(new Request("https://alook.ai/api/health"))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: "ok" })
    expect(response.headers.get("X-Request-ID")).toBeTruthy()

    const ready = await worker.fetch(new Request("https://alook.ai/api/health/ready"))
    expect(ready.status).toBe(200)
    expect(ready.headers.get("Cache-Control")).toBe("no-store")
    const readyBody = (await ready.json()) as {
      ok: boolean
      schemaVersion: number
      apiVersionId: string | null
      wsVersionId: string | null
      wsSchemaVersion: number
      checks: { api: boolean; wsDo: boolean; d1: boolean }
    }
    expect(readyBody).toEqual({
      ok: true,
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      apiVersionId: expect.any(String),
      wsVersionId: "ws-do-runtime-v1",
      wsSchemaVersion: BUSINESS_SCHEMA_VERSION,
      checks: { api: true, wsDo: true, d1: true },
    })
    expect(readyBody.apiVersionId?.length).toBeGreaterThan(0)

    const readyHead = await worker.fetch(
      new Request("https://alook.ai/api/health/ready", { method: "HEAD" }),
    )
    expect(readyHead.status).toBe(200)
    expect(readyHead.headers.get("Cache-Control")).toBe("no-store")
    expect(await readyHead.text()).toBe("")

    const blockedReady = await worker.fetch(new Request("https://alook.page/api/health/ready"))
    expect(blockedReady.status).toBe(404)
    expect(blockedReady.headers.get("Cache-Control")).toBe("no-store")
  })

  it("reads and writes through D1 primary and unconstrained sessions in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const created = await queries.user.createUser(primaryDb, {
      name: "ApiRuntimeUser",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const readDb = getDb(runtimeEnv.DB)
    const found = await queries.user.getUsersByIds(readDb, [created.id])
    expect(found.map((row) => row.id)).toEqual([created.id])
  })

  it("enforces alook.page host isolation, forwards WS upgrades, and short-circuits legacy /api/daemon/* 404", async () => {
    const blocked = await worker.fetch(new Request("https://alook.page/api/health"))
    expect(blocked.status).toBe(404)
    expect(blocked.headers.get("Cache-Control")).toBe("no-store")

    const wsUpgrade = await worker.fetch(
      new Request("https://alook.ai/api/ws/user?userId=u-runtime", {
        headers: { Upgrade: "websocket", "X-Alook-Internal": "forged" },
      }),
    )
    expect(wsUpgrade.status).toBe(101)
    const socket = wsUpgrade.webSocket
    expect(socket).toBeTruthy()
    const payload = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for WS frame")), 2_000)
      socket!.addEventListener("message", (event) => {
        clearTimeout(timer)
        resolve(typeof event.data === "string" ? event.data : "")
      })
      socket!.accept()
    })
    expect(JSON.parse(payload)).toEqual({
      forwarded: true,
      pathname: "/api/ws/user",
      search: "?userId=u-runtime",
      hasInternal: false,
    })

    const legacyDaemon = await worker.fetch(
      new Request("https://alook.ai/api/daemon/heartbeat", { method: "POST" }),
    )
    expect(legacyDaemon.status).toBe(404)
    expect(legacyDaemon.headers.get("Cache-Control")).toBe("no-store")
    await expect(legacyDaemon.json()).resolves.toEqual({ error: "not found" })
  })

  it("authenticates Better Auth cookies against migrated D1 and serves read-state, attachment download, Range, HTML preview, and real workerd R2 conditional 304", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const user = await queries.user.createUser(primaryDb, {
      name: "RuntimeHuman",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const token = `rt_tok_${crypto.randomUUID()}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.session).values({
      id: `rt_sess_${crypto.randomUUID()}`,
      userId: user.id,
      token,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    const cookie = await signSessionCookie(token, runtimeEnv.BETTER_AUTH_SECRET)

    const readStateRes = await worker.fetch(
      new Request("https://alook.ai/api/community/users/me/read-state", {
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }),
    )
    expect(readStateRes.status).toBe(200)
    expect(readStateRes.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    await expect(readStateRes.json()).resolves.toEqual({ revision: 0, readStates: [] })

    const imgKey = `runtime-att/${crypto.randomUUID()}/photo.png`
    const thumbKey = `runtime-att/${crypto.randomUUID()}/photo.thumb.jpg`
    r2KeysToClean.push(imgKey, thumbKey)
    const imgBytes = new TextEncoder().encode("png-runtime-bytes")
    const thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
    const storedImg = await runtimeEnv.COMMUNITY_MEDIA.put(imgKey, imgBytes, {
      httpMetadata: { contentType: "image/png" },
    })
    const storedThumb = await runtimeEnv.COMMUNITY_MEDIA.put(thumbKey, thumbBytes, {
      httpMetadata: { contentType: "image/jpeg" },
    })
    expect(storedImg?.httpEtag.startsWith('"')).toBe(true)
    expect(storedThumb?.httpEtag.startsWith('"')).toBe(true)

    const attachment = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: user.id,
      r2Key: imgKey,
      thumbnailR2Key: thumbKey,
      filename: "photo.png",
      contentType: "image/png",
      size: imgBytes.byteLength,
    })

    const freshImg = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/ch-any/attachments/${attachment.id}`, {
        headers: { Cookie: cookie },
      }),
    )
    expect(freshImg.status).toBe(200)
    expect(freshImg.headers.get("ETag")).toBe(storedImg!.httpEtag)
    expect(freshImg.headers.get("Content-Type")).toBe("image/png")
    expect(new Uint8Array(await freshImg.arrayBuffer())).toEqual(imgBytes)

    const quoted304 = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/ch-any/attachments/${attachment.id}`, {
        headers: { Cookie: cookie, "If-None-Match": storedImg!.httpEtag },
      }),
    )
    expect(quoted304.status).toBe(304)
    expect(quoted304.headers.get("ETag")).toBe(storedImg!.httpEtag)
    expect(quoted304.body).toBeNull()

    const weak304 = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/ch-any/attachments/${attachment.id}/thumbnail`, {
        headers: { Cookie: cookie, "If-None-Match": `W/${storedThumb!.httpEtag}` },
      }),
    )
    expect(weak304.status).toBe(304)
    expect(weak304.headers.get("ETag")).toBe(storedThumb!.httpEtag)
    expect(weak304.body).toBeNull()

    for (const malformed of ["unquoted-etag", '"unclosed-etag', "W/unquoted"]) {
      const fallback = await worker.fetch(
        new Request(`https://alook.ai/api/community/channels/ch-any/attachments/${attachment.id}/thumbnail`, {
          headers: { Cookie: cookie, "If-None-Match": malformed },
        }),
      )
      expect(fallback.status, `malformed If-None-Match ${malformed}`).toBe(200)
      expect(fallback.headers.get("ETag")).toBe(storedThumb!.httpEtag)
      expect(new Uint8Array(await fallback.arrayBuffer())).toEqual(thumbBytes)
    }

    const htmlKey = `runtime-att/${crypto.randomUUID()}/card.html`
    r2KeysToClean.push(htmlKey)
    const htmlPayload = new TextEncoder().encode("<!doctype html><html><body><p>ok</p></body></html>")
    await runtimeEnv.COMMUNITY_MEDIA.put(htmlKey, htmlPayload, {
      httpMetadata: { contentType: "text/html" },
    })
    const htmlAttachment = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: user.id,
      r2Key: htmlKey,
      thumbnailR2Key: null,
      filename: "card.html",
      contentType: "text/html",
      size: htmlPayload.byteLength,
    })
    const legacyPreviewRemoved = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/channels/ch-any/attachments/${htmlAttachment.id}?preview=html`,
        {
          headers: {
            Cookie: cookie,
            "Sec-Fetch-Dest": "iframe",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "same-origin",
          },
        },
      ),
    )
    expect(legacyPreviewRemoved.status).toBe(404)
    expect(legacyPreviewRemoved.headers.get("Cache-Control")).toBe("private, no-store")

    const tokenRes = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/channels/ch-any/attachments/${htmlAttachment.id}/preview-token`,
        {
          method: "POST",
          headers: {
            Cookie: cookie,
            [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          },
        },
      ),
    )
    expect(tokenRes.status).toBe(200)
    const { previewUrl } = (await tokenRes.json()) as { previewUrl: string }
    const previewRes = await worker.fetch(
      new Request(previewUrl, {
        headers: {
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    )
    expect(previewRes.status).toBe(200)
    expect(previewRes.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    expect(previewRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors https://alook.ai")
    expect(previewRes.headers.get("Vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")
    expect(await previewRes.text()).toContain("alook-html-ready")

    const humanChannels = await worker.fetch(
      new Request("https://alook.ai/api/community/servers/channels", {
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }),
    )
    expect(humanChannels.status).toBe(404)
  })

  it("executes server CRUD, idempotency replay, category reorder, R2 icon 307/200/304/HEAD, and server delete cleanup in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const owner = await queries.user.createUser(primaryDb, {
      name: "RuntimeOwner",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const token = `rt_srv_${crypto.randomUUID()}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.session).values({
      id: `rt_sess_${crypto.randomUUID()}`,
      userId: owner.id,
      token,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    const cookie = await signSessionCookie(token, runtimeEnv.BETTER_AUTH_SECRET)
    const contractHeaders = {
      Cookie: cookie,
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }

    const idempotencyKey = `srv-${crypto.randomUUID()}`
    const createBody = JSON.stringify({ name: "runtime-lab", description: "Workerd test" })
    const createdRes = await worker.fetch(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: {
          ...contractHeaders,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: createBody,
      }),
    )
    expect(createdRes.status).toBe(201)
    const createdJson = (await createdRes.json()) as { server: { id: string } }
    const serverId = createdJson.server.id

    const replayRes = await worker.fetch(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: {
          ...contractHeaders,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: createBody,
      }),
    )
    expect(replayRes.status).toBe(201)
    expect(replayRes.headers.get("Idempotency-Replayed")).toBe("true")
    await expect(replayRes.json()).resolves.toEqual(createdJson)

    const cat1Res = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/${serverId}/categories`, {
        method: "POST",
        headers: { ...contractHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Alpha" }),
      }),
    )
    expect(cat1Res.status).toBe(201)
    const cat1 = ((await cat1Res.json()) as { category: { id: string } }).category

    const cat2Res = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/${serverId}/categories`, {
        method: "POST",
        headers: { ...contractHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Beta" }),
      }),
    )
    expect(cat2Res.status).toBe(201)
    const cat2 = ((await cat2Res.json()) as { category: { id: string } }).category

    const reorderRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/${serverId}/categories/reorder`, {
        method: "PATCH",
        headers: { ...contractHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryIds: [cat2.id, cat1.id] }),
      }),
    )
    expect(reorderRes.status).toBe(200)

    const listCatRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/${serverId}/categories`, {
        headers: contractHeaders,
      }),
    )
    expect(listCatRes.status).toBe(200)
    const listCatJson = (await listCatRes.json()) as {
      categories: Array<{ id: string; serverId: string; position: number }>
    }
    const reorderedSubset = listCatJson.categories.filter(
      (cat) => cat.id === cat1.id || cat.id === cat2.id,
    )
    expect(reorderedSubset.map((cat) => [cat.id, cat.serverId, cat.position])).toEqual([
      [cat2.id, serverId, 0],
      [cat1.id, serverId, 1],
    ])

    const iconForm = new FormData()
    const iconBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    iconForm.append("file", new File([iconBytes], "server.png", { type: "image/png" }))
    const iconUpload = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/${serverId}/icon`, {
        method: "POST",
        headers: contractHeaders,
        body: iconForm,
      }),
    )
    expect(iconUpload.status).toBe(200)
    const { url: iconUrl } = (await iconUpload.json()) as { url: string }
    const iconKey = new URL(`https://alook.ai${iconUrl}`).searchParams.get("v")!
    r2KeysToClean.push(iconKey)

    const staleRedirect = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/${serverId}/icon?v=wrong`, {
        headers: { Cookie: cookie },
        redirect: "manual",
      }),
    )
    expect(staleRedirect.status).toBe(307)
    expect(staleRedirect.headers.get("Location")).toBe(iconUrl)

    const freshIcon = await worker.fetch(
      new Request(`https://alook.ai${iconUrl}`, { headers: { Cookie: cookie } }),
    )
    expect(freshIcon.status).toBe(200)
    const etag = freshIcon.headers.get("ETag")!
    expect(etag.startsWith('"')).toBe(true)
    expect(freshIcon.headers.get("Vary")).toBe("Authorization, X-Alook-Bot-Id")
    expect(new Uint8Array(await freshIcon.arrayBuffer())).toEqual(iconBytes)

    const notModifiedIcon = await worker.fetch(
      new Request(`https://alook.ai${iconUrl}`, {
        headers: { Cookie: cookie, "If-None-Match": `W/${etag}` },
      }),
    )
    expect(notModifiedIcon.status).toBe(304)
    expect(notModifiedIcon.body).toBeNull()

    const headIcon = await worker.fetch(
      new Request(`https://alook.ai${iconUrl}`, {
        method: "HEAD",
        headers: { Cookie: cookie },
      }),
    )
    expect(headIcon.status).toBe(200)
    expect(headIcon.body).toBeNull()

    const deleteRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/${serverId}`, {
        method: "DELETE",
        headers: contractHeaders,
      }),
    )
    expect(deleteRes.status).toBe(204)
  })

  it("executes friend request, idempotency replay, accept, accepted list, presence, and remove in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const alice = await queries.user.createUser(primaryDb, {
      name: "RuntimeAlice",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const bob = await queries.user.createUser(primaryDb, {
      name: "RuntimeBob",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const nowIso = new Date().toISOString()
    const aliceToken = `rt_alice_${crypto.randomUUID()}`
    const bobToken = `rt_bob_${crypto.randomUUID()}`
    await primaryDb.insert(schema.session).values([
      {
        id: `rt_sess_${crypto.randomUUID()}`,
        userId: alice.id,
        token: aliceToken,
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: `rt_sess_${crypto.randomUUID()}`,
        userId: bob.id,
        token: bobToken,
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ])
    const aliceHeaders = {
      Cookie: await signSessionCookie(aliceToken, runtimeEnv.BETTER_AUTH_SECRET),
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }
    const bobHeaders = {
      Cookie: await signSessionCookie(bobToken, runtimeEnv.BETTER_AUTH_SECRET),
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }

    const reqKey = `fr-${crypto.randomUUID()}`
    const reqRes = await worker.fetch(
      new Request("https://alook.ai/api/community/friends/request", {
        method: "POST",
        headers: {
          ...aliceHeaders,
          "Content-Type": "application/json",
          "Idempotency-Key": reqKey,
        },
        body: JSON.stringify({ userId: bob.id }),
      }),
    )
    expect(reqRes.status).toBe(201)
    const friendship = (await reqRes.json()) as { id: string; status: string }
    expect(friendship.status).toBe("pending")

    const reqReplay = await worker.fetch(
      new Request("https://alook.ai/api/community/friends/request", {
        method: "POST",
        headers: {
          ...aliceHeaders,
          "Content-Type": "application/json",
          "Idempotency-Key": reqKey,
        },
        body: JSON.stringify({ userId: bob.id }),
      }),
    )
    expect(reqReplay.status).toBe(201)
    expect(reqReplay.headers.get("Idempotency-Replayed")).toBe("true")

    const pendingRes = await worker.fetch(
      new Request("https://alook.ai/api/community/friends/pending", { headers: bobHeaders }),
    )
    expect(pendingRes.status).toBe(200)
    const pendingJson = (await pendingRes.json()) as {
      pending: Array<{ id: string; userId: string; kind: string }>
    }
    expect(pendingJson.pending).toEqual([
      { id: friendship.id, userId: alice.id, kind: "incoming", needsOwnerApproval: null },
    ])

    const acceptRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/friends/${friendship.id}/accept`, {
        method: "POST",
        headers: bobHeaders,
      }),
    )
    expect(acceptRes.status).toBe(200)

    const acceptedRes = await worker.fetch(
      new Request("https://alook.ai/api/community/friends/accepted", { headers: aliceHeaders }),
    )
    expect(acceptedRes.status).toBe(200)
    const acceptedJson = (await acceptedRes.json()) as {
      friends: Array<{ id: string; userId: string }>
    }
    expect(acceptedJson.friends.map((row) => row.userId)).toEqual([bob.id])

    const presenceRes = await worker.fetch(
      new Request("https://alook.ai/api/community/friends/presence", { headers: aliceHeaders }),
    )
    expect(presenceRes.status).toBe(200)
    await expect(presenceRes.json()).resolves.toEqual({ online: [], offline: [] })

    const removeRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/friends/${friendship.id}`, {
        method: "DELETE",
        headers: aliceHeaders,
      }),
    )
    expect(removeRes.status).toBe(204)

    const afterRemove = await worker.fetch(
      new Request("https://alook.ai/api/community/friends/accepted", { headers: aliceHeaders }),
    )
    expect(afterRemove.status).toBe(200)
    const afterJson = (await afterRemove.json()) as { friends: unknown[] }
    expect(afterJson.friends).toEqual([])
  })

  it("executes profile rename, avatar R2 upload + 307/200/304, invites info/join/revoke, push devices, channel-ref, and DM/rail endpoints in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const owner = await queries.user.createUser(primaryDb, {
      name: "Phase2Owner",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const guest = await queries.user.createUser(primaryDb, {
      name: "Phase2Guest",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const nowIso = new Date().toISOString()
    const ownerToken = `rt_p2o_${crypto.randomUUID()}`
    const guestToken = `rt_p2g_${crypto.randomUUID()}`
    await primaryDb.insert(schema.session).values([
      {
        id: `rt_sess_${crypto.randomUUID()}`,
        userId: owner.id,
        token: ownerToken,
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: `rt_sess_${crypto.randomUUID()}`,
        userId: guest.id,
        token: guestToken,
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ])
    const ownerCookie = await signSessionCookie(ownerToken, runtimeEnv.BETTER_AUTH_SECRET)
    const guestCookie = await signSessionCookie(guestToken, runtimeEnv.BETTER_AUTH_SECRET)
    const contractHeader = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }
    const ownerHeaders = { Cookie: ownerCookie, ...contractHeader }
    const guestHeaders = { Cookie: guestCookie, ...contractHeader }

    const renameRes = await worker.fetch(
      new Request("https://alook.ai/api/community/users/me/profile", {
        method: "PATCH",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Phase2Renamed", aboutMe: "Ready in workerd" }),
      }),
    )
    expect(renameRes.status).toBe(200)
    expect(
      renameRes.headers
        .getSetCookie()
        .some((c) => c.startsWith("__Secure-better-auth.session_data=; Max-Age=0")),
    ).toBe(true)
    await expect(renameRes.json()).resolves.toMatchObject({
      id: owner.id,
      name: "Phase2Renamed",
      aboutMe: "Ready in workerd",
    })

    const avatarForm = new FormData()
    const avatarBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    avatarForm.append("file", new File([avatarBytes], "avatar.png", { type: "image/png" }))
    const avatarUpload = await worker.fetch(
      new Request("https://alook.ai/api/community/users/me/avatar", {
        method: "POST",
        headers: ownerHeaders,
        body: avatarForm,
      }),
    )
    expect(avatarUpload.status).toBe(200)
    const avatarJson = (await avatarUpload.json()) as { url: string; avatarVersion: number }
    expect(avatarJson.avatarVersion).toBe(1)
    r2KeysToClean.push(`user-avatar/${owner.id}`)
    const liveAvatar = await queries.user.getLiveHumanAvatarState(primaryDb, owner.id)
    if (liveAvatar?.avatarObjectKey) r2KeysToClean.push(liveAvatar.avatarObjectKey)

    const staleAvatarRedirect = await worker.fetch(
      new Request(`https://alook.ai/api/community/users/${owner.id}/avatar?v=0`, {
        headers: { Cookie: ownerCookie },
        redirect: "manual",
      }),
    )
    expect(staleAvatarRedirect.status).toBe(307)
    expect(staleAvatarRedirect.headers.get("Location")).toBe(avatarJson.url)

    const freshAvatar = await worker.fetch(
      new Request(`https://alook.ai${avatarJson.url}`, { headers: { Cookie: ownerCookie } }),
    )
    expect(freshAvatar.status).toBe(200)
    const avatarEtag = freshAvatar.headers.get("ETag")!
    expect(avatarEtag.startsWith('"')).toBe(true)
    expect(new Uint8Array(await freshAvatar.arrayBuffer())).toEqual(avatarBytes)

    const avatar304 = await worker.fetch(
      new Request(`https://alook.ai${avatarJson.url}`, {
        headers: { Cookie: ownerCookie, "If-None-Match": `W/${avatarEtag}` },
      }),
    )
    expect(avatar304.status).toBe(304)

    const serverCreate = await worker.fetch(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "phase2-lab" }),
      }),
    )
    expect(serverCreate.status).toBe(201)
    const createdServer = (
      (await serverCreate.json()) as { server: { id: string; name: string; discriminator: string } }
    ).server

    const inviteCreate = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/${createdServer.id}/invites`, {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ maxUses: 5 }),
      }),
    )
    expect(inviteCreate.status).toBe(201)
    const inviteToken = ((await inviteCreate.json()) as { invite: { token: string } }).invite.token

    const anonInfo = await worker.fetch(
      new Request(`https://alook.ai/api/community/invites/${inviteToken}/info`, {
        headers: contractHeader,
      }),
    )
    expect(anonInfo.status).toBe(200)
    await expect(anonInfo.json()).resolves.toMatchObject({
      serverId: createdServer.id,
      serverName: "phase2-lab",
    })

    const guestJoin = await worker.fetch(
      new Request(`https://alook.ai/api/community/invites/${inviteToken}/join`, {
        method: "POST",
        headers: guestHeaders,
      }),
    )
    expect(guestJoin.status).toBe(200)
    await expect(guestJoin.json()).resolves.toMatchObject({ serverId: createdServer.id })

    const channelRefRes = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/channel-ref?ref=${encodeURIComponent(`/${createdServer.name}#${createdServer.discriminator}/all`)}`,
        { headers: guestHeaders },
      ),
    )
    expect(channelRefRes.status).toBe(200)

    const revokeInvite = await worker.fetch(
      new Request(`https://alook.ai/api/community/invites/${inviteToken}`, {
        method: "DELETE",
        headers: ownerHeaders,
      }),
    )
    expect(revokeInvite.status).toBe(204)

    const dmsRes = await worker.fetch(
      new Request("https://alook.ai/api/community/users/me/dms", { headers: ownerHeaders }),
    )
    expect(dmsRes.status).toBe(200)
    await expect(dmsRes.json()).resolves.toMatchObject({ conversations: [] })

    const attentionRes = await worker.fetch(
      new Request("https://alook.ai/api/community/users/me/attention", { headers: ownerHeaders }),
    )
    expect(attentionRes.status).toBe(200)

    const deleteDeviceRes = await worker.fetch(
      new Request("https://alook.ai/api/community/notifications/devices/runtime-inst-01", {
        method: "DELETE",
        headers: { ...ownerHeaders, Origin: "https://alook.ai" },
      }),
    )
    expect(deleteDeviceRes.status).toBe(204)

    const funnelDenied = await worker.fetch(
      new Request("https://alook.ai/api/community/analytics/funnel-events?event=legacy", {
        method: "POST",
        headers: {
          ...contractHeader,
          Origin: "https://alook.ai",
          Cookie: `${ownerCookie}; alook_analytics_consent=v1.denied`,
        },
      }),
    )
    expect(funnelDenied.status).toBe(200)
    await expect(funnelDenied.json()).resolves.toEqual({ events: [] })
  })

  it("executes machine pairing, daemon activation, diagnostic R2 upload, refresh, delete, and automation code lifecycle in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const owner = await queries.user.createUser(primaryDb, {
      name: "RuntimeDaemonOwner",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const token = `rt_dm_${crypto.randomUUID()}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.session).values({
      id: `rt_sess_${crypto.randomUUID()}`,
      userId: owner.id,
      token,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    const humanHeaders = {
      Cookie: await signSessionCookie(token, runtimeEnv.BETTER_AUTH_SECRET),
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }

    const pairRes = await worker.fetch(
      new Request("https://alook.ai/api/community/machines/pair", {
        method: "POST",
        headers: humanHeaders,
      }),
    )
    expect(pairRes.status).toBe(200)
    const { tokenId } = (await pairRes.json()) as { tokenId: string }
    expect(tokenId.startsWith("cmt_")).toBe(true)

    const activateRes = await worker.fetch(
      new Request("https://alook.ai/api/community/daemon/activate", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenId}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          hostname: "runtime-host",
          platform: "darwin",
          arch: "arm64",
          daemonVersion: "0.1.94",
        }),
      }),
    )
    expect(activateRes.status).toBe(200)
    const activated = (await activateRes.json()) as {
      credential: string
      machineId: string
      ownerUserId: string
      sessionOutcome: string
    }
    expect(activated.credential.startsWith("cmk_")).toBe(true)
    expect(activated.ownerUserId).toBe(owner.id)
    expect(activated.sessionOutcome).toBe("committed")

    const daemonHeaders = { Authorization: `Bearer ${activated.credential}` }
    const identityRes = await worker.fetch(
      new Request("https://alook.ai/api/community/daemon/identity", { headers: daemonHeaders }),
    )
    expect(identityRes.status).toBe(200)
    await expect(identityRes.json()).resolves.toEqual({
      machineId: activated.machineId,
      ownerUserId: owner.id,
    })

    const botsRes = await worker.fetch(
      new Request("https://alook.ai/api/community/daemon/bots", { headers: daemonHeaders }),
    )
    expect(botsRes.status).toBe(200)
    await expect(botsRes.json()).resolves.toEqual({
      bots: [],
      allowedRemoteBotIds: [],
      allowedPeerMachineIds: [],
      hasActiveSchedules: false,
      serverTimeMs: expect.any(Number),
    })

    const createdBot = await queries.communityBot.createBot(primaryDb, {
      ownerId: owner.id,
      name: "RuntimeHelper",
      description: "Runtime test helper",
      machineId: activated.machineId,
      runtime: "claude",
      image: null,
      modelName: null,
      reasoningEffort: null,
    })

    const enrollRes = await worker.fetch(
      new Request("https://alook.ai/api/community/daemon/enroll-agent", {
        method: "POST",
        headers: { ...daemonHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: createdBot.botId }),
      }),
    )
    expect(enrollRes.status).toBe(200)
    const enrolled = (await enrollRes.json()) as { runnerKey: string }
    expect(enrolled.runnerKey.startsWith("crk_")).toBe(true)

    const nowMs = Date.now()
    const createdReport = await queries.communityDiagnosticReport.createOrGetPendingDiagnosticReport(
      primaryDb,
      {
        ownerUserId: owner.id,
        agentId: createdBot.botId,
        clientNonce: `nonce_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
        nowMs,
      },
    )
    expect(createdReport.kind).toBe("created")
    const reportId = createdReport.report.id

    const resyncDiagRes = await worker.fetch(
      new Request("https://alook.ai/api/community/daemon/resync-diagnostics", {
        method: "POST",
        headers: daemonHeaders,
      }),
    )
    expect(resyncDiagRes.status).toBe(200)
    await expect(resyncDiagRes.json()).resolves.toEqual({
      pending: 1,
      attempted: 1,
      ambiguous: 0,
    })

    const bundleBytes = new TextEncoder().encode('{"event":"runtime-ok"}\n')
    const hashBuf = await crypto.subtle.digest("SHA-256", bundleBytes)
    const sha256 = Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, "0")).join(
      "",
    )
    bugReportKeysToClean.push(`bug-reports/${owner.id}/${reportId}.ndjson.gz`)

    const uploadRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/daemon/diagnostics/${reportId}/bundle`, {
        method: "PUT",
        headers: {
          ...daemonHeaders,
          "content-type": "application/x-ndjson",
          "content-encoding": "gzip",
          "content-length": String(bundleBytes.byteLength),
          "x-alook-content-sha256": sha256,
        },
        body: bundleBytes,
      }),
    )
    expect(uploadRes.status).toBe(200)
    await expect(uploadRes.json()).resolves.toEqual({ kind: "terminal", status: "uploaded" })

    await runtimeEnv.DB.prepare("UPDATE community_machine SET status = 'online' WHERE id = ?")
      .bind(activated.machineId)
      .run()
    const refreshRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/machines/${activated.machineId}/refresh`, {
        method: "POST",
        headers: humanHeaders,
      }),
    )
    expect(refreshRes.status).toBe(200)
    await expect(refreshRes.json()).resolves.toEqual({ dispatched: true })

    const createCodeRes = await worker.fetch(
      new Request("https://alook.ai/api/community/automation/access-codes", {
        method: "POST",
        headers: { ...humanHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "RuntimeAuto",
          permissions: [
            { permission: "machine.read", limit: 10, period: "hour" },
            { permission: "server.create", limit: 10, period: "hour" },
            { permission: "server.read", limit: 10, period: "hour" },
          ],
        }),
      }),
    )
    expect(createCodeRes.status).toBe(201)
    const { secret: autoSecret } = (await createCodeRes.json()) as { secret: string }
    const autoHeaders = {
      Authorization: `Bearer ${autoSecret}`,
      "Content-Type": "application/json",
    }

    const autoMachines = await worker.fetch(
      new Request("https://alook.ai/api/community/automation/machines", {
        headers: { Authorization: `Bearer ${autoSecret}` },
      }),
    )
    expect(autoMachines.status).toBe(200)
    const autoMachinesJson = (await autoMachines.json()) as {
      machines: Array<{ id: string }>
    }
    expect(autoMachinesJson.machines.map((m) => m.id)).toContain(activated.machineId)

    const autoServer = await worker.fetch(
      new Request("https://alook.ai/api/community/automation/servers", {
        method: "POST",
        headers: autoHeaders,
        body: JSON.stringify({ name: "runtime-auto" }),
      }),
    )
    expect(autoServer.status).toBe(201)

    const expireRes = await worker.fetch(
      new Request("https://alook.ai/api/community/automation/expire", {
        method: "POST",
        headers: { Authorization: `Bearer ${autoSecret}` },
      }),
    )
    expect(expireRes.status).toBe(200)
    await expect(expireRes.json()).resolves.toEqual({ expired: true })

    const afterExpire = await worker.fetch(
      new Request("https://alook.ai/api/community/automation/machines", {
        headers: { Authorization: `Bearer ${autoSecret}` },
      }),
    )
    expect(afterExpire.status).toBe(401)

    const delBlocked = await worker.fetch(
      new Request(`https://alook.ai/api/community/machines/${activated.machineId}`, {
        method: "DELETE",
        headers: humanHeaders,
      }),
    )
    expect(delBlocked.status).toBe(409)

    const delMachine = await worker.fetch(
      new Request(`https://alook.ai/api/community/machines/${activated.machineId}`, {
        method: "DELETE",
        headers: { ...humanHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ cascade: true }),
      }),
    )
    expect(delMachine.status).toBe(204)
  })

  it("executes channel CRUD, attachment upload+Phase 1 GET, messages, read-state, pins, reactions, marks, presence, and soft-delete R2 cleanup in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const owner = await queries.user.createUser(primaryDb, {
      name: "ChanOwner",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const member = await queries.user.createUser(primaryDb, {
      name: "ChanMember",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const ownerToken = `rt_ch_own_${crypto.randomUUID()}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.session).values({
      id: `rt_sess_${crypto.randomUUID()}`,
      userId: owner.id,
      token: ownerToken,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    const ownerHeaders = {
      Cookie: await signSessionCookie(ownerToken, runtimeEnv.BETTER_AUTH_SECRET),
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }

    const serverRes = await worker.fetch(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: `chan-lab-${crypto.randomUUID().slice(0, 6)}` }),
      }),
    )
    expect(serverRes.status).toBe(201)
    const { server } = (await serverRes.json()) as { server: { id: string } }
    await queries.communityMember.addMember(primaryDb, {
      serverId: server.id,
      userId: member.id,
      role: "member",
    })

    const chanKey = `ch-${crypto.randomUUID()}`
    const createChanBody = JSON.stringify({
      type: "text",
      serverId: server.id,
      name: "general-ops",
    })
    const chanRes = await worker.fetch(
      new Request("https://alook.ai/api/community/channels", {
        method: "POST",
        headers: {
          ...ownerHeaders,
          "Content-Type": "application/json",
          "Idempotency-Key": chanKey,
        },
        body: createChanBody,
      }),
    )
    expect(chanRes.status).toBe(201)
    const { channel } = (await chanRes.json()) as { channel: { id: string; name: string } }

    const chanReplay = await worker.fetch(
      new Request("https://alook.ai/api/community/channels", {
        method: "POST",
        headers: {
          ...ownerHeaders,
          "Content-Type": "application/json",
          "Idempotency-Key": chanKey,
        },
        body: createChanBody,
      }),
    )
    expect(chanReplay.status).toBe(201)
    expect(chanReplay.headers.get("Idempotency-Replayed")).toBe("true")

    const getChanRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}`, {
        headers: ownerHeaders,
      }),
    )
    expect(getChanRes.status).toBe(200)

    const patchChanRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}`, {
        method: "PATCH",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ topic: "Ops channel" }),
      }),
    )
    expect(patchChanRes.status).toBe(200)

    const uploadForm = new FormData()
    uploadForm.append("file", new File(["runtime attachment body"], "spec.txt", { type: "text/plain" }))
    const uploadRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/attachments`, {
        method: "POST",
        headers: ownerHeaders,
        body: uploadForm,
      }),
    )
    expect(uploadRes.status).toBe(200)
    const uploaded = (await uploadRes.json()) as { id: string; filename: string }
    expect(uploaded.filename).toBe("spec.txt")

    const downloadRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/attachments/${uploaded.id}`, {
        headers: { Cookie: ownerHeaders.Cookie },
      }),
    )
    expect(downloadRes.status).toBe(200)
    expect(await downloadRes.text()).toBe("runtime attachment body")

    const nonce = `nonce-${crypto.randomUUID()}`
    const sendRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/messages`, {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "Hello workerd channel",
          attachments: [uploaded.id],
          nonce,
        }),
      }),
    )
    expect(sendRes.status).toBe(201)
    const posted = (await sendRes.json()) as {
      message: { id: string; seq: number; content: string }
    }
    expect(posted.message.seq).toBe(1)

    const replaySend = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/messages`, {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "Hello workerd channel",
          attachments: [uploaded.id],
          nonce,
        }),
      }),
    )
    expect(replaySend.status).toBe(200)
    const replayJson = (await replaySend.json()) as { deduped: boolean; message: { id: string } }
    expect(replayJson.deduped).toBe(true)
    expect(replayJson.message.id).toBe(posted.message.id)

    const listRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/messages`, {
        headers: ownerHeaders,
      }),
    )
    expect(listRes.status).toBe(200)

    const entryRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/messages?entry=1`, {
        headers: ownerHeaders,
      }),
    )
    expect(entryRes.status).toBe(200)

    const seqRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/messages/seq/1`, {
        headers: ownerHeaders,
      }),
    )
    expect(seqRes.status).toBe(200)
    await expect(seqRes.json()).resolves.toEqual({ id: posted.message.id })

    const readRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/read`, {
        method: "PUT",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ lastReadMessageId: posted.message.id }),
      }),
    )
    expect(readRes.status).toBe(200)

    const pinRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/pins`, {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ messageId: posted.message.id }),
      }),
    )
    expect(pinRes.status).toBe(201)

    const pinsListRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/pins`, {
        headers: ownerHeaders,
      }),
    )
    expect(pinsListRes.status).toBe(200)

    const unpinRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/pins/${posted.message.id}`, {
        method: "DELETE",
        headers: ownerHeaders,
      }),
    )
    expect(unpinRes.status).toBe(204)

    const reactPut = await worker.fetch(
      new Request(`https://alook.ai/api/community/messages/${posted.message.id}/reactions/%F0%9F%91%8D`, {
        method: "PUT",
        headers: ownerHeaders,
      }),
    )
    expect(reactPut.status).toBe(200)

    const reactList = await worker.fetch(
      new Request(`https://alook.ai/api/community/messages/${posted.message.id}/reactions`, {
        headers: ownerHeaders,
      }),
    )
    expect(reactList.status).toBe(200)

    const reactDel = await worker.fetch(
      new Request(`https://alook.ai/api/community/messages/${posted.message.id}/reactions/%F0%9F%91%8D`, {
        method: "DELETE",
        headers: ownerHeaders,
      }),
    )
    expect(reactDel.status).toBe(204)

    const markPut = await worker.fetch(
      new Request(`https://alook.ai/api/community/messages/${posted.message.id}/marks`, {
        method: "PUT",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ channelId: channel.id }),
      }),
    )
    expect(markPut.status).toBe(200)

    const markList = await worker.fetch(
      new Request(`https://alook.ai/api/community/messages/${posted.message.id}/marks`, {
        headers: ownerHeaders,
      }),
    )
    expect(markList.status).toBe(200)
    await expect(markList.json()).resolves.toEqual({ marked: true })

    const markDel = await worker.fetch(
      new Request(`https://alook.ai/api/community/messages/${posted.message.id}/marks`, {
        method: "DELETE",
        headers: ownerHeaders,
      }),
    )
    expect(markDel.status).toBe(200)

    const permPut = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/permissions/${member.id}`, {
        method: "PUT",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ permission: "read" }),
      }),
    )
    expect(permPut.status).toBe(200)

    const permList = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/permissions`, {
        headers: ownerHeaders,
      }),
    )
    expect(permList.status).toBe(200)

    const permDel = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/permissions/${member.id}`, {
        method: "DELETE",
        headers: ownerHeaders,
      }),
    )
    expect(permDel.status).toBe(200)

    const serverPresence = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/${server.id}/presence`, {
        headers: ownerHeaders,
      }),
    )
    expect(serverPresence.status).toBe(200)

    const channelPresence = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${channel.id}/presence`, {
        headers: ownerHeaders,
      }),
    )
    expect(channelPresence.status).toBe(200)

    const delMsg = await worker.fetch(
      new Request(`https://alook.ai/api/community/messages/${posted.message.id}`, {
        method: "DELETE",
        headers: ownerHeaders,
      }),
    )
    expect(delMsg.status).toBe(204)
  })

  it("executes forum post, threads listing, tags, batch reads, forward, and forum post hard-delete in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const owner = await queries.user.createUser(primaryDb, {
      name: "ForumOwner",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const ownerToken = `rt_fm_${crypto.randomUUID()}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.session).values({
      id: `rt_sess_${crypto.randomUUID()}`,
      userId: owner.id,
      token: ownerToken,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    const headers = {
      Cookie: await signSessionCookie(ownerToken, runtimeEnv.BETTER_AUTH_SECRET),
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }

    const srvRes = await worker.fetch(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: `forum-srv-${crypto.randomUUID().slice(0, 6)}` }),
      }),
    )
    expect(srvRes.status).toBe(201)
    const { server: srv } = (await srvRes.json()) as { server: { id: string } }

    const forumRes = await worker.fetch(
      new Request("https://alook.ai/api/community/channels", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ type: "forum", serverId: srv.id, name: "discussions" }),
      }),
    )
    expect(forumRes.status).toBe(201)
    const { channel: forum } = (await forumRes.json()) as { channel: { id: string } }

    const targetRes = await worker.fetch(
      new Request("https://alook.ai/api/community/channels", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ type: "text", serverId: srv.id, name: "digest" }),
      }),
    )
    expect(targetRes.status).toBe(201)
    const { channel: targetChan } = (await targetRes.json()) as { channel: { id: string } }

    const postRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${forum.id}/messages`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Forum opener title" }),
      }),
    )
    expect(postRes.status).toBe(201)
    const postJson = (await postRes.json()) as { message: { id: string }; threadId: string }
    expect(postJson.threadId).toBeTruthy()

    const threadsRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${forum.id}/threads?order=createdAt`, {
        headers,
      }),
    )
    expect(threadsRes.status).toBe(200)

    const tagsPut = await worker.fetch(
      new Request(`https://alook.ai/api/community/messages/${postJson.message.id}/tags`, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ tags: ["release", "backend"] }),
      }),
    )
    expect(tagsPut.status).toBe(200)

    const forumTagsRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${forum.id}/messages/tags`, { headers }),
    )
    expect(forumTagsRes.status).toBe(200)
    await expect(forumTagsRes.json()).resolves.toEqual({ tags: ["backend", "release"] })

    const partBatch = await worker.fetch(
      new Request("https://alook.ai/api/community/channels/participants/batch", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ parentChannelId: forum.id, channelIds: [postJson.threadId] }),
      }),
    )
    expect(partBatch.status).toBe(200)

    const msgBatch = await worker.fetch(
      new Request("https://alook.ai/api/community/messages/batch", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          channelId: forum.id,
          ids: [postJson.message.id],
          firstInChannelIds: [postJson.threadId],
        }),
      }),
    )
    expect(msgBatch.status).toBe(200)

    const tagBatch = await worker.fetch(
      new Request("https://alook.ai/api/community/messages/tags/batch", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ channelId: forum.id, messageIds: [postJson.message.id] }),
      }),
    )
    expect(tagBatch.status).toBe(200)
    await expect(tagBatch.json()).resolves.toEqual({
      tags: [
        { messageId: postJson.message.id, tag: "backend" },
        { messageId: postJson.message.id, tag: "release" },
      ],
    })

    const fwdRes = await worker.fetch(
      new Request("https://alook.ai/api/community/messages/forward", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceChannelId: forum.id,
          targetChannelId: targetChan.id,
          messageIds: [postJson.message.id],
          comment: "Sharing this post",
        }),
      }),
    )
    expect(fwdRes.status).toBe(201)

    const delForumPost = await worker.fetch(
      new Request(`https://alook.ai/api/community/messages/${postJson.message.id}`, {
        method: "DELETE",
        headers,
      }),
    )
    expect(delForumPost.status).toBe(204)
  })

  it("executes bot crk_ token send, history read, properties mutation, and following-bots in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const owner = await queries.user.createUser(primaryDb, {
      name: "BotLabOwner",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const ownerToken = `rt_bot_own_${crypto.randomUUID()}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.session).values({
      id: `rt_sess_${crypto.randomUUID()}`,
      userId: owner.id,
      token: ownerToken,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    const ownerHeaders = {
      Cookie: await signSessionCookie(ownerToken, runtimeEnv.BETTER_AUTH_SECRET),
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }

    const machineId = `cm_${crypto.randomUUID().slice(0, 12)}`
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_machine (id, user_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(machineId, owner.id, "rt-mac", nowIso, nowIso)
      .run()
    const bot = await queries.communityBot.createBot(primaryDb, {
      ownerId: owner.id,
      machineId,
      name: "WorkerBot",
      runtime: "claude-code",
    })
    const { runnerKey: rawRunnerKey } = await queries.communityMachine.mintAgentRunnerKey(
      primaryDb,
      {
        userId: owner.id,
        machineId,
        agentId: bot.botId,
      },
    )
    const botHeaders = { Authorization: `Bearer ${rawRunnerKey}` }

    const srvRes = await worker.fetch(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "botops" }),
      }),
    )
    expect(srvRes.status).toBe(201)
    const { server: srv } = (await srvRes.json()) as {
      server: { id: string; name: string; discriminator: string }
    }
    await queries.communityMember.addMember(primaryDb, {
      serverId: srv.id,
      userId: bot.botId,
      role: "member",
    })

    const chanRes = await worker.fetch(
      new Request("https://alook.ai/api/community/channels", {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ type: "text", serverId: srv.id, name: "alerts" }),
      }),
    )
    expect(chanRes.status).toBe(201)
    const { channel } = (await chanRes.json()) as { channel: { id: string; name: string } }
    const channelRef = `/${srv.name}#${srv.discriminator}/${channel.name}`

    const botSendRes = await worker.fetch(
      new Request("https://alook.ai/api/community/channels/resolve/messages", {
        method: "POST",
        headers: { ...botHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          channel: channelRef,
          content: { text: "Bot online" },
        }),
      }),
    )
    expect(botSendRes.status).toBe(200)
    const sent = (await botSendRes.json()) as {
      state: string
      message: { msg_ref: string; seq: string }
    }
    expect(sent.state).toBe("sent")
    expect(sent.message.seq).toBe("#1")

    const botReadRes = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/channels/resolve/messages?ref=${encodeURIComponent(channelRef)}`,
        { headers: botHeaders },
      ),
    )
    expect(botReadRes.status).toBe(200)

    const propPut = await worker.fetch(
      new Request("https://alook.ai/api/community/messages/resolve/properties", {
        method: "PUT",
        headers: { ...botHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          channel: channelRef,
          seq: 1,
          property: { type: "emoji", value: "👍" },
        }),
      }),
    )
    expect(propPut.status).toBe(200)

    const propGet = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/messages/resolve/properties?ref=${encodeURIComponent(channelRef)}&seq=1`,
        { headers: botHeaders },
      ),
    )
    expect(propGet.status).toBe(200)

    const propDel = await worker.fetch(
      new Request("https://alook.ai/api/community/messages/resolve/properties", {
        method: "DELETE",
        headers: { ...botHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          channel: channelRef,
          seq: 1,
          property: { type: "emoji", value: "👍" },
        }),
      }),
    )
    expect(propDel.status).toBe(200)

    const followingRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/servers/${srv.id}/following-bots`, {
        headers: ownerHeaders,
      }),
    )
    expect(followingRes.status).toBe(200)
  })

  it("executes scheduled() in real workerd to run account maintenance and prune expired reliability keys", async () => {
    const expiredScopeKey = `rt_sched_idem_${crypto.randomUUID()}`
    const expiredAt = new Date(Date.now() - 60_000).toISOString()
    await runtimeEnv.DB.prepare(
      "INSERT INTO api_idempotency_key (scope_key, request_hash, status_code, response_json, expires_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(expiredScopeKey, "hash-sched", 200, "{}", expiredAt)
      .run()

    const before = await runtimeEnv.DB.prepare(
      "SELECT scope_key FROM api_idempotency_key WHERE scope_key = ?",
    )
      .bind(expiredScopeKey)
      .first<{ scope_key: string }>()
    expect(before?.scope_key).toBe(expiredScopeKey)

    await worker.scheduled({ cron: "17 * * * *", scheduledTime: Date.now() })

    const after = await runtimeEnv.DB.prepare(
      "SELECT scope_key FROM api_idempotency_key WHERE scope_key = ?",
    )
      .bind(expiredScopeKey)
      .first<{ scope_key: string }>()
    expect(after).toBeNull()
  })

  it("forwards attachments and Alook Pages across users and channels with viewer-token, doc, cover, re-forward, and deleted-page resilience in workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const nowIso = new Date().toISOString()
    const mkUser = async (name: string) => {
      const u = await queries.user.createUser(primaryDb, {
        name,
        email: `${crypto.randomUUID()}@runtime.test`,
      })
      const token = `rt_fwd_${crypto.randomUUID()}`
      await primaryDb.insert(schema.session).values({
        id: `rt_sess_${crypto.randomUUID()}`,
        userId: u.id,
        token,
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      return {
        user: u,
        headers: {
          Cookie: await signSessionCookie(token, runtimeEnv.BETTER_AUTH_SECRET),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }
    }

    const owner = await mkUser("PageOwner")
    const forwarder = await mkUser("Forwarder")
    const recipient = await mkUser("Recipient")

    const srvRes = await worker.fetch(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { ...owner.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: `fwd-srv-${crypto.randomUUID().slice(0, 6)}` }),
      }),
    )
    expect(srvRes.status).toBe(201)
    const { server: srv } = (await srvRes.json()) as { server: { id: string } }

    for (const member of [forwarder.user, recipient.user]) {
      await runtimeEnv.DB.prepare(
        "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, 'member', ?)",
      ).bind(`mem_${crypto.randomUUID()}`, srv.id, member.id, nowIso).run()
    }

    const privCatId = `cat_${crypto.randomUUID()}`
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_category (id, server_id, name, private, creator_id) VALUES (?, ?, 'secret-src', 1, ?)",
    ).bind(privCatId, srv.id, owner.user.id).run()
    const srcChanId = `ch_src_${crypto.randomUUID()}`
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, category_id, creator_id, created_at) VALUES (?, ?, 'source-priv', 'text', ?, ?, ?)",
    ).bind(srcChanId, srv.id, privCatId, owner.user.id, nowIso).run()
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES (?, ?, ?, 'access', ?)",
    ).bind(`cm_${crypto.randomUUID()}`, srcChanId, forwarder.user.id, nowIso).run()

    const mkChan = async (name: string) => {
      const res = await worker.fetch(
        new Request("https://alook.ai/api/community/channels", {
          method: "POST",
          headers: { ...owner.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ type: "text", serverId: srv.id, name }),
        }),
      )
      expect(res.status).toBe(201)
      return ((await res.json()) as { channel: { id: string } }).channel
    }
    const targetB = await mkChan("target-b")
    const targetC = await mkChan("target-c")

    const fileAtt = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: owner.user.id,
      r2Key: `attachments/rt-fwd-${crypto.randomUUID()}.txt`,
      filename: "notes.txt",
      contentType: "text/plain",
      size: 42,
    })
    const docArchive = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: owner.user.id,
      r2Key: `attachments/rt-doc-${crypto.randomUUID()}.md`,
      filename: "spec.md",
      contentType: "text/markdown",
      size: 64,
    })
    const htmlArchive = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: owner.user.id,
      r2Key: `attachments/rt-html-${crypto.randomUUID()}.zip`,
      filename: "page.zip",
      contentType: "application/zip",
      size: 128,
    })

    const docPageId = `page_doc_${crypto.randomUUID().slice(0, 8)}`
    const htmlPageId = `page_html_${crypto.randomUUID().slice(0, 8)}`
    await queries.communityPage.createPage(primaryDb, {
      id: docPageId,
      artifactId: `art_${docPageId}`,
      archiveAttachmentId: docArchive.id,
      ownerUserId: owner.user.id,
      botId: owner.user.id,
      type: "docs",
      title: "Launch Spec",
      createdAt: nowIso,
    })
    await queries.communityPage.createPage(primaryDb, {
      id: htmlPageId,
      artifactId: `art_${htmlPageId}`,
      archiveAttachmentId: htmlArchive.id,
      ownerUserId: owner.user.id,
      botId: owner.user.id,
      type: "page",
      title: "Status Dashboard",
      createdAt: nowIso,
    })

    const docKey = `docs/${docPageId}/content.md`
    const coverKey = `page-covers/${htmlPageId}`
    r2KeysToClean.push(docKey, coverKey)
    await runtimeEnv.COMMUNITY_MEDIA.put(docKey, "# Launch Spec\n\nAll systems go.", {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      customMetadata: { title: "Launch Spec", excerpt: "All systems go." },
    })
    await runtimeEnv.COMMUNITY_MEDIA.put(coverKey, new Uint8Array([137, 80, 78, 71]), {
      httpMetadata: { contentType: "image/png" },
    })

    const msgFileOnlyId = `m_file_${crypto.randomUUID().slice(0, 8)}`
    const msgPageId = `m_page_${crypto.randomUUID().slice(0, 8)}`
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES (?, ?, ?, '', 'default', 1, ?)",
    ).bind(msgFileOnlyId, srcChanId, owner.user.id, nowIso).run()
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES (?, ?, 0)",
    ).bind(msgFileOnlyId, fileAtt.id).run()

    const pageEmbedsJson = JSON.stringify([
      { kind: "alook_page", id: docPageId, type: "docs", title: "Launch Spec", excerpt: "All systems go." },
      { kind: "alook_page", id: htmlPageId, type: "page", title: "Status Dashboard" },
    ])
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_message (id, channel_id, author_id, content, type, seq, embeds, created_at) VALUES (?, ?, ?, 'Review these pages', 'default', 2, ?, ?)",
    ).bind(msgPageId, srcChanId, owner.user.id, pageEmbedsJson, nowIso).run()
    await queries.communityPage.pageBindingStatement(primaryDb, {
      id: docPageId,
      messageId: msgPageId,
      authorId: owner.user.id,
    }).run()
    await queries.communityPage.pageBindingStatement(primaryDb, {
      id: htmlPageId,
      messageId: msgPageId,
      authorId: owner.user.id,
    }).run()

    const fwdRes = await worker.fetch(
      new Request("https://alook.ai/api/community/messages/forward", {
        method: "POST",
        headers: { ...forwarder.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceChannelId: srcChanId,
          targetChannelId: targetB.id,
          messageIds: [msgFileOnlyId, msgPageId],
        }),
      }),
    )
    expect(fwdRes.status).toBe(201)
    const fwdJson = (await fwdRes.json()) as {
      message: {
        id: string
        attachments?: Array<{ id: string }>
        embeds?: Array<{
          items?: Array<{
            attachments?: Array<{ id: string }>
            pages?: Array<{ id: string; excerpt?: string }>
          }>
        }>
      }
    }
    const fwdMsgId = fwdJson.message.id
    expect(fwdJson.message.attachments?.map((a) => a.id)).toEqual([fileAtt.id])
    expect(fwdJson.message.embeds?.[0]?.items?.[0]?.attachments?.map((a) => a.id)).toEqual([fileAtt.id])
    expect(fwdJson.message.embeds?.[0]?.items?.[1]?.pages).toEqual([
      { kind: "alook_page", id: docPageId, type: "docs", title: "Launch Spec", excerpt: "All systems go." },
      { kind: "alook_page", id: htmlPageId, type: "page", title: "Status Dashboard" },
    ])

    const deniedDirect = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${htmlPageId}/viewer-token`, {
        method: "POST",
        headers: { ...recipient.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ sourceMessageId: msgPageId }),
      }),
    )
    expect(deniedDirect.status).toBe(404)

    const viewerTokenRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${htmlPageId}/viewer-token`, {
        method: "POST",
        headers: { ...recipient.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ sourceMessageId: fwdMsgId }),
      }),
    )
    expect(viewerTokenRes.status).toBe(200)
    await expect(viewerTokenRes.json()).resolves.toMatchObject({
      canManageShare: false,
      directUrl: "https://alook.page/direct/runtime-open",
    })

    const docRes = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/pages/${docPageId}/doc?sourceMessageId=${encodeURIComponent(fwdMsgId)}`,
        { headers: recipient.headers },
      ),
    )
    expect(docRes.status).toBe(200)
    await expect(docRes.json()).resolves.toMatchObject({
      title: "Launch Spec",
      markdown: "# Launch Spec\n\nAll systems go.",
      canEdit: false,
      canManageShare: false,
    })

    const recipientPutScoped = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/pages/${docPageId}/doc?sourceMessageId=${encodeURIComponent(fwdMsgId)}`,
        {
          method: "PUT",
          headers: { ...recipient.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ markdown: "# Hijacked", ifMatch: "any-etag" }),
        },
      ),
    )
    expect(recipientPutScoped.status).toBe(403)

    const recipientPutUnscoped = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${docPageId}/doc`, {
        method: "PUT",
        headers: { ...recipient.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: "# Hijacked unscoped", ifMatch: "any-etag" }),
      }),
    )
    expect(recipientPutUnscoped.status).toBe(403)

    const directMemberDocRes = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/pages/${docPageId}/doc?sourceMessageId=${encodeURIComponent(msgPageId)}`,
        { headers: forwarder.headers },
      ),
    )
    expect(directMemberDocRes.status).toBe(200)
    await expect(directMemberDocRes.json()).resolves.toMatchObject({ canEdit: true, canManageShare: false })

    const extMachineId = `cm_ext_${crypto.randomUUID().slice(0, 10)}`
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_machine (id, user_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(extMachineId, recipient.user.id, "ext-mac", nowIso, nowIso).run()
    const extBot = await queries.communityBot.createBot(primaryDb, {
      ownerId: recipient.user.id,
      machineId: extMachineId,
      name: "ExtLaunderBot",
      runtime: "claude-code",
    })
    const { runnerKey: extBotKey } = await queries.communityMachine.mintAgentRunnerKey(primaryDb, {
      userId: recipient.user.id,
      machineId: extMachineId,
      agentId: extBot.botId,
    })
    const extBotHeaders = { Authorization: `Bearer ${extBotKey}` }
    await queries.communityMember.addMember(primaryDb, {
      serverId: srv.id,
      userId: extBot.botId,
      role: "member",
    })
    const srvRow = await queries.communityServer.getServer(primaryDb, srv.id)
    const targetBRef = `/${srvRow!.name}#${srvRow!.discriminator}/target-b`
    const extBotInbox = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/resolve/messages?ref=${encodeURIComponent(targetBRef)}`, {
        headers: extBotHeaders,
      }),
    )
    expect(extBotInbox.status).toBe(200)
    const extBotRepubRes = await worker.fetch(
      new Request("https://alook.ai/api/community/channels/resolve/messages", {
        method: "POST",
        headers: { ...extBotHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          channel: targetBRef,
          content: { text: "Republished as non-forwarded" },
          page: { id: docPageId },
          nonce: `repub-${crypto.randomUUID().slice(0, 8)}`,
          seenUpToSeq: 1,
        }),
      }),
    )
    expect(extBotRepubRes.status).toBe(404)
    const extRepubRow = await runtimeEnv.DB.prepare(
      "SELECT id FROM community_message WHERE channel_id = ? AND author_id = ? AND deleted_at IS NULL ORDER BY seq DESC LIMIT 1",
    ).bind(targetB.id, extBot.botId).first<{ id: string }>()
    expect(extRepubRow).toBeNull()

    for (const actorHeaders of [recipient.headers, extBotHeaders]) {
      const repubPutUnscoped = await worker.fetch(
        new Request(`https://alook.ai/api/community/pages/${docPageId}/doc`, {
          method: "PUT",
          headers: { ...actorHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ markdown: "# Laundered unscoped", ifMatch: "any-etag" }),
        }),
      )
      expect(repubPutUnscoped.status).toBe(403)
    }

    const coverRes = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/pages/${htmlPageId}/cover?sourceMessageId=${encodeURIComponent(fwdMsgId)}`,
        { headers: recipient.headers },
      ),
    )
    expect(coverRes.status).toBe(200)
    expect(coverRes.headers.get("Content-Type")).toBe("image/png")

    const refwdRes = await worker.fetch(
      new Request("https://alook.ai/api/community/messages/forward", {
        method: "POST",
        headers: { ...forwarder.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceChannelId: targetB.id,
          targetChannelId: targetC.id,
          messageIds: [fwdMsgId],
        }),
      }),
    )
    expect(refwdRes.status).toBe(201)
    const refwdJson = (await refwdRes.json()) as {
      message: {
        id: string
        attachments?: Array<{ id: string }>
        embeds?: Array<{
          items?: Array<{ pages?: Array<{ id: string; excerpt?: string }> }>
        }>
      }
    }
    expect(refwdJson.message.attachments?.map((a) => a.id)).toEqual([fileAtt.id])
    expect(refwdJson.message.embeds?.[0]?.items?.[0]?.pages).toEqual([
      { kind: "alook_page", id: docPageId, type: "docs", title: "Launch Spec", excerpt: "All systems go." },
      { kind: "alook_page", id: htmlPageId, type: "page", title: "Status Dashboard" },
    ])
    const refwdDocRes = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/pages/${docPageId}/doc?sourceMessageId=${encodeURIComponent(refwdJson.message.id)}`,
        { headers: recipient.headers },
      ),
    )
    expect(refwdDocRes.status).toBe(200)
    await expect(refwdDocRes.json()).resolves.toMatchObject({ canEdit: false, canManageShare: false })

    for (const delId of [fwdMsgId, refwdJson.message.id]) {
      const delRes = await worker.fetch(
        new Request(`https://alook.ai/api/community/messages/${delId}`, {
          method: "DELETE",
          headers: forwarder.headers,
        }),
      )
      expect(delRes.status).toBe(204)
    }

    const revokedViewer = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${htmlPageId}/viewer-token`, {
        method: "POST",
        headers: { ...recipient.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ sourceMessageId: fwdMsgId }),
      }),
    )
    expect(revokedViewer.status).toBe(404)

    const revokedDocScoped = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/pages/${docPageId}/doc?sourceMessageId=${encodeURIComponent(fwdMsgId)}`,
        { headers: recipient.headers },
      ),
    )
    expect(revokedDocScoped.status).toBe(404)

    const revokedDocUnscoped = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${docPageId}/doc`, {
        headers: recipient.headers,
      }),
    )
    expect(revokedDocUnscoped.status).toBe(404)

    const revokedCover = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/pages/${htmlPageId}/cover?sourceMessageId=${encodeURIComponent(fwdMsgId)}`,
        { headers: recipient.headers },
      ),
    )
    expect(revokedCover.status).toBe(404)

    const revokedAtt = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${targetB.id}/attachments/${fileAtt.id}`, {
        headers: recipient.headers,
      }),
    )
    expect(revokedAtt.status).toBe(404)

    const origStillReadable = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/pages/${docPageId}/doc?sourceMessageId=${encodeURIComponent(msgPageId)}`,
        { headers: forwarder.headers },
      ),
    )
    expect(origStillReadable.status).toBe(200)

    await queries.communityPage.deleteOwnedPage(primaryDb, htmlPageId, owner.user.id)
    const afterDeleteRes = await worker.fetch(
      new Request("https://alook.ai/api/community/messages/forward", {
        method: "POST",
        headers: { ...forwarder.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceChannelId: srcChanId,
          targetChannelId: targetC.id,
          messageIds: [msgPageId],
        }),
      }),
    )
    expect(afterDeleteRes.status).toBe(201)
    const afterDeleteJson = (await afterDeleteRes.json()) as {
      message: { embeds?: Array<{ items?: Array<{ pages?: Array<{ id: string }> }> }> }
    }
    expect(afterDeleteJson.message.embeds?.[0]?.items?.[0]?.pages?.map((p) => p.id)).toEqual([docPageId])
  })
})
