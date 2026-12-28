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
import { cleanupR2Keys, createRuntimeHuman, getRuntimeWorker, insertRuntimeMachine } from "./helpers"

const runtimeEnv = env as unknown as {
  DB: D1Database
  COMMUNITY_MEDIA: R2Bucket
  CACHE_KV: KVNamespace
  BETTER_AUTH_SECRET: string
}

const worker = getRuntimeWorker(exports)

const r2KeysToClean: string[] = []

afterEach(async () => {
  await cleanupR2Keys(runtimeEnv.COMMUNITY_MEDIA, r2KeysToClean)
  await runtimeEnv.CACHE_KV.delete(API_RELEASE_MANIFEST_KV_KEY)
})

async function insertRuntimeBot(
  primaryDb: ReturnType<typeof getPrimaryDb>,
  opts: { id: string; name: string; discriminator: string; ownerUserId: string },
) {
  const nowIso = new Date().toISOString()
  await primaryDb.insert(schema.user).values({
    ...opts,
    email: `${crypto.randomUUID()}@bot.runtime.test`,
    emailVerified: true,
    isBot: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  })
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
    const { user, token: sessionToken, cookie: plainCookie } = await createRuntimeHuman(
      runtimeEnv.DB,
      runtimeEnv.BETTER_AUTH_SECRET,
      {
        name: "AuthRuntimeUser",
        tokenPrefix: "rt_auth_tok",
        cookieName: "better-auth.session_token",
      },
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
    const nowIso = new Date().toISOString()
    const { user: owner, cookie } = await createRuntimeHuman(
      runtimeEnv.DB,
      runtimeEnv.BETTER_AUTH_SECRET,
      { name: "PageOwner", tokenPrefix: "rt_pg_tok" },
    )
    const botId = `bot_pg_${crypto.randomUUID().slice(0, 12)}`
    await insertRuntimeBot(primaryDb, {
      id: botId,
      name: "PageBot",
      discriminator: "1001",
      ownerUserId: owner.id,
    })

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
    const { user: owner, cookie } = await createRuntimeHuman(
      runtimeEnv.DB,
      runtimeEnv.BETTER_AUTH_SECRET,
      { name: "WhOwner", tokenPrefix: "rt_consent_tok" },
    )
    const botId = `bot_wh_${crypto.randomUUID().slice(0, 12)}`
    await insertRuntimeBot(primaryDb, {
      id: botId,
      name: "WhBot",
      discriminator: "1002",
      ownerUserId: owner.id,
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
    const nowIso = new Date().toISOString()
    const { user: owner, cookie } = await createRuntimeHuman(
      runtimeEnv.DB,
      runtimeEnv.BETTER_AUTH_SECRET,
      { name: "Pr1aRuntimeOwner", tokenPrefix: "rt_pr1a_tok" },
    )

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
    const previewCacheControl = previewRes.headers.get("cache-control") ?? ""
    const previewMaxAge = /^private, max-age=(\d+)$/.exec(previewCacheControl)
    expect(previewMaxAge).not.toBeNull()
    expect(Number(previewMaxAge![1])).toBeGreaterThanOrEqual(1)
    expect(Number(previewMaxAge![1])).toBeLessThanOrEqual(900)
    expect(previewRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(previewRes.headers.get("referrer-policy")).toBe("no-referrer")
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
    const previewHeadMaxAge = /^private, max-age=(\d+)$/.exec(previewHeadRes.headers.get("cache-control") ?? "")
    expect(previewHeadMaxAge).not.toBeNull()
    expect(Number(previewHeadMaxAge![1])).toBeGreaterThanOrEqual(1)
    expect(Number(previewHeadMaxAge![1])).toBeLessThanOrEqual(900)
    expect(previewHeadRes.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")
    expect(previewHeadRes.headers.get("x-dns-prefetch-control")).toBe("off")
    expect(await previewHeadRes.text()).toBe("")

    const invalidTokenRes = await worker.fetch(
      new Request("https://preview.alook.page/_att/invalid.token", {
        headers: {
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    )
    expect(invalidTokenRes.status).toBe(403)
    expect(invalidTokenRes.headers.get("cache-control")).toBe("private, no-store")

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

  it("enforces bot cover read authorization on GET /api/community/pages/:id/cover in workerd D1 + R2", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const nowIso = new Date().toISOString()
    const ownerSession = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "CoverOwner",
      tokenPrefix: "rt_cov_own",
    })
    const outsiderSession = await createRuntimeHuman(runtimeEnv.DB, runtimeEnv.BETTER_AUTH_SECRET, {
      name: "CoverOutsider",
      tokenPrefix: "rt_cov_out",
    })
    const owner = ownerSession.user
    const outsider = outsiderSession.user
    const runtimes = [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }]
    const ownerMach = await insertRuntimeMachine(runtimeEnv.DB, {
      userId: owner.id, displayName: "OwnerHost", hostname: "own.local", availableRuntimes: runtimes,
    })
    const outMach = await insertRuntimeMachine(runtimeEnv.DB, {
      userId: outsider.id, displayName: "OutHost", hostname: "out.local", availableRuntimes: runtimes,
    })

    const createBot = async (
      headers: Record<string, string>,
      name: string,
      machineId: string,
    ): Promise<string> => {
      const res = await worker.fetch(
        new Request("https://alook.ai/api/community/bots", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            description: "Cover runtime test bot",
            machineId,
            runtime: "claude",
            model: "claude-sonnet-4-6",
            greet: false,
          }),
        }),
      )
      expect(res.status).toBe(201)
      return ((await res.json()) as { bot: { id: string } }).bot.id
    }
    const ownBotId = await createBot(ownerSession.headers(), "OwnCoverBot", ownerMach)
    const outBotId = await createBot(outsiderSession.headers(), "OutCoverBot", outMach)
    const ownKey = await queries.communityMachine.mintAgentRunnerKey(primaryDb, {
      userId: owner.id, machineId: ownerMach, agentId: ownBotId,
    })
    const outKey = await queries.communityMachine.mintAgentRunnerKey(primaryDb, {
      userId: outsider.id, machineId: outMach, agentId: outBotId,
    })

    const att = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: ownBotId,
      r2Key: `attachments/sha256/${crypto.randomUUID().replace(/-/g, "")}`,
      thumbnailR2Key: null,
      filename: "deck.md",
      contentType: "text/markdown",
      size: 16,
    })
    const pageId = `page_cov_${crypto.randomUUID().slice(0, 10)}`
    await queries.communityPage.createPage(primaryDb, {
      id: pageId,
      artifactId: `art_cov_${crypto.randomUUID().slice(0, 8)}`,
      archiveAttachmentId: att.id,
      ownerUserId: owner.id,
      botId: ownBotId,
      type: "slides",
      title: "Cover Slides",
      createdAt: nowIso,
    })

    // 1. Before cover exists in R2: household bot gets genuine 404
    const missingCoverRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${pageId}/cover`, {
        headers: { Authorization: `Bearer ${ownKey.runnerKey}` },
      }),
    )
    expect(missingCoverRes.status).toBe(404)

    // 2. Upload cover to R2: household bot reads 200, outsider bot gets 404 (zero cross-tenant leak)
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
    const coverKey = `page-covers/${pageId}`
    r2KeysToClean.push(coverKey)
    await runtimeEnv.COMMUNITY_MEDIA.put(coverKey, pngBytes, {
      httpMetadata: { contentType: "image/png" },
      customMetadata: { ownerId: owner.id, sha256: "deadbeef" },
    })

    const ownBotRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${pageId}/cover`, {
        headers: { Authorization: `Bearer ${ownKey.runnerKey}` },
      }),
    )
    expect(ownBotRes.status).toBe(200)
    expect(ownBotRes.headers.get("content-type")).toBe("image/png")
    expect(new Uint8Array(await ownBotRes.arrayBuffer())).toEqual(pngBytes)

    const outBotBlocked = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${pageId}/cover`, {
        headers: { Authorization: `Bearer ${outKey.runnerKey}` },
      }),
    )
    expect(outBotBlocked.status).toBe(404)

    // 3. Publish Slides page to a shared server channel where outsider bot is a member -> outsider bot can read cover
    const { server } = await queries.communityServer.createServer(primaryDb, { name: "CovSrv", ownerId: owner.id })
    for (const memberId of [outsider.id, outBotId]) {
      await runtimeEnv.DB.prepare(
        `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, 'member', ?)`,
      ).bind(`mem_${crypto.randomUUID().slice(0, 10)}`, server.id, memberId, nowIso).run()
    }
    const ch = await queries.communityChannel.createChannel(primaryDb, {
      serverId: server.id, name: "general", type: "text", creatorId: owner.id,
    })
    const msg = await queries.communityMessage.createMessage(primaryDb, {
      channelId: ch.id, authorId: ownBotId, content: "deck",
    })
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_message_page (message_id, page_id) VALUES (?, ?)`,
    ).bind(msg.id, pageId).run()

    const outBotAllowed = await worker.fetch(
      new Request(`https://alook.ai/api/community/pages/${pageId}/cover`, {
        headers: { Authorization: `Bearer ${outKey.runnerKey}` },
      }),
    )
    expect(outBotAllowed.status).toBe(200)
    expect(new Uint8Array(await outBotAllowed.arrayBuffer())).toEqual(pngBytes)
  })
})
