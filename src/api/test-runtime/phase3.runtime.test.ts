/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { queries, schema } from "@alook/shared/db"
import { getPrimaryDb } from "../src/services/db"
import { RELEASE_MANIFEST_KV_KEY as API_RELEASE_MANIFEST_KV_KEY } from "@alook/shared/release-manifest"
import {
  encryptBotWebhookSecret,
  hashBotWebhookToken,
} from "../src/services/bot-webhook-crypto"

const runtimeEnv = env as unknown as {
  DB: D1Database
  COMMUNITY_MEDIA: R2Bucket
  CACHE_KV: KVNamespace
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
  await runtimeEnv.CACHE_KV.delete(API_RELEASE_MANIFEST_KV_KEY)
})

async function signSessionCookie(
  token: string,
  secret: string,
  cookieName = "__Secure-better-auth.session_token",
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token))
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
  return `${cookieName}=${encodeURIComponent(`${token}.${b64}`)}`
}

async function hmacSha256Hex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data))
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("")
}

describe("alook-api Phase 3 workerd runtime", () => {
  it("runs Better Auth get-session with single Set-Cookie emission, serves ws/token, and blocks server-only auth routes", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const user = await queries.user.createUser(primaryDb, {
      name: "AuthRuntimeUser",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const sessionToken = `rt_auth_tok_${crypto.randomUUID()}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.session).values({
      id: `rt_auth_sess_${crypto.randomUUID()}`,
      userId: user.id,
      token: sessionToken,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })

    const plainCookie = await signSessionCookie(
      sessionToken,
      runtimeEnv.BETTER_AUTH_SECRET,
      "better-auth.session_token",
    )

    const sessionRes = await worker.fetch(
      new Request("https://alook.ai/api/auth/get-session?disableCookieCache=true", {
        headers: { Cookie: plainCookie },
      }),
    )
    expect(sessionRes.status).toBe(200)
    expect(sessionRes.headers.get("X-Request-ID")).toBeTruthy()
    const sessionData = (await sessionRes.json()) as { user?: { id: string } } | null
    expect(sessionData?.user?.id).toBe(user.id)

    const sessionDataCookies = sessionRes.headers
      .getSetCookie()
      .filter((entry) => entry.includes("better-auth.session_data="))
    expect(sessionDataCookies).toHaveLength(1)

    const wsTokenRes = await worker.fetch(
      new Request("https://alook.ai/api/ws/token", {
        headers: { Cookie: plainCookie },
      }),
    )
    expect(wsTokenRes.status).toBe(200)
    await expect(wsTokenRes.json()).resolves.toMatchObject({
      userId: user.id,
      token: sessionToken,
    })

    const blockedOtt = await worker.fetch(
      new Request("https://alook.ai/api/auth/one-time-token/generate", {
        method: "POST",
        headers: { Cookie: plainCookie },
      }),
    )
    expect(blockedOtt.status).toBe(404)

    const blockedOtpCheck = await worker.fetch(
      new Request("https://alook.ai/api/auth/email-otp/check-verification-otp", {
        method: "POST",
        headers: { Cookie: plainCookie },
      }),
    )
    expect(blockedOtpCheck.status).toBe(404)
  })

  it("runs doc page lifecycle in migrated D1 + real R2 with 304, 409, share, and alook.page viewer-token", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const owner = await queries.user.createUser(primaryDb, {
      name: "PageOwner",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const botId = `bot_pg_${crypto.randomUUID().slice(0, 12)}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.user).values({
      id: botId,
      name: "PageBot",
      discriminator: "1001",
      email: `${crypto.randomUUID()}@bot.runtime.test`,
      emailVerified: true,
      isBot: true,
      ownerUserId: owner.id,
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    const sessionToken = `rt_pg_tok_${crypto.randomUUID()}`
    await primaryDb.insert(schema.session).values({
      id: `rt_pg_sess_${crypto.randomUUID()}`,
      userId: owner.id,
      token: sessionToken,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    const cookie = await signSessionCookie(sessionToken, runtimeEnv.BETTER_AUTH_SECRET)

    const pageId = `page_rt_${crypto.randomUUID().slice(0, 12)}`
    const docKey = `docs/${pageId}/content.md`
    r2KeysToClean.push(docKey)
    await runtimeEnv.COMMUNITY_MEDIA.put(docKey, "# Runtime Doc\n\nInitial body", {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
    })
    const docAttachment = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: botId,
      r2Key: `attachments/sha256/${crypto.randomUUID().replace(/-/g, "")}`,
      thumbnailR2Key: null,
      filename: "doc.md",
      contentType: "text/markdown",
      size: 26,
    })
    await queries.communityPage.createPage(primaryDb, {
      id: pageId,
      artifactId: `art_${crypto.randomUUID().slice(0, 12)}`,
      archiveAttachmentId: docAttachment.id,
      ownerUserId: owner.id,
      botId,
      type: "docs",
      title: "Runtime Doc",
      createdAt: nowIso,
    })

    const docRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${pageId}/doc`, {
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }),
    )
    expect(docRes.status).toBe(200)
    const docJson = (await docRes.json()) as { etag: string }
    const etag = `"${docJson.etag}"`
    expect(docJson.etag).toBeTruthy()

    const doc304 = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${pageId}/doc`, {
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "If-None-Match": etag,
        },
      }),
    )
    expect(doc304.status).toBe(304)

    const doc409 = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${pageId}/doc`, {
        method: "PUT",
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
          "If-Match": '"stale-etag"',
        },
        body: JSON.stringify({ markdown: "Stale write", ifMatch: "stale-etag" }),
      }),
    )
    expect(doc409.status).toBe(409)

    const shareEnableRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${pageId}/share`, {
        method: "PATCH",
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ publicAccess: true }),
      }),
    )
    expect(shareEnableRes.status).toBe(200)
    const shareData = (await shareEnableRes.json()) as { publicAccess: boolean; shareUrl: string }
    expect(shareData.publicAccess).toBe(true)
    const shareToken = shareData.shareUrl.split("/").pop()!
    expect(shareToken.length).toBeGreaterThanOrEqual(32)

    const htmlAttachment = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: botId,
      r2Key: `attachments/sha256/${crypto.randomUUID().replace(/-/g, "")}`,
      thumbnailR2Key: null,
      filename: "page.zip",
      contentType: "application/zip",
      size: 128,
    })
    const htmlPageId = `page_html_${crypto.randomUUID().slice(0, 12)}`
    await queries.communityPage.createPage(primaryDb, {
      id: htmlPageId,
      artifactId: `art_html_${crypto.randomUUID().slice(0, 12)}`,
      archiveAttachmentId: htmlAttachment.id,
      ownerUserId: owner.id,
      botId,
      type: "page",
      title: "Runtime HTML Page",
      createdAt: nowIso,
    })
    const htmlShareRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${htmlPageId}/share`, {
        method: "PATCH",
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ publicAccess: true }),
      }),
    )
    expect(htmlShareRes.status).toBe(200)
    const htmlShareData = (await htmlShareRes.json()) as { publicAccess: boolean; shareUrl: string }
    const htmlShareToken = htmlShareData.shareUrl.split("/").pop()!

    const publicViewerRes = await worker.fetch(
      new Request(`https://alook.page/api/public/pages/${htmlShareToken}/viewer-token`, {
        method: "POST",
      }),
    )
    expect(publicViewerRes.status).toBe(200)
    await expect(publicViewerRes.json()).resolves.toMatchObject({ title: "Runtime HTML Page" })

    const delRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${pageId}`, {
        method: "DELETE",
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }),
    )
    expect(delRes.status).toBe(200)
  })

  it("ingests signed GitHub bot webhook into migrated D1, serves desktop updater from KV, records analytics consent, and strips X-Alook-Internal", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const owner = await queries.user.createUser(primaryDb, {
      name: "WhOwner",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const botId = `bot_wh_${crypto.randomUUID().slice(0, 12)}`
    const botCreatedAt = new Date().toISOString()
    await primaryDb.insert(schema.user).values({
      id: botId,
      name: "WhBot",
      discriminator: "1002",
      email: `${crypto.randomUUID()}@bot.runtime.test`,
      emailVerified: true,
      isBot: true,
      ownerUserId: owner.id,
      createdAt: botCreatedAt,
      updatedAt: botCreatedAt,
    })

    const rawToken = `bwh_${crypto.randomUUID().replace(/-/g, "")}`
    const tokenHash = await hashBotWebhookToken(rawToken)
    const signingSecret = "rt_gh_signing_secret"
    const encSecret = await encryptBotWebhookSecret(runtimeEnv, signingSecret)

    await queries.communityBotWebhook.createBotWebhook(primaryDb, {
      ownerUserId: owner.id,
      botUserId: botId,
      name: "Runtime GitHub Hook",
      provider: "github",
      tokenHash,
      signingSecretEnc: encSecret,
      eventFilter: [],
      instruction: "",
    })

    const ghBody = JSON.stringify({ action: "opened", repository: { full_name: "alookai/alook" } })
    const ghSig = await hmacSha256Hex(signingSecret, ghBody)
    const whRes = await worker.fetch(
      new Request(`https://alook.ai/api/webhooks/bot/${rawToken}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "issues",
          "X-GitHub-Delivery": `deliv_${crypto.randomUUID()}`,
          "X-Hub-Signature-256": `sha256=${ghSig}`,
        },
        body: ghBody,
      }),
    )
    expect([200, 202]).toContain(whRes.status)
    await expect(whRes.json()).resolves.toMatchObject({ ok: true })

    await runtimeEnv.CACHE_KV.put(
      API_RELEASE_MANIFEST_KV_KEY,
      JSON.stringify({
        schemaVersion: 1,
        syncedAt: "2026-08-24T00:00:00.000Z",
        installers: [],
        desktopUpdater: {
          version: "2.0.0",
          notes: "v2",
          pub_date: "2026-08-24T00:00:00.000Z",
          platforms: {
            "darwin-aarch64-app": {
              url: "https://github.com/alookai/alook/releases/download/v2.0.0/Alook_2.0.0_aarch64.app.tar.gz",
              signature: "sig==",
            },
          },
        },
      }),
    )

    const updateRes = await worker.fetch(
      new Request("https://alook.ai/api/desktop/update/darwin/aarch64/1.0.0?bundle_type=app"),
    )
    expect(updateRes.status).toBe(200)
    await expect(updateRes.json()).resolves.toMatchObject({ version: "2.0.0" })

    const sessionToken = `rt_consent_tok_${crypto.randomUUID()}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.session).values({
      id: `rt_consent_sess_${crypto.randomUUID()}`,
      userId: owner.id,
      token: sessionToken,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    const cookie = await signSessionCookie(sessionToken, runtimeEnv.BETTER_AUTH_SECRET)

    const consentRes = await worker.fetch(
      new Request("https://alook.ai/api/privacy/analytics-consent", {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "granted" }),
      }),
    )
    expect(consentRes.status).toBe(200)
    expect(consentRes.headers.getSetCookie()).toHaveLength(2)

    const forgedInternal = await worker.fetch(
      new Request("https://alook.ai/api/internal/account-maintenance", {
        method: "POST",
        headers: { "X-Alook-Internal": "1" },
      }),
    )
    expect(forgedInternal.status).toBe(404)
  })

  it("serves alook.page host routing, /p/:token docs & pages, /auth/native/*, and /c/preview/* in real workerd", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const owner = await queries.user.createUser(primaryDb, {
      name: "Pr1aRuntimeOwner",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const sessionToken = `rt_pr1a_tok_${crypto.randomUUID()}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.session).values({
      id: `rt_pr1a_sess_${crypto.randomUUID()}`,
      userId: owner.id,
      token: sessionToken,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    const cookie = await signSessionCookie(sessionToken, runtimeEnv.BETTER_AUTH_SECRET)

    const robotsRes = await worker.fetch(new Request("https://alook.page/robots.txt"))
    expect(robotsRes.status).toBe(200)
    expect(await robotsRes.text()).toBe("User-agent: *\nDisallow: /\n")

    const svgRes = await worker.fetch(new Request("https://alook.page/alook.svg"))
    expect(svgRes.status).toBe(200)
    expect(svgRes.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8")

    const favRes = await worker.fetch(new Request("https://alook.page/favicon.ico"))
    expect(favRes.status).toBe(200)
    expect(favRes.headers.get("content-type")).toBe("image/x-icon")
    const favBytes = new Uint8Array(await favRes.arrayBuffer())
    expect(favBytes.length).toBeGreaterThan(64)
    expect([...favBytes.subarray(0, 4)]).toEqual([0, 0, 1, 0])

    const fallbackRes = await worker.fetch(
      new Request("https://alook.page/sign-in", { redirect: "manual" }),
    )
    expect(fallbackRes.status).toBe(302)
    expect(fallbackRes.headers.get("location")).toBe("https://alook.ai/")

    const botId = `bot_pr1a_${crypto.randomUUID().slice(0, 12)}`
    await primaryDb.insert(schema.user).values({
      id: botId,
      name: "Pr1aBot",
      discriminator: "1002",
      email: `${crypto.randomUUID()}@bot.runtime.test`,
      emailVerified: true,
      isBot: true,
      ownerUserId: owner.id,
      createdAt: nowIso,
      updatedAt: nowIso,
    })

    const docId = `page_rt_doc_${crypto.randomUUID().slice(0, 8)}`
    const docKey = `docs/${docId}/content.md`
    r2KeysToClean.push(docKey)
    await runtimeEnv.COMMUNITY_MEDIA.put(docKey, "# Workerd Doc\n\nLive from R2.", {
      customMetadata: { updatedAt: nowIso },
    })
    const docAttachment = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: botId,
      r2Key: `attachments/sha256/${crypto.randomUUID().replace(/-/g, "")}`,
      thumbnailR2Key: null,
      filename: "workerd-doc.md",
      contentType: "text/markdown",
      size: 29,
    })
    await queries.communityPage.createPage(primaryDb, {
      id: docId,
      artifactId: `doc_${crypto.randomUUID().slice(0, 12)}`,
      archiveAttachmentId: docAttachment.id,
      ownerUserId: owner.id,
      botId,
      type: "docs",
      title: "Workerd Doc",
      createdAt: nowIso,
    })
    const enableShare = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${docId}/share`, {
        method: "PATCH",
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ publicAccess: true }),
      }),
    )
    expect(enableShare.status).toBe(200)
    const docShare = (await enableShare.json()) as { shareUrl: string }
    const docToken = docShare.shareUrl.split("/").pop()!

    const docRes = await worker.fetch(new Request(`https://alook.page/${docToken}`))
    expect(docRes.status).toBe(200)
    expect(docRes.headers.get("content-security-policy")).toContain("font-src 'self' https://alook.ai")
    expect(docRes.headers.get("x-alook-community-contract")).toBeNull()
    const docHtml = await docRes.text()
    expect(docHtml).toContain("https://alook.ai/fonts/caveat-latin.woff2")
    expect(docHtml).toContain("Live from R2.")

    const docEtag = docRes.headers.get("etag")
    expect(docEtag).toBeTruthy()
    const doc304 = await worker.fetch(
      new Request(`https://alook.page/p/${docToken}`, {
        headers: { "If-None-Match": docEtag! },
      }),
    )
    expect(doc304.status).toBe(304)

    const legacyFirstPartyRedirect = await worker.fetch(
      new Request(`https://alook.ai/p/${docToken}?utm_source=test`, {
        redirect: "manual",
      }),
    )
    expect(legacyFirstPartyRedirect.status).toBe(302)
    expect(legacyFirstPartyRedirect.headers.get("location")).toBe(`https://alook.page/${docToken}`)
    expect(legacyFirstPartyRedirect.headers.get("cache-control")).toBe("no-store")
    expect(legacyFirstPartyRedirect.headers.get("referrer-policy")).toBe("no-referrer")

    const legacyFirstPartyInvalid = await worker.fetch(
      new Request("https://alook.ai/p/short"),
    )
    expect(legacyFirstPartyInvalid.status).toBe(404)
    expect(legacyFirstPartyInvalid.headers.get("content-type")).toBe("text/plain; charset=utf-8")

    const missingAttempt = `native_${crypto.randomUUID().replaceAll("-", "")}`
    const nativeStart = await worker.fetch(
      new Request(`https://alook.ai/auth/native/start?attempt=${missingAttempt}`),
    )
    expect(nativeStart.status).toBe(400)
    expect(nativeStart.headers.get("content-security-policy")).toContain("script-src 'none'")

    const attKey = `community/attachments/rt_${crypto.randomUUID().slice(0, 12)}.html`
    r2KeysToClean.push(attKey)
    const previewHtml = "<!doctype html><html><body><p>Preview OK</p></body></html>"
    await runtimeEnv.COMMUNITY_MEDIA.put(attKey, previewHtml, {
      httpMetadata: { contentType: "text/html" },
    })
    const previewAttachment = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: owner.id,
      r2Key: attKey,
      thumbnailR2Key: null,
      filename: "preview.html",
      contentType: "text/html",
      size: previewHtml.length,
    })

    const unauthPreview = await worker.fetch(
      new Request(`https://alook.ai/c/preview/channels/ch-any/attachments/${previewAttachment.id}?preview=html`),
    )
    expect(unauthPreview.status).toBe(401)
    expect(unauthPreview.headers.get("cache-control")).toBe("private, no-store")

    const topLevelBlocked = await worker.fetch(
      new Request(`https://alook.ai/c/preview/channels/ch-any/attachments/${previewAttachment.id}?preview=html&v=1`, {
        headers: {
          Cookie: cookie,
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "same-origin",
        },
      }),
    )
    expect(topLevelBlocked.status).toBe(403)
    expect(topLevelBlocked.headers.get("cache-control")).toBe("private, no-store")
    expect(topLevelBlocked.headers.get("x-content-type-options")).toBe("nosniff")
    expect(topLevelBlocked.headers.get("vary")).toContain("Sec-Fetch-Dest")
    expect(topLevelBlocked.headers.get("vary")).toContain("Sec-Fetch-Mode")
    expect(topLevelBlocked.headers.get("vary")).toContain("Sec-Fetch-Site")

    const absentMetadataBlocked = await worker.fetch(
      new Request(`https://alook.ai/c/preview/channels/ch-any/attachments/${previewAttachment.id}?preview=html&v=1`, {
        headers: { Cookie: cookie },
      }),
    )
    expect(absentMetadataBlocked.status).toBe(403)
    expect(absentMetadataBlocked.headers.get("cache-control")).toBe("private, no-store")
    expect(absentMetadataBlocked.headers.get("vary")).toContain("Sec-Fetch-Site")

    const crossSiteBlocked = await worker.fetch(
      new Request(`https://alook.ai/c/preview/channels/ch-any/attachments/${previewAttachment.id}?preview=html&v=1`, {
        method: "HEAD",
        headers: {
          Cookie: cookie,
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    )
    expect(crossSiteBlocked.status).toBe(403)
    expect(crossSiteBlocked.headers.get("cache-control")).toBe("private, no-store")
    expect(await crossSiteBlocked.text()).toBe("")

    const previewShimRes = await worker.fetch(
      new Request(`https://alook.ai/c/preview/channels/ch-any/attachments/${previewAttachment.id}?preview=html&v=1`, {
        headers: {
          Cookie: cookie,
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "same-origin",
          "Sec-Fetch-User": "?1",
        },
        redirect: "manual",
      }),
    )
    expect(previewShimRes.status).toBe(302)
    expect(previewShimRes.headers.get("cache-control")).toBe("private, no-store")
    expect(previewShimRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(previewShimRes.headers.get("set-cookie")).toBeNull()
    expect(await previewShimRes.text()).toBe("")
    const previewLocation = previewShimRes.headers.get("location") ?? ""
    expect(previewLocation).toMatch(/^https:\/\/preview\.alook\.page\/_att\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\?v=1$/)

    const previewRes = await worker.fetch(
      new Request(previewLocation, {
        headers: {
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    )
    expect(previewRes.status).toBe(200)
    expect(previewRes.headers.get("content-security-policy")).toContain("sandbox allow-scripts;")
    expect(previewRes.headers.get("content-security-policy")).toContain("frame-ancestors https://alook.ai")
    expect(previewRes.headers.get("content-security-policy")).not.toContain("allow-forms")
    expect(previewRes.headers.get("content-security-policy")).not.toContain("https://alook.page")
    expect(previewRes.headers.get("cache-control")).toBe("private, no-store")
    expect(previewRes.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")
    expect(previewRes.headers.get("x-dns-prefetch-control")).toBe("off")
    expect(previewRes.headers.get("set-cookie")).toBeNull()
    expect(previewRes.headers.get("x-alook-community-contract")).toBeNull()
    expect(await previewRes.text()).toContain("Preview OK")

    const previewHeadRes = await worker.fetch(
      new Request(previewLocation, {
        method: "HEAD",
        headers: {
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    )
    expect(previewHeadRes.status).toBe(200)
    expect(previewHeadRes.headers.get("cache-control")).toBe("private, no-store")
    expect(previewHeadRes.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")
    expect(previewHeadRes.headers.get("x-dns-prefetch-control")).toBe("off")
    expect(await previewHeadRes.text()).toBe("")

    const mintedTokenRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/ch-any/attachments/${previewAttachment.id}/preview-token?v=2`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }),
    )
    expect(mintedTokenRes.status).toBe(200)
    const mintedToken = (await mintedTokenRes.json()) as { previewUrl: string; origin: string }
    expect(mintedToken.origin).toBe("https://preview.alook.page")
    const mintedIsolatedRes = await worker.fetch(
      new Request(mintedToken.previewUrl, {
        headers: {
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    )
    expect(mintedIsolatedRes.status).toBe(200)
    expect(await mintedIsolatedRes.text()).toContain("Preview OK")

    const rawBlocked = await worker.fetch(
      new Request(`https://alook.ai/c/preview/channels/ch-any/attachments/${previewAttachment.id}`, {
        headers: {
          Cookie: cookie,
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "same-origin",
        },
      }),
    )
    expect(rawBlocked.status).toBe(404)
    expect(rawBlocked.headers.get("cache-control")).toBe("private, no-store")
  })
})
