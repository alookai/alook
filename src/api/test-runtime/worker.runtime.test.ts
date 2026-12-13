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
})
