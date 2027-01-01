/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { queries, schema } from "@alook/shared/db"
import { getDb, getPrimaryDb } from "../src/services/db"
import { clearLocalSecretStore, seedLocalSecretStore } from "./setup-secrets"

type LocalSecretsStoreBinding = SecretsStoreSecret & {
  "SecretsStoreSecret::admin_api"?: () => Promise<{
    create(value: string): Promise<string>
    list(): Promise<Array<{ name: string; metadata?: { uuid?: string } }>>
    delete(id: string): Promise<void>
  }>
}

const runtimeEnv = env as unknown as {
  DB: D1Database
  COMMUNITY_MEDIA: R2Bucket
  BUG_REPORTS: R2Bucket
  BETTER_AUTH_SECRET: string
  ENCRYPTION_KEY: string
  MEDIA_SIGNING_SECRET: string
  BETTER_AUTH_SECRET_STORE?: LocalSecretsStoreBinding
  ENCRYPTION_KEY_STORE?: LocalSecretsStoreBinding
  MEDIA_SIGNING_SECRET_STORE?: LocalSecretsStoreBinding
}
const worker = (exports as unknown as {
  default: {
    fetch(request: Request): Promise<Response>
    scheduled(controller?: { cron?: string; scheduledTime?: number }): Promise<unknown>
  }
}).default

const API_ORIGIN = "https://alook.ai"
const CONTRACT_HEADER = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } as const
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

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

function apiFetch(pathOrUrl: string, init?: RequestInit): Promise<Response> {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${API_ORIGIN}${pathOrUrl}`
  return worker.fetch(new Request(url, init))
}

function apiGet(pathOrUrl: string, headers?: Record<string, string>): Promise<Response> {
  return apiFetch(pathOrUrl, headers ? { headers } : undefined)
}

function apiJson(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  return apiFetch(path, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  })
}

async function createAuthUser(name: string, tokenPrefix = "rt_tok") {
  const primaryDb = getPrimaryDb(runtimeEnv.DB)
  const user = await queries.user.createUser(primaryDb, {
    name,
    email: `${crypto.randomUUID()}@runtime.test`,
  })
  const token = `${tokenPrefix}_${crypto.randomUUID()}`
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
  const headers = { Cookie: cookie, ...CONTRACT_HEADER }
  return { primaryDb, user, cookie, headers, nowIso }
}

async function createRuntimeServer(
  headers: Record<string, string>,
  name: string,
  extra?: { description?: string; idempotencyKey?: string },
) {
  const body = { name, ...(extra?.description ? { description: extra.description } : {}) }
  const res = await apiJson(
    "POST",
    "/api/community/servers",
    headers,
    body,
    extra?.idempotencyKey ? { "Idempotency-Key": extra.idempotencyKey } : undefined,
  )
  expect(res.status).toBe(201)
  return (await res.json()) as { server: { id: string; name: string; discriminator: string } }
}

async function createRuntimeChannel(
  headers: Record<string, string>,
  serverId: string,
  name: string,
  type: "text" | "forum" = "text",
) {
  const res = await apiJson("POST", "/api/community/channels", headers, { type, serverId, name })
  expect(res.status).toBe(201)
  return ((await res.json()) as { channel: { id: string; name: string } }).channel
}

async function createRuntimeBot(ownerId: string, displayName: string, botName: string) {
  const primaryDb = getPrimaryDb(runtimeEnv.DB)
  const nowIso = new Date().toISOString()
  const machineId = `cm_${crypto.randomUUID().slice(0, 12)}`
  await runtimeEnv.DB.prepare(
    "INSERT INTO community_machine (id, user_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(machineId, ownerId, displayName, nowIso, nowIso)
    .run()
  const bot = await queries.communityBot.createBot(primaryDb, {
    ownerId,
    machineId,
    name: botName,
    runtime: "claude-code",
  })
  const { runnerKey } = await queries.communityMachine.mintAgentRunnerKey(primaryDb, {
    userId: ownerId,
    machineId,
    agentId: bot.botId,
  })
  return { machineId, bot, botHeaders: { Authorization: `Bearer ${runnerKey}` } }
}

function makeFileForm(content: string | Uint8Array, filename: string, type: string): FormData {
  const form = new FormData()
  form.append("file", new File([content], filename, { type }))
  return form
}

describe("alook-api workerd runtime", () => {
  it("loads production D1 migrations and serves GET /api/health", async () => {
    const table = await runtimeEnv.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
      .bind("community_message")
      .first<{ name: string }>()
    expect(table?.name).toBe("community_message")

    const response = await apiGet("/api/health")
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    await expect(response.json()).resolves.toEqual({ status: "ok" })
    expect(response.headers.get("X-Request-ID")).toBeTruthy()

    for (const probe of ["core", "realtime", "auth", "messaging"] as const) {
      const subRes = await apiGet(`/api/health/${probe}`)
      expect(subRes.status).toBe(200)
      expect(subRes.headers.get("Cache-Control")).toBe("no-store")
      const subBody = (await subRes.json()) as Record<string, unknown>
      expect(subBody).toEqual({ ok: true })
      expect(Object.keys(subBody)).toEqual(["ok"])

      const subHead = await apiFetch(`/api/health/${probe}`, { method: "HEAD" })
      expect(subHead.status).toBe(200)
      expect(subHead.headers.get("Cache-Control")).toBe("no-store")
      expect(await subHead.text()).toBe("")
    }

    const blockedCore = await apiGet("https://alook.page/api/health/core")
    expect(blockedCore.status).toBe(404)
    expect(blockedCore.headers.get("Cache-Control")).toBe("no-store")

    const ready = await apiGet("/api/health/ready")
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

    const readyHead = await apiFetch("/api/health/ready", { method: "HEAD" })
    expect(readyHead.status).toBe(200)
    expect(readyHead.headers.get("Cache-Control")).toBe("no-store")
    expect(await readyHead.text()).toBe("")

    const blockedReady = await apiGet("https://alook.page/api/health/ready")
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
    const blocked = await apiGet("https://alook.page/api/health")
    expect(blocked.status).toBe(404)
    expect(blocked.headers.get("Cache-Control")).toBe("no-store")

    const wsUpgrade = await apiFetch("/api/ws/user?userId=u-runtime", {
      headers: { Upgrade: "websocket", "X-Alook-Internal": "forged" },
    })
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

    const legacyDaemon = await apiFetch("/api/daemon/heartbeat", { method: "POST" })
    expect(legacyDaemon.status).toBe(404)
    expect(legacyDaemon.headers.get("Cache-Control")).toBe("no-store")
    await expect(legacyDaemon.json()).resolves.toEqual({ error: "not found" })
  })

  it("authenticates Better Auth cookies against migrated D1 and serves read-state, attachment download, Range, HTML preview, and real workerd R2 conditional 304", async () => {
    const { primaryDb, user, cookie, headers } = await createAuthUser("RuntimeHuman")

    const readStateRes = await apiGet("/api/community/users/me/read-state", headers)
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
    const attPath = `/api/community/channels/ch-any/attachments/${attachment.id}`

    const freshImg = await apiGet(attPath, { Cookie: cookie })
    expect(freshImg.status).toBe(200)
    expect(freshImg.headers.get("ETag")).toBe(storedImg!.httpEtag)
    expect(freshImg.headers.get("Content-Type")).toBe("image/png")
    expect(new Uint8Array(await freshImg.arrayBuffer())).toEqual(imgBytes)

    const quoted304 = await apiGet(attPath, { Cookie: cookie, "If-None-Match": storedImg!.httpEtag })
    expect(quoted304.status).toBe(304)
    expect(quoted304.headers.get("ETag")).toBe(storedImg!.httpEtag)
    expect(quoted304.body).toBeNull()

    const weak304 = await apiGet(`${attPath}/thumbnail`, {
      Cookie: cookie,
      "If-None-Match": `W/${storedThumb!.httpEtag}`,
    })
    expect(weak304.status).toBe(304)
    expect(weak304.headers.get("ETag")).toBe(storedThumb!.httpEtag)
    expect(weak304.body).toBeNull()

    for (const malformed of ["unquoted-etag", '"unclosed-etag', "W/unquoted"]) {
      const fallback = await apiGet(`${attPath}/thumbnail`, {
        Cookie: cookie,
        "If-None-Match": malformed,
      })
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
    const htmlAttPath = `/api/community/channels/ch-any/attachments/${htmlAttachment.id}`
    const legacyPreviewRemoved = await apiGet(`${htmlAttPath}?preview=html`, {
      Cookie: cookie,
      "Sec-Fetch-Dest": "iframe",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "same-origin",
    })
    expect(legacyPreviewRemoved.status).toBe(404)
    expect(legacyPreviewRemoved.headers.get("Cache-Control")).toBe("private, no-store")

    const tokenRes = await apiJson("POST", `${htmlAttPath}/preview-token`, headers)
    expect(tokenRes.status).toBe(200)
    const { previewUrl } = (await tokenRes.json()) as { previewUrl: string }
    const previewRes = await apiGet(previewUrl, {
      "Sec-Fetch-Dest": "iframe",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "cross-site",
    })
    expect(previewRes.status).toBe(200)
    expect(previewRes.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    expect(previewRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors https://alook.ai")
    expect(previewRes.headers.get("Vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")
    expect(await previewRes.text()).toContain("alook-html-ready")

    const humanChannels = await apiGet("/api/community/servers/channels", headers)
    expect(humanChannels.status).toBe(404)
  })

  it("executes server CRUD, idempotency replay, category reorder, R2 icon 307/200/304/HEAD, and server delete cleanup in workerd", async () => {
    const { cookie, headers: contractHeaders } = await createAuthUser("RuntimeOwner", "rt_srv")

    const idempotencyKey = `srv-${crypto.randomUUID()}`
    const createBody = JSON.stringify({ name: "runtime-lab", description: "Workerd test" })
    const createdJson = await createRuntimeServer(contractHeaders, "runtime-lab", {
      description: "Workerd test",
      idempotencyKey,
    })
    const serverId = createdJson.server.id

    const replayRes = await apiJson(
      "POST",
      "/api/community/servers",
      contractHeaders,
      createBody,
      { "Idempotency-Key": idempotencyKey },
    )
    expect(replayRes.status).toBe(201)
    expect(replayRes.headers.get("Idempotency-Replayed")).toBe("true")
    await expect(replayRes.json()).resolves.toEqual(createdJson)

    const cat1Res = await apiJson(
      "POST",
      `/api/community/servers/${serverId}/categories`,
      contractHeaders,
      { name: "Alpha" },
    )
    expect(cat1Res.status).toBe(201)
    const cat1 = ((await cat1Res.json()) as { category: { id: string } }).category

    const cat2Res = await apiJson(
      "POST",
      `/api/community/servers/${serverId}/categories`,
      contractHeaders,
      { name: "Beta" },
    )
    expect(cat2Res.status).toBe(201)
    const cat2 = ((await cat2Res.json()) as { category: { id: string } }).category

    const reorderRes = await apiJson(
      "PATCH",
      `/api/community/servers/${serverId}/categories/reorder`,
      contractHeaders,
      { categoryIds: [cat2.id, cat1.id] },
    )
    expect(reorderRes.status).toBe(200)

    const listCatRes = await apiGet(
      `/api/community/servers/${serverId}/categories`,
      contractHeaders,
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

    const iconUpload = await apiFetch(`/api/community/servers/${serverId}/icon`, {
      method: "POST",
      headers: contractHeaders,
      body: makeFileForm(PNG_MAGIC, "server.png", "image/png"),
    })
    expect(iconUpload.status).toBe(200)
    const { url: iconUrl } = (await iconUpload.json()) as { url: string }
    const iconKey = new URL(`${API_ORIGIN}${iconUrl}`).searchParams.get("v")!
    r2KeysToClean.push(iconKey)

    const staleRedirect = await apiFetch(`/api/community/servers/${serverId}/icon?v=wrong`, {
      headers: { Cookie: cookie },
      redirect: "manual",
    })
    expect(staleRedirect.status).toBe(307)
    expect(staleRedirect.headers.get("Location")).toBe(iconUrl)

    const freshIcon = await apiGet(iconUrl, { Cookie: cookie })
    expect(freshIcon.status).toBe(200)
    const etag = freshIcon.headers.get("ETag")!
    expect(etag.startsWith('"')).toBe(true)
    expect(freshIcon.headers.get("Vary")).toBe("Authorization, X-Alook-Bot-Id")
    expect(new Uint8Array(await freshIcon.arrayBuffer())).toEqual(PNG_MAGIC)

    const notModifiedIcon = await apiGet(iconUrl, {
      Cookie: cookie,
      "If-None-Match": `W/${etag}`,
    })
    expect(notModifiedIcon.status).toBe(304)
    expect(notModifiedIcon.body).toBeNull()

    const headIcon = await apiFetch(iconUrl, { method: "HEAD", headers: { Cookie: cookie } })
    expect(headIcon.status).toBe(200)
    expect(headIcon.body).toBeNull()

    const deleteRes = await apiJson("DELETE", `/api/community/servers/${serverId}`, contractHeaders)
    expect(deleteRes.status).toBe(204)
  })

  it("executes friend request, idempotency replay, accept, accepted list, presence, and remove in workerd", async () => {
    const { user: alice, headers: aliceHeaders } = await createAuthUser("RuntimeAlice", "rt_alice")
    const { user: bob, headers: bobHeaders } = await createAuthUser("RuntimeBob", "rt_bob")

    const reqKey = `fr-${crypto.randomUUID()}`
    const reqRes = await apiJson(
      "POST",
      "/api/community/friends/request",
      aliceHeaders,
      { userId: bob.id },
      { "Idempotency-Key": reqKey },
    )
    expect(reqRes.status).toBe(201)
    const friendship = (await reqRes.json()) as { id: string; status: string }
    expect(friendship.status).toBe("pending")

    const reqReplay = await apiJson(
      "POST",
      "/api/community/friends/request",
      aliceHeaders,
      { userId: bob.id },
      { "Idempotency-Key": reqKey },
    )
    expect(reqReplay.status).toBe(201)
    expect(reqReplay.headers.get("Idempotency-Replayed")).toBe("true")

    const pendingRes = await apiGet("/api/community/friends/pending", bobHeaders)
    expect(pendingRes.status).toBe(200)
    const pendingJson = (await pendingRes.json()) as {
      pending: Array<{ id: string; userId: string; kind: string }>
    }
    expect(pendingJson.pending).toEqual([
      { id: friendship.id, userId: alice.id, kind: "incoming", needsOwnerApproval: null },
    ])

    const acceptRes = await apiJson("POST", `/api/community/friends/${friendship.id}/accept`, bobHeaders)
    expect(acceptRes.status).toBe(200)

    const acceptedRes = await apiGet("/api/community/friends/accepted", aliceHeaders)
    expect(acceptedRes.status).toBe(200)
    const acceptedJson = (await acceptedRes.json()) as {
      friends: Array<{ id: string; userId: string }>
    }
    expect(acceptedJson.friends.map((row) => row.userId)).toEqual([bob.id])

    const presenceRes = await apiGet("/api/community/friends/presence", aliceHeaders)
    expect(presenceRes.status).toBe(200)
    await expect(presenceRes.json()).resolves.toEqual({ online: [], offline: [] })

    const removeRes = await apiJson("DELETE", `/api/community/friends/${friendship.id}`, aliceHeaders)
    expect(removeRes.status).toBe(204)

    const afterRemove = await apiGet("/api/community/friends/accepted", aliceHeaders)
    expect(afterRemove.status).toBe(200)
    const afterJson = (await afterRemove.json()) as { friends: unknown[] }
    expect(afterJson.friends).toEqual([])
  })

  it("executes profile rename, avatar R2 upload + 307/200/304, invites info/join/revoke, push devices, channel-ref, and DM/rail endpoints in workerd", async () => {
    const {
      primaryDb,
      user: owner,
      cookie: ownerCookie,
      headers: ownerHeaders,
    } = await createAuthUser("Phase2Owner", "rt_p2o")
    const { headers: guestHeaders } = await createAuthUser("Phase2Guest", "rt_p2g")

    const renameRes = await apiJson("PATCH", "/api/community/users/me/profile", ownerHeaders, {
      name: "Phase2Renamed",
      aboutMe: "Ready in workerd",
    })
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

    const avatarUpload = await apiFetch("/api/community/users/me/avatar", {
      method: "POST",
      headers: ownerHeaders,
      body: makeFileForm(PNG_MAGIC, "avatar.png", "image/png"),
    })
    expect(avatarUpload.status).toBe(200)
    const avatarJson = (await avatarUpload.json()) as { url: string; avatarVersion: number }
    expect(avatarJson.avatarVersion).toBe(1)
    r2KeysToClean.push(`user-avatar/${owner.id}`)
    const liveAvatar = await queries.user.getLiveHumanAvatarState(primaryDb, owner.id)
    if (liveAvatar?.avatarObjectKey) r2KeysToClean.push(liveAvatar.avatarObjectKey)

    const staleAvatarRedirect = await apiFetch(`/api/community/users/${owner.id}/avatar?v=0`, {
      headers: { Cookie: ownerCookie },
      redirect: "manual",
    })
    expect(staleAvatarRedirect.status).toBe(307)
    expect(staleAvatarRedirect.headers.get("Location")).toBe(avatarJson.url)

    const freshAvatar = await apiGet(avatarJson.url, { Cookie: ownerCookie })
    expect(freshAvatar.status).toBe(200)
    const avatarEtag = freshAvatar.headers.get("ETag")!
    expect(avatarEtag.startsWith('"')).toBe(true)
    expect(new Uint8Array(await freshAvatar.arrayBuffer())).toEqual(PNG_MAGIC)

    const avatar304 = await apiGet(avatarJson.url, {
      Cookie: ownerCookie,
      "If-None-Match": `W/${avatarEtag}`,
    })
    expect(avatar304.status).toBe(304)

    const { server: createdServer } = await createRuntimeServer(ownerHeaders, "phase2-lab")

    const inviteCreate = await apiJson(
      "POST",
      `/api/community/servers/${createdServer.id}/invites`,
      ownerHeaders,
      { maxUses: 5 },
    )
    expect(inviteCreate.status).toBe(201)
    const inviteToken = ((await inviteCreate.json()) as { invite: { token: string } }).invite.token

    const anonInfo = await apiGet(`/api/community/invites/${inviteToken}/info`, CONTRACT_HEADER)
    expect(anonInfo.status).toBe(200)
    await expect(anonInfo.json()).resolves.toMatchObject({
      serverId: createdServer.id,
      serverName: "phase2-lab",
    })

    const guestJoin = await apiJson("POST", `/api/community/invites/${inviteToken}/join`, guestHeaders)
    expect(guestJoin.status).toBe(200)
    await expect(guestJoin.json()).resolves.toMatchObject({ serverId: createdServer.id })

    const refParam = encodeURIComponent(`/${createdServer.name}#${createdServer.discriminator}/all`)
    const channelRefRes = await apiGet(`/api/community/channel-ref?ref=${refParam}`, guestHeaders)
    expect(channelRefRes.status).toBe(200)

    const revokeInvite = await apiJson("DELETE", `/api/community/invites/${inviteToken}`, ownerHeaders)
    expect(revokeInvite.status).toBe(204)

    const dmsRes = await apiGet("/api/community/users/me/dms", ownerHeaders)
    expect(dmsRes.status).toBe(200)
    await expect(dmsRes.json()).resolves.toMatchObject({ conversations: [] })

    const attentionRes = await apiGet("/api/community/users/me/attention", ownerHeaders)
    expect(attentionRes.status).toBe(200)

    const deleteDeviceRes = await apiJson(
      "DELETE",
      "/api/community/notifications/devices/runtime-inst-01",
      ownerHeaders,
      undefined,
      { Origin: API_ORIGIN },
    )
    expect(deleteDeviceRes.status).toBe(204)

    const funnelDenied = await apiFetch("/api/community/analytics/funnel-events?event=legacy", {
      method: "POST",
      headers: {
        ...CONTRACT_HEADER,
        Origin: API_ORIGIN,
        Cookie: `${ownerCookie}; alook_analytics_consent=v1.denied`,
      },
    })
    expect(funnelDenied.status).toBe(200)
    await expect(funnelDenied.json()).resolves.toEqual({ events: [] })
  })

  it("executes machine pairing, daemon activation, diagnostic R2 upload, refresh, delete, and automation code lifecycle in workerd", async () => {
    const { primaryDb, user: owner, headers: humanHeaders } = await createAuthUser(
      "RuntimeDaemonOwner",
      "rt_dm",
    )

    const pairRes = await apiJson("POST", "/api/community/machines/pair", humanHeaders)
    expect(pairRes.status).toBe(200)
    const { tokenId } = (await pairRes.json()) as { tokenId: string }
    expect(tokenId.startsWith("cmt_")).toBe(true)

    const activateRes = await apiJson(
      "POST",
      "/api/community/daemon/activate",
      { Authorization: `Bearer ${tokenId}` },
      {
        hostname: "runtime-host",
        platform: "darwin",
        arch: "arm64",
        daemonVersion: "0.1.94",
      },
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
    const identityRes = await apiGet("/api/community/daemon/identity", daemonHeaders)
    expect(identityRes.status).toBe(200)
    await expect(identityRes.json()).resolves.toEqual({
      machineId: activated.machineId,
      ownerUserId: owner.id,
    })

    const botsRes = await apiGet("/api/community/daemon/bots", daemonHeaders)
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

    const enrollRes = await apiJson(
      "POST",
      "/api/community/daemon/enroll-agent",
      daemonHeaders,
      { agentId: createdBot.botId },
    )
    expect(enrollRes.status).toBe(200)
    const enrolled = (await enrollRes.json()) as { runnerKey: string }
    expect(enrolled.runnerKey.startsWith("crk_")).toBe(true)

    const createdReport = await queries.communityDiagnosticReport.createOrGetPendingDiagnosticReport(
      primaryDb,
      {
        ownerUserId: owner.id,
        agentId: createdBot.botId,
        clientNonce: `nonce_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
        nowMs: Date.now(),
      },
    )
    expect(createdReport.kind).toBe("created")
    const reportId = createdReport.report.id

    const resyncDiagRes = await apiJson(
      "POST",
      "/api/community/daemon/resync-diagnostics",
      daemonHeaders,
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

    const uploadRes = await apiFetch(`/api/community/daemon/diagnostics/${reportId}/bundle`, {
      method: "PUT",
      headers: {
        ...daemonHeaders,
        "content-type": "application/x-ndjson",
        "content-encoding": "gzip",
        "content-length": String(bundleBytes.byteLength),
        "x-alook-content-sha256": sha256,
      },
      body: bundleBytes,
    })
    expect(uploadRes.status).toBe(200)
    await expect(uploadRes.json()).resolves.toEqual({ kind: "terminal", status: "uploaded" })

    await runtimeEnv.DB.prepare("UPDATE community_machine SET status = 'online' WHERE id = ?")
      .bind(activated.machineId)
      .run()
    const refreshRes = await apiJson(
      "POST",
      `/api/community/machines/${activated.machineId}/refresh`,
      humanHeaders,
    )
    expect(refreshRes.status).toBe(200)
    await expect(refreshRes.json()).resolves.toEqual({ dispatched: true })

    const createCodeRes = await apiJson(
      "POST",
      "/api/community/automation/access-codes",
      humanHeaders,
      {
        name: "RuntimeAuto",
        permissions: [
          { permission: "machine.read", limit: 10, period: "hour" },
          { permission: "server.create", limit: 10, period: "hour" },
          { permission: "server.read", limit: 10, period: "hour" },
        ],
      },
    )
    expect(createCodeRes.status).toBe(201)
    const { secret: autoSecret } = (await createCodeRes.json()) as { secret: string }
    const autoAuth = { Authorization: `Bearer ${autoSecret}` }

    const autoMachines = await apiGet("/api/community/automation/machines", autoAuth)
    expect(autoMachines.status).toBe(200)
    const autoMachinesJson = (await autoMachines.json()) as {
      machines: Array<{ id: string }>
    }
    expect(autoMachinesJson.machines.map((m) => m.id)).toContain(activated.machineId)

    const autoServer = await apiJson("POST", "/api/community/automation/servers", autoAuth, {
      name: "runtime-auto",
    })
    expect(autoServer.status).toBe(201)

    const expireRes = await apiJson("POST", "/api/community/automation/expire", autoAuth)
    expect(expireRes.status).toBe(200)
    await expect(expireRes.json()).resolves.toEqual({ expired: true })

    const afterExpire = await apiGet("/api/community/automation/machines", autoAuth)
    expect(afterExpire.status).toBe(401)

    const delBlocked = await apiJson(
      "DELETE",
      `/api/community/machines/${activated.machineId}`,
      humanHeaders,
    )
    expect(delBlocked.status).toBe(409)

    const delMachine = await apiJson(
      "DELETE",
      `/api/community/machines/${activated.machineId}`,
      humanHeaders,
      { cascade: true },
    )
    expect(delMachine.status).toBe(204)
  })

  it("executes channel CRUD, attachment upload+Phase 1 GET, messages, read-state, pins, reactions, marks, presence, and soft-delete R2 cleanup in workerd", async () => {
    const { primaryDb, headers: ownerHeaders } = await createAuthUser("ChanOwner", "rt_ch_own")
    const member = await queries.user.createUser(primaryDb, {
      name: "ChanMember",
      email: `${crypto.randomUUID()}@runtime.test`,
    })

    const { server } = await createRuntimeServer(
      ownerHeaders,
      `chan-lab-${crypto.randomUUID().slice(0, 6)}`,
    )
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
    const chanRes = await apiJson(
      "POST",
      "/api/community/channels",
      ownerHeaders,
      createChanBody,
      { "Idempotency-Key": chanKey },
    )
    expect(chanRes.status).toBe(201)
    const { channel } = (await chanRes.json()) as { channel: { id: string; name: string } }

    const chanReplay = await apiJson(
      "POST",
      "/api/community/channels",
      ownerHeaders,
      createChanBody,
      { "Idempotency-Key": chanKey },
    )
    expect(chanReplay.status).toBe(201)
    expect(chanReplay.headers.get("Idempotency-Replayed")).toBe("true")

    expect((await apiGet(`/api/community/channels/${channel.id}`, ownerHeaders)).status).toBe(200)
    expect(
      (await apiJson("PATCH", `/api/community/channels/${channel.id}`, ownerHeaders, {
        topic: "Ops channel",
      })).status,
    ).toBe(200)

    const uploadRes = await apiFetch(`/api/community/channels/${channel.id}/attachments`, {
      method: "POST",
      headers: ownerHeaders,
      body: makeFileForm("runtime attachment body", "spec.txt", "text/plain"),
    })
    expect(uploadRes.status).toBe(200)
    const uploaded = (await uploadRes.json()) as { id: string; filename: string }
    expect(uploaded.filename).toBe("spec.txt")

    const downloadRes = await apiGet(
      `/api/community/channels/${channel.id}/attachments/${uploaded.id}`,
      { Cookie: ownerHeaders.Cookie },
    )
    expect(downloadRes.status).toBe(200)
    expect(await downloadRes.text()).toBe("runtime attachment body")

    const nonce = `nonce-${crypto.randomUUID()}`
    const msgPayload = {
      content: "Hello workerd channel",
      attachments: [uploaded.id],
      nonce,
    }
    const sendRes = await apiJson(
      "POST",
      `/api/community/channels/${channel.id}/messages`,
      ownerHeaders,
      msgPayload,
    )
    expect(sendRes.status).toBe(201)
    const posted = (await sendRes.json()) as {
      message: { id: string; seq: number; content: string }
    }
    expect(posted.message.seq).toBe(1)

    const replaySend = await apiJson(
      "POST",
      `/api/community/channels/${channel.id}/messages`,
      ownerHeaders,
      msgPayload,
    )
    expect(replaySend.status).toBe(200)
    const replayJson = (await replaySend.json()) as { deduped: boolean; message: { id: string } }
    expect(replayJson.deduped).toBe(true)
    expect(replayJson.message.id).toBe(posted.message.id)

    expect(
      (await apiGet(`/api/community/channels/${channel.id}/messages`, ownerHeaders)).status,
    ).toBe(200)
    expect(
      (await apiGet(`/api/community/channels/${channel.id}/messages?entry=1`, ownerHeaders)).status,
    ).toBe(200)

    const seqRes = await apiGet(
      `/api/community/channels/${channel.id}/messages/seq/1`,
      ownerHeaders,
    )
    expect(seqRes.status).toBe(200)
    await expect(seqRes.json()).resolves.toEqual({ id: posted.message.id })

    expect(
      (await apiJson("PUT", `/api/community/channels/${channel.id}/read`, ownerHeaders, {
        lastReadMessageId: posted.message.id,
      })).status,
    ).toBe(200)
    expect(
      (await apiJson("POST", `/api/community/channels/${channel.id}/pins`, ownerHeaders, {
        messageId: posted.message.id,
      })).status,
    ).toBe(201)
    expect(
      (await apiGet(`/api/community/channels/${channel.id}/pins`, ownerHeaders)).status,
    ).toBe(200)
    expect(
      (await apiJson(
        "DELETE",
        `/api/community/channels/${channel.id}/pins/${posted.message.id}`,
        ownerHeaders,
      )).status,
    ).toBe(204)

    const reactPath = `/api/community/messages/${posted.message.id}/reactions`
    expect((await apiJson("PUT", `${reactPath}/%F0%9F%91%8D`, ownerHeaders)).status).toBe(200)
    expect((await apiGet(reactPath, ownerHeaders)).status).toBe(200)
    expect((await apiJson("DELETE", `${reactPath}/%F0%9F%91%8D`, ownerHeaders)).status).toBe(204)

    const markPath = `/api/community/messages/${posted.message.id}/marks`
    expect(
      (await apiJson("PUT", markPath, ownerHeaders, { channelId: channel.id })).status,
    ).toBe(200)
    const markList = await apiGet(markPath, ownerHeaders)
    expect(markList.status).toBe(200)
    await expect(markList.json()).resolves.toEqual({ marked: true })
    expect((await apiJson("DELETE", markPath, ownerHeaders)).status).toBe(200)

    const permPath = `/api/community/channels/${channel.id}/permissions`
    expect(
      (await apiJson("PUT", `${permPath}/${member.id}`, ownerHeaders, { permission: "read" }))
        .status,
    ).toBe(200)
    expect((await apiGet(permPath, ownerHeaders)).status).toBe(200)
    expect((await apiJson("DELETE", `${permPath}/${member.id}`, ownerHeaders)).status).toBe(200)

    expect(
      (await apiGet(`/api/community/servers/${server.id}/presence`, ownerHeaders)).status,
    ).toBe(200)
    expect(
      (await apiGet(`/api/community/channels/${channel.id}/presence`, ownerHeaders)).status,
    ).toBe(200)
    expect(
      (await apiJson("DELETE", `/api/community/messages/${posted.message.id}`, ownerHeaders))
        .status,
    ).toBe(204)
  })

  it("executes forum post, threads listing, tags, batch reads, forward, and forum post hard-delete in workerd", async () => {
    const { headers } = await createAuthUser("ForumOwner", "rt_fm")
    const { server: srv } = await createRuntimeServer(
      headers,
      `forum-srv-${crypto.randomUUID().slice(0, 6)}`,
    )
    const forum = await createRuntimeChannel(headers, srv.id, "discussions", "forum")
    const targetChan = await createRuntimeChannel(headers, srv.id, "digest", "text")

    const postRes = await apiJson("POST", `/api/community/channels/${forum.id}/messages`, headers, {
      content: "Forum opener title",
    })
    expect(postRes.status).toBe(201)
    const postJson = (await postRes.json()) as { message: { id: string }; threadId: string }
    expect(postJson.threadId).toBeTruthy()

    expect(
      (await apiGet(`/api/community/channels/${forum.id}/threads?order=createdAt`, headers)).status,
    ).toBe(200)

    expect(
      (await apiJson("PUT", `/api/community/messages/${postJson.message.id}/tags`, headers, {
        tags: ["release", "backend"],
      })).status,
    ).toBe(200)

    const forumTagsRes = await apiGet(`/api/community/channels/${forum.id}/messages/tags`, headers)
    expect(forumTagsRes.status).toBe(200)
    await expect(forumTagsRes.json()).resolves.toEqual({ tags: ["backend", "release"] })

    expect(
      (await apiJson("POST", "/api/community/channels/participants/batch", headers, {
        parentChannelId: forum.id,
        channelIds: [postJson.threadId],
      })).status,
    ).toBe(200)

    expect(
      (await apiJson("POST", "/api/community/messages/batch", headers, {
        channelId: forum.id,
        ids: [postJson.message.id],
        firstInChannelIds: [postJson.threadId],
      })).status,
    ).toBe(200)

    const tagBatch = await apiJson("POST", "/api/community/messages/tags/batch", headers, {
      channelId: forum.id,
      messageIds: [postJson.message.id],
    })
    expect(tagBatch.status).toBe(200)
    await expect(tagBatch.json()).resolves.toEqual({
      tags: [
        { messageId: postJson.message.id, tag: "backend" },
        { messageId: postJson.message.id, tag: "release" },
      ],
    })

    expect(
      (await apiJson("POST", "/api/community/messages/forward", headers, {
        sourceChannelId: forum.id,
        targetChannelId: targetChan.id,
        messageIds: [postJson.message.id],
        comment: "Sharing this post",
      })).status,
    ).toBe(201)

    expect(
      (await apiJson("DELETE", `/api/community/messages/${postJson.message.id}`, headers)).status,
    ).toBe(204)
  })

  it("executes bot crk_ token send, history read, properties mutation, and following-bots in workerd", async () => {
    const { primaryDb, user: owner, headers: ownerHeaders } = await createAuthUser(
      "BotLabOwner",
      "rt_bot_own",
    )
    const { bot, botHeaders } = await createRuntimeBot(owner.id, "rt-mac", "WorkerBot")

    const { server: srv } = await createRuntimeServer(ownerHeaders, "botops")
    await queries.communityMember.addMember(primaryDb, {
      serverId: srv.id,
      userId: bot.botId,
      role: "member",
    })
    const channel = await createRuntimeChannel(ownerHeaders, srv.id, "alerts")
    const channelRef = `/${srv.name}#${srv.discriminator}/${channel.name}`

    const botSendRes = await apiJson(
      "POST",
      "/api/community/channels/resolve/messages",
      botHeaders,
      { channel: channelRef, content: { text: "Bot online" } },
    )
    expect(botSendRes.status).toBe(200)
    const sent = (await botSendRes.json()) as {
      state: string
      message: { msg_ref: string; seq: string }
    }
    expect(sent.state).toBe("sent")
    expect(sent.message.seq).toBe("#1")

    const encodedRef = encodeURIComponent(channelRef)
    expect(
      (await apiGet(`/api/community/channels/resolve/messages?ref=${encodedRef}`, botHeaders))
        .status,
    ).toBe(200)

    const emojiProp = {
      channel: channelRef,
      seq: 1,
      property: { type: "emoji", value: "👍" },
    }
    expect(
      (await apiJson("PUT", "/api/community/messages/resolve/properties", botHeaders, emojiProp))
        .status,
    ).toBe(200)
    expect(
      (
        await apiGet(
          `/api/community/messages/resolve/properties?ref=${encodedRef}&seq=1`,
          botHeaders,
        )
      ).status,
    ).toBe(200)
    expect(
      (await apiJson("DELETE", "/api/community/messages/resolve/properties", botHeaders, emojiProp))
        .status,
    ).toBe(200)

    expect(
      (await apiGet(`/api/community/servers/${srv.id}/following-bots`, ownerHeaders)).status,
    ).toBe(200)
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
    const owner = await createAuthUser("PageOwner", "rt_fwd")
    const forwarder = await createAuthUser("Forwarder", "rt_fwd")
    const recipient = await createAuthUser("Recipient", "rt_fwd")
    const { primaryDb, nowIso } = owner

    const { server: srv } = await createRuntimeServer(
      owner.headers,
      `fwd-srv-${crypto.randomUUID().slice(0, 6)}`,
    )

    for (const member of [forwarder.user, recipient.user]) {
      await runtimeEnv.DB.prepare(
        "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, 'member', ?)",
      )
        .bind(`mem_${crypto.randomUUID()}`, srv.id, member.id, nowIso)
        .run()
    }

    const privCatId = `cat_${crypto.randomUUID()}`
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_category (id, server_id, name, private, creator_id) VALUES (?, ?, 'secret-src', 1, ?)",
    )
      .bind(privCatId, srv.id, owner.user.id)
      .run()
    const srcChanId = `ch_src_${crypto.randomUUID()}`
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, category_id, creator_id, created_at) VALUES (?, ?, 'source-priv', 'text', ?, ?, ?)",
    )
      .bind(srcChanId, srv.id, privCatId, owner.user.id, nowIso)
      .run()
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES (?, ?, ?, 'access', ?)",
    )
      .bind(`cm_${crypto.randomUUID()}`, srcChanId, forwarder.user.id, nowIso)
      .run()

    const targetB = await createRuntimeChannel(owner.headers, srv.id, "target-b")
    const targetC = await createRuntimeChannel(owner.headers, srv.id, "target-c")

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
    )
      .bind(msgFileOnlyId, srcChanId, owner.user.id, nowIso)
      .run()
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES (?, ?, 0)",
    )
      .bind(msgFileOnlyId, fileAtt.id)
      .run()

    const expectedPages = [
      { kind: "alook_page", id: docPageId, type: "docs", title: "Launch Spec", excerpt: "All systems go." },
      { kind: "alook_page", id: htmlPageId, type: "page", title: "Status Dashboard" },
    ]
    await runtimeEnv.DB.prepare(
      "INSERT INTO community_message (id, channel_id, author_id, content, type, seq, embeds, created_at) VALUES (?, ?, ?, 'Review these pages', 'default', 2, ?, ?)",
    )
      .bind(msgPageId, srcChanId, owner.user.id, JSON.stringify(expectedPages), nowIso)
      .run()
    for (const id of [docPageId, htmlPageId]) {
      await queries.communityPage
        .pageBindingStatement(primaryDb, { id, messageId: msgPageId, authorId: owner.user.id })
        .run()
    }

    const fwdRes = await apiJson("POST", "/api/community/messages/forward", forwarder.headers, {
      sourceChannelId: srcChanId,
      targetChannelId: targetB.id,
      messageIds: [msgFileOnlyId, msgPageId],
    })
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
    expect(fwdJson.message.embeds?.[0]?.items?.[1]?.pages).toEqual(expectedPages)

    const viewerToken = (sourceMessageId: string) =>
      apiJson("POST", `/api/community/pages/${htmlPageId}/viewer-token`, recipient.headers, {
        sourceMessageId,
      })
    expect((await viewerToken(msgPageId)).status).toBe(404)

    const viewerTokenRes = await viewerToken(fwdMsgId)
    expect(viewerTokenRes.status).toBe(200)
    await expect(viewerTokenRes.json()).resolves.toMatchObject({
      canManageShare: false,
      directUrl: "https://alook.page/direct/runtime-open",
    })

    const getDoc = (headers: Record<string, string>, sourceMessageId?: string) => {
      const qs = sourceMessageId ? `?sourceMessageId=${encodeURIComponent(sourceMessageId)}` : ""
      return apiGet(`/api/community/pages/${docPageId}/doc${qs}`, headers)
    }
    const docRes = await getDoc(recipient.headers, fwdMsgId)
    expect(docRes.status).toBe(200)
    await expect(docRes.json()).resolves.toMatchObject({
      title: "Launch Spec",
      markdown: "# Launch Spec\n\nAll systems go.",
      canEdit: false,
      canManageShare: false,
    })

    expect(
      (
        await apiJson(
          "PUT",
          `/api/community/pages/${docPageId}/doc?sourceMessageId=${encodeURIComponent(fwdMsgId)}`,
          recipient.headers,
          { markdown: "# Hijacked", ifMatch: "any-etag" },
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await apiJson("PUT", `/api/community/pages/${docPageId}/doc`, recipient.headers, {
          markdown: "# Hijacked unscoped",
          ifMatch: "any-etag",
        })
      ).status,
    ).toBe(403)

    // Unified permission model: direct channel member defaults to read-only until explicitly granted.
    const directMemberDocRes = await getDoc(forwarder.headers, msgPageId)
    expect(directMemberDocRes.status).toBe(200)
    await expect(directMemberDocRes.json()).resolves.toMatchObject({
      canEdit: false,
      canManageShare: false,
    })

    const [fwdProfile] = await queries.user.getUsersByIdsInternal(primaryDb, [forwarder.user.id])
    const grantWriterRes = await apiJson(
      "POST",
      `/api/community/pages/${docPageId}/writers`,
      owner.headers,
      { handle: `${fwdProfile!.name}#${fwdProfile!.discriminator}` },
    )
    expect(grantWriterRes.status).toBe(201)
    const grantedMemberDocRes = await getDoc(forwarder.headers, msgPageId)
    expect(grantedMemberDocRes.status).toBe(200)
    await expect(grantedMemberDocRes.json()).resolves.toMatchObject({
      canEdit: true,
      canManageShare: false,
    })
    const revokeWriterRes = await apiJson(
      "DELETE",
      `/api/community/pages/${docPageId}/writers/${encodeURIComponent(forwarder.user.id)}`,
      owner.headers,
    )
    expect(revokeWriterRes.status).toBe(200)
    const revokedMemberDocRes = await getDoc(forwarder.headers, msgPageId)
    expect(revokedMemberDocRes.status).toBe(200)
    await expect(revokedMemberDocRes.json()).resolves.toMatchObject({
      canEdit: false,
      canManageShare: false,
    })

    const { bot: extBot, botHeaders: extBotHeaders } = await createRuntimeBot(
      recipient.user.id,
      "ext-mac",
      "ExtLaunderBot",
    )
    await queries.communityMember.addMember(primaryDb, {
      serverId: srv.id,
      userId: extBot.botId,
      role: "member",
    })
    const srvRow = await queries.communityServer.getServer(primaryDb, srv.id)
    const targetBRef = `/${srvRow!.name}#${srvRow!.discriminator}/target-b`
    expect(
      (
        await apiGet(
          `/api/community/channels/resolve/messages?ref=${encodeURIComponent(targetBRef)}`,
          extBotHeaders,
        )
      ).status,
    ).toBe(200)
    expect(
      (
        await apiJson("POST", "/api/community/channels/resolve/messages", extBotHeaders, {
          channel: targetBRef,
          content: { text: "Republished as non-forwarded" },
          page: { id: docPageId },
          nonce: `repub-${crypto.randomUUID().slice(0, 8)}`,
          seenUpToSeq: 1,
        })
      ).status,
    ).toBe(404)
    const extRepubRow = await runtimeEnv.DB.prepare(
      "SELECT id FROM community_message WHERE channel_id = ? AND author_id = ? AND deleted_at IS NULL ORDER BY seq DESC LIMIT 1",
    )
      .bind(targetB.id, extBot.botId)
      .first<{ id: string }>()
    expect(extRepubRow).toBeNull()

    for (const actorHeaders of [recipient.headers, extBotHeaders]) {
      expect(
        (
          await apiJson("PUT", `/api/community/pages/${docPageId}/doc`, actorHeaders, {
            markdown: "# Laundered unscoped",
            ifMatch: "any-etag",
          })
        ).status,
      ).toBe(403)
    }

    const coverPath = `/api/community/pages/${htmlPageId}/cover?sourceMessageId=${encodeURIComponent(fwdMsgId)}`
    const coverRes = await apiGet(coverPath, recipient.headers)
    expect(coverRes.status).toBe(200)
    expect(coverRes.headers.get("Content-Type")).toBe("image/png")

    const refwdRes = await apiJson("POST", "/api/community/messages/forward", forwarder.headers, {
      sourceChannelId: targetB.id,
      targetChannelId: targetC.id,
      messageIds: [fwdMsgId],
    })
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
    expect(refwdJson.message.embeds?.[0]?.items?.[0]?.pages).toEqual(expectedPages)
    const refwdDocRes = await getDoc(recipient.headers, refwdJson.message.id)
    expect(refwdDocRes.status).toBe(200)
    await expect(refwdDocRes.json()).resolves.toMatchObject({
      canEdit: false,
      canManageShare: false,
    })

    for (const delId of [fwdMsgId, refwdJson.message.id]) {
      expect(
        (await apiJson("DELETE", `/api/community/messages/${delId}`, forwarder.headers)).status,
      ).toBe(204)
    }

    expect((await viewerToken(fwdMsgId)).status).toBe(404)
    expect((await getDoc(recipient.headers, fwdMsgId)).status).toBe(404)
    expect((await getDoc(recipient.headers)).status).toBe(404)
    expect((await apiGet(coverPath, recipient.headers)).status).toBe(404)
    expect(
      (
        await apiGet(
          `/api/community/channels/${targetB.id}/attachments/${fileAtt.id}`,
          recipient.headers,
        )
      ).status,
    ).toBe(404)
    expect((await getDoc(forwarder.headers, msgPageId)).status).toBe(200)

    await queries.communityPage.deleteOwnedPage(primaryDb, htmlPageId, owner.user.id)
    const afterDeleteRes = await apiJson("POST", "/api/community/messages/forward", forwarder.headers, {
      sourceChannelId: srcChanId,
      targetChannelId: targetC.id,
      messageIds: [msgPageId],
    })
    expect(afterDeleteRes.status).toBe(201)
    const afterDeleteJson = (await afterDeleteRes.json()) as {
      message: { embeds?: Array<{ items?: Array<{ pages?: Array<{ id: string }> }> }> }
    }
    expect(afterDeleteJson.message.embeds?.[0]?.items?.[0]?.pages?.map((p) => p.id)).toEqual([
      docPageId,
    ])
  })

  it("bypasses Secrets Store on GET /api/health and fails closed on /api/health/auth and crypto routes when a store secret is missing", async () => {
    await clearLocalSecretStore(runtimeEnv.BETTER_AUTH_SECRET_STORE, "PROD_BETTER_AUTH_SECRET")
    try {
      const liveness = await apiGet("/api/health")
      expect(liveness.status).toBe(200)
      await expect(liveness.json()).resolves.toEqual({ status: "ok" })

      const authHealth = await apiGet("/api/health/auth")
      expect(authHealth.status).toBe(503)
      expect(authHealth.headers.get("cache-control")).toBe("no-store")
      const authBody = await authHealth.text()
      expect(JSON.parse(authBody)).toEqual({ error: "service temporarily unavailable" })
      expect(authBody).not.toContain(runtimeEnv.BETTER_AUTH_SECRET)
      expect(authBody).not.toContain("2058cd966d2745b99f5473c12b4b587b")
    } finally {
      await seedLocalSecretStore(runtimeEnv.BETTER_AUTH_SECRET_STORE, runtimeEnv.BETTER_AUTH_SECRET)
    }

    await clearLocalSecretStore(runtimeEnv.ENCRYPTION_KEY_STORE, "PROD_ENCRYPTION_KEY")
    try {
      const encFail = await apiGet("/api/health/auth")
      expect(encFail.status).toBe(503)
      expect(encFail.headers.get("cache-control")).toBe("no-store")
    } finally {
      await seedLocalSecretStore(runtimeEnv.ENCRYPTION_KEY_STORE, runtimeEnv.ENCRYPTION_KEY)
    }

    const recovered = await apiGet("/api/health/auth")
    expect(recovered.status).toBe(200)
  })
})
