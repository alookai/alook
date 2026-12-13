/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  queries,
  schema,
} from "@alook/shared"
import { getDb, getPrimaryDb } from "../src/services/db"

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
    const previewRes = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/channels/ch-any/attachments/${htmlAttachment.id}?preview=html`,
        { headers: { Cookie: cookie } },
      ),
    )
    expect(previewRes.status).toBe(200)
    expect(previewRes.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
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
})
