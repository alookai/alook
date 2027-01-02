import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { OPEN_ARTIFACT_FRAME_ALLOW } from "@alook/shared/public-share-constants"
import type { Database } from "@alook/shared/db"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import {
  makeFakeR2Bucket,
  makeHumanSession,
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "./route-test-helpers"

const mockResolveBotActor = vi.fn()
const mockCheckRateLimit = vi.fn()

vi.mock("../services/db", () => makeMockDbServices())

vi.mock("../services/bot-auth", () => ({
  resolveBotActor: (...args: unknown[]) => mockResolveBotActor(...args),
}))

vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  user: {
    getUsersByIdsInternal: vi.fn(),
    getUsersByHandlesInternal: vi.fn(),
  },
  communityPage: {
    PAGE_MAX_WRITERS: 50,
    listOwnedPages: vi.fn(),
    getOwnedPage: vi.fn(),
    getReadablePage: vi.fn(),
    getReadableResource: vi.fn(),
    listReadablePageChannels: vi.fn(),
    isExplicitPageWriter: vi.fn(),
    listPageWriters: vi.fn(),
    grantPageWriter: vi.fn(),
    revokePageWriter: vi.fn(),
    isPageBoundToReadOnlyServerForBot: vi.fn(),
    createPage: vi.fn(),
    updatePageTitle: vi.fn(),
    deleteOwnedPage: vi.fn(),
    updateOwnedStaticPage: vi.fn(),
    getPageByPublicShareToken: vi.fn(),
    setPagePublicShareToken: vi.fn(),
  },
  productPlan: {
    getPageCapacitySummary: vi.fn(),
    isPageEntitlementLimitError: vi.fn(() => false),
    ProductEntitlementUnavailableError: class extends Error {},
  },
  communityAttachment: {
    getOwnedAttachmentById: vi.fn(),
    getBotAttachableAttachmentById: vi.fn(),
  },
  communityBotPrivateInbox: {
    deletePendingPrivateInboxEventsForSource: vi.fn(),
  },
  communityUserProfile: {
    resolveHiddenBotIds: vi.fn(),
  },
  communityFriendship: {
    isBlocked: vi.fn(),
    checkFriendshipRelationsBatch: vi.fn(),
  },
  communityMember: {
    listServerIdsForUsers: vi.fn(),
  },
  communityDm: {
    hasSharedDmOrGroupDm: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { getPrimaryDb } from "../services/db"
import { app } from "../app"
import { pagesRoutes } from "./pages"
import { buildBundleCompositeEtag, resolveDocAccess } from "@alook/shared/doc-storage"

const SECRET = "pages-test-secret"
const PAGE_HOST_KEY = "page-host-service-key-32-bytes-ok"
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
  "base64",
)
const CONTRACT_HEADERS = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } as const

const humanCookie = (token = "tok_pg") => makeSignedSessionCookie(SECRET, token)
const makeFakeR2 = (): R2Bucket => makeFakeR2Bucket().bucket
const makeHumanHeaders = (extra?: Record<string, string>) => ({
  Cookie: humanCookie(),
  ...CONTRACT_HEADERS,
  ...extra,
})
const makeBotHeaders = (extra?: Record<string, string>) => ({
  Authorization: "Bearer crk_bot_tok",
  ...CONTRACT_HEADERS,
  ...extra,
})
const makeWtHeaders = (extra?: Record<string, string>) => ({
  Authorization: "Bearer cmk_work_thread_machine_token",
  "X-Work-Thread-Id": "wt_1",
  ...extra,
})
const makeBotActor = (ownerUserId = "owner_1") => ({
  kind: "bot" as const,
  actor: { botUserId: "bot_1", ownerUserId, machineId: "m1", isActive: true },
})
const makePageRecord = (overrides: Record<string, unknown> = {}) => ({
  id: "page_doc_1",
  artifactId: "art_doc_1",
  archiveAttachmentId: "att_doc_1",
  ownerUserId: "owner_1",
  botId: "bot_1",
  publicShareToken: null as string | null,
  type: "docs" as const,
  title: "Launch Notes",
  createdAt: "2026-08-24T00:00:00.000Z",
  ...overrides,
})

describe("pages & public-pages routes", () => {
  let env: ApiEnv
  const reqPage = (path: string, init: RequestInit = {}, envOverride: ApiEnv = env) =>
    app.request(`https://alook.ai/api/community/pages${path}`, init, envOverride)

  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    q.communityPage.isExplicitPageWriter.mockResolvedValue(false)
    q.communityPage.listPageWriters.mockResolvedValue([])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValue(new Set())
    q.communityFriendship.checkFriendshipRelationsBatch.mockResolvedValue({
      actor: null,
      usersById: new Map(),
      blockedTargetIds: new Set(),
      acceptedTargetIds: new Set(),
    })
    q.communityMember.listServerIdsForUsers.mockResolvedValue(new Map())
    q.communityDm.hasSharedDmOrGroupDm.mockResolvedValue(false)
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "owner_1", email: "owner@example.test" }),
    )
    env = {
      DB: {} as D1Database,
      COMMUNITY_MEDIA: makeFakeR2(),
      ALOOK_PAGE_HOST: {
        fetch: vi.fn(async (req: Request) => {
          if (new URL(req.url).pathname.startsWith("/alook/direct-open/")) {
            return Response.json({
              directUrl: "https://alook.page/direct/test-token",
              contentOrigin: "https://alook.page",
            })
          }
          return Response.json({ ok: true })
        }),
      },
      BETTER_AUTH_SECRET: SECRET,
      BETTER_AUTH_URL: "https://alook.ai",
      ALOOK_PAGE_ORIGIN: "https://alook.page",
      ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
      ALOOK_PAGE_SERVICE_KEY: PAGE_HOST_KEY,
    } as unknown as ApiEnv
  })

  it("enforces bot-only 403 BEFORE body parsing on POST /api/community/pages", async () => {
    const res = await reqPage("", {
      method: "POST",
      headers: makeHumanHeaders({ "Content-Type": "application/json" }),
      body: "{not-valid-json",
    })
    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toEqual({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "not_allowed",
        domainCode: "bot_only_endpoint",
        message: "forbidden: bot-only endpoint",
        retryable: false,
      },
    })
  })

  it("lists pages, reads doc with 304, rejects ETag conflict and bad cover MIME, and deletes doc", async () => {
    q.communityPage.listOwnedPages.mockResolvedValue({ pages: [], nextCursor: null })
    const listRes = await reqPage("", { headers: makeHumanHeaders() })
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toEqual({ pages: [], nextCursor: null })

    const pageId = "page_doc_1"
    const storedPage = makePageRecord({ id: pageId })
    await env.COMMUNITY_MEDIA.put(`docs/${pageId}/content.md`, "# Launch Notes\n\nHello world.", {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
    })
    q.communityPage.getOwnedPage.mockResolvedValue(storedPage)
    q.communityPage.getReadablePage.mockResolvedValue(storedPage)
    q.communityPage.getReadableResource.mockResolvedValue(storedPage)

    const docRes = await reqPage(`/${pageId}/doc`, { headers: makeHumanHeaders() })
    expect(docRes.status).toBe(200)
    const docBody = (await docRes.json()) as { markdown: string; etag: string; doc: { type: string } }
    const etag = `"${docBody.etag}"`
    expect(docBody.etag).toBeTruthy()
    expect(docBody.markdown).toContain("Hello world.")
    expect(docBody.doc.type).toBe("doc")

    const notModifiedRes = await reqPage(`/${pageId}/doc`, {
      headers: makeHumanHeaders({ "If-None-Match": etag }),
    })
    expect(notModifiedRes.status).toBe(304)

    const conflictRes = await reqPage(`/${pageId}/doc`, {
      method: "PUT",
      headers: makeHumanHeaders({ "Content-Type": "application/json", "If-Match": '"wrong-etag"' }),
      body: JSON.stringify({ markdown: "Updated", ifMatch: "wrong-etag" }),
    })
    expect(conflictRes.status).toBe(409)

    const humanCoverForbidden = await reqPage(`/${pageId}/cover`, {
      method: "PUT",
      headers: makeHumanHeaders({ "Content-Type": "image/png" }),
      body: new Uint8Array([1, 2, 3, 4]),
    })
    expect(humanCoverForbidden.status).toBe(403)

    q.communityPage.getOwnedPage.mockResolvedValueOnce({ ...storedPage, type: "page" })
    mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
    const coverRejectRes = await reqPage(`/${pageId}/cover`, {
      method: "PUT",
      headers: makeBotHeaders({ "Content-Type": "image/png" }),
      body: new Uint8Array([1, 2, 3, 4]),
    })
    expect(coverRejectRes.status).toBe(415)

    q.communityPage.deleteOwnedPage.mockResolvedValue(true)
    const delRes = await reqPage(`/${pageId}`, { method: "DELETE", headers: makeHumanHeaders() })
    expect(delRes.status).toBe(200)
    await expect(delRes.json()).resolves.toEqual({ deleted: true })
  })

  it("validates timing-safe Bearer key on public-resolve and mints public viewer-token", async () => {
    const unauthorized = await reqPage("/public-resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...CONTRACT_HEADERS },
      body: JSON.stringify({ token: "a".repeat(32) }),
    })
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    await expect(unauthorized.json()).resolves.toEqual({ error: "Unauthorized", code: "unauthorized" })

    const shareToken = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
    q.communityPage.getPageByPublicShareToken.mockResolvedValue(makePageRecord({
      id: "page_pub_1",
      artifactId: "art_pub_1",
      archiveAttachmentId: "att_pub_1",
      publicShareToken: shareToken,
      type: "page",
      title: "Shared HTML",
    }))

    const resolveRes = await reqPage("/public-resolve", {
      method: "POST",
      headers: { Authorization: `Bearer ${PAGE_HOST_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ token: shareToken }),
    })
    expect(resolveRes.status).toBe(200)
    await expect(resolveRes.json()).resolves.toMatchObject({
      artifactId: "art_pub_1",
      title: "Shared HTML",
      type: "page",
    })

    const viewerTokenRes = await app.request(
      `https://alook.page/api/public/pages/${shareToken}/viewer-token`,
      { method: "POST" },
      env,
    )
    expect(viewerTokenRes.status).toBe(200)
    const viewerData = (await viewerTokenRes.json()) as { directUrl: string; title: string }
    expect(viewerData.directUrl).toMatch(/^https:\/\/alook\.page\//)
    expect(viewerData.title).toBe("Shared HTML")
  })

  it("rejects machine credentials fail-closed with 403 on pages routes", async () => {
    expect((await reqPage("/page_doc_1/doc", { method: "GET", headers: makeWtHeaders(CONTRACT_HEADERS) })).status).toBe(403)
    expect((await reqPage("/page_doc_1/doc", {
      method: "PUT",
      headers: makeWtHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ markdown: "# Blocked", ifMatch: "etag-1" }),
    })).status).toBe(403)
    expect((await reqPage("", {
      method: "POST",
      headers: makeWtHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ archiveAttachmentId: "att_human_dm_doc", type: "docs" }),
    })).status).toBe(403)
    expect((await reqPage("/page_doc_1/share", {
      method: "PATCH",
      headers: makeWtHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ publicAccess: true }),
    })).status).toBe(403)
    expect((await reqPage("/page_doc_1", { method: "DELETE", headers: makeWtHeaders() })).status).toBe(403)
  })

  it("supports slides read/write preserving theme.css, page-scoped asset upload/immutable read, and R2 cascade delete", async () => {
    const slidesPage = makePageRecord({
      id: "page_slides_1",
      artifactId: "sld_1",
      archiveAttachmentId: "att_slides_1",
      type: "slides",
      title: "Launch Deck",
      createdAt: "2026-12-16T05:00:00.000Z",
    })
    q.communityPage.getReadablePage.mockResolvedValue(slidesPage)
    q.communityPage.getReadableResource.mockResolvedValue(slidesPage)
    q.communityPage.getOwnedPage.mockResolvedValue(slidesPage)
    q.communityPage.deleteOwnedPage.mockResolvedValue({ id: slidesPage.id })

    await env.COMMUNITY_MEDIA.put("docs/page_slides_1/content.md", "<!-- theme: noir -->\n\n# Launch Deck")
    await env.COMMUNITY_MEDIA.put("pages/page_slides_1/theme.css", ":root { --slide-accent: #C84B31; }")

    const getRes = await reqPage("/page_slides_1/doc", { method: "GET", headers: makeHumanHeaders() })
    expect(getRes.status).toBe(200)
    const initial = (await getRes.json()) as { type: string; markdown: string; themeCss?: string; etag: string }
    expect(initial.type).toBe("slides")
    expect(initial.themeCss).toBe(":root { --slide-accent: #C84B31; }")

    // Human Markdown edit omitting themeCss MUST preserve existing theme.css
    const putPreserve = await reqPage("/page_slides_1/doc", {
      method: "PUT",
      headers: makeHumanHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ markdown: "<!-- theme: noir -->\n\n# Launch Deck\n\n---\n\n## Slide 2", ifMatch: initial.etag }),
    })
    expect(putPreserve.status).toBe(200)
    const preserved = (await putPreserve.json()) as { themeCss?: string; etag: string }
    expect(preserved.themeCss).toBe(":root { --slide-accent: #C84B31; }")

    // Reject non-image SVG upload (415)
    const badAsset = await reqPage("/page_slides_1/assets", {
      method: "POST",
      headers: makeHumanHeaders({ "Content-Type": "image/svg+xml" }),
      body: "<svg onload=alert(1)/>",
    })
    expect(badAsset.status).toBe(415)

    // Reject POST /:id/assets without contract header (400)
    const uploadWithoutHeader = await reqPage("/page_slides_1/assets", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "image/png" },
      body: PNG_1X1,
    })
    expect(uploadWithoutHeader.status).toBe(400)

    // Upload valid PNG asset
    const uploadAsset = await reqPage("/page_slides_1/assets", {
      method: "POST",
      headers: makeHumanHeaders({ "Content-Type": "image/png" }),
      body: PNG_1X1,
    })
    expect(uploadAsset.status).toBe(201)
    const assetJson = (await uploadAsset.json()) as { path: string; name: string; contentType: string; url: string }
    expect(assetJson.path).toMatch(/^\.\/assets\/[0-9a-f]{16}\.png$/)
    expect(assetJson.contentType).toBe("image/png")

    // Browser <img> GET & HEAD without X-Alook-Community-Contract header MUST succeed (200 + private, no-cache)
    const browserReadAsset = await app.request(
      `https://alook.ai${assetJson.url}?sourceMessageId=msg_1`,
      { method: "GET", headers: { Cookie: humanCookie() } },
      env,
    )
    expect(browserReadAsset.status).toBe(200)
    expect(browserReadAsset.headers.get("cache-control")).toBe("private, no-cache")
    expect(browserReadAsset.headers.get("content-type")).toBe("image/png")
    expect(browserReadAsset.headers.get("vary")).toContain("Authorization")
    expect(new Uint8Array(await browserReadAsset.arrayBuffer())).toEqual(new Uint8Array(PNG_1X1))

    const browserHeadAsset = await app.request(
      `https://alook.ai${assetJson.url}?sourceMessageId=msg_1`,
      { method: "HEAD", headers: { Cookie: humanCookie() } },
      env,
    )
    expect(browserHeadAsset.status).toBe(200)
    expect(browserHeadAsset.headers.get("content-type")).toBe("image/png")

    // Explicit wrong contract version on GET /:id/assets/:name MUST still return 400
    const wrongContractAsset = await app.request(
      `https://alook.ai${assetJson.url}`,
      { method: "GET", headers: { Cookie: humanCookie(), [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION - 1) } },
      env,
    )
    expect(wrongContractAsset.status).toBe(400)

    // Serve mutable bundle asset with private, no-cache + 304 on If-None-Match without downloading R2 body
    const assetEtag = browserReadAsset.headers.get("etag")!
    const r2GetSpy = vi.spyOn(env.COMMUNITY_MEDIA, "get")
    r2GetSpy.mockClear()
    const cachedAsset = await app.request(
      `https://alook.ai${assetJson.url}`,
      { method: "GET", headers: { Cookie: humanCookie(), "If-None-Match": assetEtag } },
      env,
    )
    expect(cachedAsset.status).toBe(304)
    expect(cachedAsset.headers.get("cache-control")).toBe("private, no-cache")
    expect(r2GetSpy).not.toHaveBeenCalled()

    // Mismatched If-None-Match passes conditional onlyIf header to R2 get and returns 200
    const mismatchedAsset = await app.request(
      `https://alook.ai${assetJson.url}`,
      { method: "GET", headers: { Cookie: humanCookie(), "If-None-Match": '"stale-etag"' } },
      env,
    )
    expect(mismatchedAsset.status).toBe(200)
    expect(r2GetSpy).toHaveBeenCalledWith(
      `pages/page_slides_1/assets/${assetJson.name}`,
      expect.objectContaining({ onlyIf: expect.any(Headers) }),
    )
    r2GetSpy.mockRestore()

    // B4: Oversized UTF-8 themeCss (> 64 KiB bytes, < 64K UTF-16 chars) rejected BEFORE mutating content.md
    const beforeMd = await (await env.COMMUNITY_MEDIA.get("docs/page_slides_1/content.md"))!.text()
    const oversizedUtf8Css = `:root{--x:"${"\u00e9".repeat(35_000)}"}`
    const badThemeRes = await reqPage("/page_slides_1/doc", {
      method: "PUT",
      headers: makeHumanHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ markdown: "# Should Not Persist", themeCss: oversizedUtf8Css, ifMatch: preserved.etag }),
    })
    expect(badThemeRes.status).toBe(400)
    expect(await (await env.COMMUNITY_MEDIA.get("docs/page_slides_1/content.md"))!.text()).toBe(beforeMd)

    // P2: 409 conflict snapshot includes themeCss (tested directly against pagesRoutes before contract-envelope wrapping)
    const reqDirectDoc = (init: RequestInit) => pagesRoutes.request("https://alook.ai/page_slides_1/doc", init, env)
    const conflictRes = await reqDirectDoc({
      method: "PUT",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: "# Stale", ifMatch: "wrong_etag" }),
    })
    expect(conflictRes.status).toBe(409)
    const conflictJson = (await conflictRes.json()) as { current?: { themeCss?: string } }
    expect(conflictJson.current?.themeCss).toBe(":root { --slide-accent: #C84B31; }")

    // B4: Clearing themeCss with unchanged Markdown invalidates composite HTTP ETag (no stale 304)
    const beforeClearGet = await reqDirectDoc({ method: "GET", headers: { Cookie: humanCookie() } })
    const compositeBeforeClear = beforeClearGet.headers.get("etag")!
    expect(compositeBeforeClear).toContain(":")
    const cachedBeforeClear = await reqDirectDoc({
      method: "GET",
      headers: { Cookie: humanCookie(), "If-None-Match": compositeBeforeClear },
    })
    expect(cachedBeforeClear.status).toBe(304)
    const clearedRes = await reqDirectDoc({
      method: "PUT",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: beforeMd, themeCss: null, ifMatch: preserved.etag }),
    })
    expect(clearedRes.status).toBe(200)
    expect(clearedRes.headers.get("etag")).not.toBe(compositeBeforeClear)
    const afterClearGet = await reqDirectDoc({
      method: "GET",
      headers: { Cookie: humanCookie(), "If-None-Match": compositeBeforeClear },
    })
    expect(afterClearGet.status).toBe(200)
    expect(((await afterClearGet.json()) as { themeCss?: string }).themeCss).toBeUndefined()

    // B2: Reject asset upload/read on type:"docs" pages to prevent R2 orphans
    q.communityPage.getReadableResource.mockResolvedValueOnce({ ...slidesPage, id: "page_doc_only", type: "docs" })
    const docAssetUpload = await reqPage("/page_doc_only/assets", {
      method: "POST",
      headers: makeHumanHeaders({ "Content-Type": "image/png" }),
      body: PNG_1X1,
    })
    expect(docAssetUpload.status).toBe(400)
    q.communityPage.getReadableResource.mockResolvedValueOnce({ ...slidesPage, id: "page_doc_only", type: "docs" })
    const docAssetGet = await reqPage(`/page_doc_only/assets/${assetJson.name}`, {
      method: "GET",
      headers: makeHumanHeaders(),
    })
    expect(docAssetGet.status).toBe(404)

    // Reject readonly asset upload (403)
    q.communityPage.getReadableResource.mockResolvedValueOnce({ ...slidesPage, ownerUserId: "other_owner" })
    q.communityPage.listReadablePageChannels.mockResolvedValueOnce([])
    const roAssetUpload = await reqPage("/page_slides_1/assets", {
      method: "POST",
      headers: makeHumanHeaders({ "Content-Type": "image/png" }),
      body: PNG_1X1,
    })
    expect(roAssetUpload.status).toBe(403)

    // Reject path traversal asset name
    const badName = await reqPage("/page_slides_1/assets/..evil.png", {
      method: "GET",
      headers: makeHumanHeaders(),
    })
    expect(badName.status).toBe(400)

    // Slides support 16:10 covers via PUT/GET /:id/cover (with non-member 404), while Docs still reject covers
    mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
    const coverOnSlides = await reqPage("/page_slides_1/cover", {
      method: "PUT",
      headers: makeBotHeaders({ "Content-Type": "image/png" }),
      body: PNG_1X1,
    })
    expect(coverOnSlides.status).toBe(200)
    await expect(coverOnSlides.json()).resolves.toMatchObject({ id: "page_slides_1" })
    expect(await env.COMMUNITY_MEDIA.get("page-covers/page_slides_1")).not.toBeNull()

    const slidesCoverGet = await reqPage("/page_slides_1/cover?sourceMessageId=msg_slides_1", {
      method: "GET",
      headers: { Cookie: humanCookie() },
    })
    expect(slidesCoverGet.status).toBe(200)
    expect(slidesCoverGet.headers.get("content-type")).toBe("image/png")
    expect(slidesCoverGet.headers.get("cache-control")).toBe("private, no-cache")
    expect(slidesCoverGet.headers.get("cache-control")).not.toContain("immutable")
    const coverEtag = slidesCoverGet.headers.get("etag")!
    expect(new Uint8Array(await slidesCoverGet.arrayBuffer())).toEqual(new Uint8Array(PNG_1X1))

    // Matching If-None-Match on mutable cover returns 304 without downloading R2 body and stays non-immutable
    const coverGetSpy = vi.spyOn(env.COMMUNITY_MEDIA, "get")
    coverGetSpy.mockClear()
    const coverNotMod = await reqPage("/page_slides_1/cover?sourceMessageId=msg_slides_1", {
      method: "GET",
      headers: { Cookie: humanCookie(), "If-None-Match": coverEtag },
    })
    expect(coverNotMod.status).toBe(304)
    expect(coverNotMod.headers.get("cache-control")).toBe("private, no-cache")
    expect(coverNotMod.headers.get("cache-control")).not.toContain("immutable")
    expect(coverGetSpy).not.toHaveBeenCalled()

    // Mismatched If-None-Match on cover passes conditional onlyIf header to R2 get and returns 200
    const coverMismatch = await reqPage("/page_slides_1/cover?sourceMessageId=msg_slides_1", {
      method: "GET",
      headers: { Cookie: humanCookie(), "If-None-Match": '"stale-cover-etag"' },
    })
    expect(coverMismatch.status).toBe(200)
    expect(coverGetSpy).toHaveBeenCalledWith(
      "page-covers/page_slides_1",
      expect.objectContaining({ onlyIf: expect.any(Headers) }),
    )
    coverGetSpy.mockRestore()

    // Native R2 conditional onlyIf bodyless response (when head misses or is absent) returns 304 without body download
    const bodylessEnv = {
      ...env,
      COMMUNITY_MEDIA: {
        get: vi.fn(async () => ({
          httpEtag: '"r2-native-etag"',
          httpMetadata: { contentType: "image/png" },
        })),
      } as unknown as R2Bucket,
    }
    const native304 = await reqPage(
      "/page_slides_1/cover?sourceMessageId=msg_slides_1",
      { method: "GET", headers: { Cookie: humanCookie(), "If-None-Match": '"r2-native-etag"' } },
      bodylessEnv,
    )
    expect(native304.status).toBe(304)
    expect(native304.headers.get("cache-control")).toBe("private, no-cache")

    // Non-member cannot read Slides cover (404)
    q.communityPage.getReadablePage.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const nonMemberSlidesCover = await reqPage("/page_slides_1/cover?sourceMessageId=msg_slides_1", {
      method: "GET",
      headers: { Cookie: humanCookie() },
    })
    expect(nonMemberSlidesCover.status).toBe(404)

    // Docs still reject PUT /:id/cover (400) and return 404 on GET /:id/cover
    mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
    q.communityPage.getOwnedPage.mockResolvedValueOnce({ ...slidesPage, id: "page_doc_only", type: "docs" })
    const coverOnDocs = await reqPage("/page_doc_only/cover", {
      method: "PUT",
      headers: makeBotHeaders({ "Content-Type": "image/png" }),
      body: PNG_1X1,
    })
    expect(coverOnDocs.status).toBe(400)
    await env.COMMUNITY_MEDIA.put("page-covers/page_doc_only", PNG_1X1)
    q.communityPage.getReadablePage.mockResolvedValueOnce({ ...slidesPage, id: "page_doc_only", type: "docs" })
    const docsCoverGet = await reqPage("/page_doc_only/cover?sourceMessageId=msg_doc_1", {
      method: "GET",
      headers: { Cookie: humanCookie() },
    })
    expect(docsCoverGet.status).toBe(404)

    // Cascade delete removes content.md, theme.css, assets/*, and Slides cover
    const delRes = await reqPage("/page_slides_1", { method: "DELETE", headers: makeHumanHeaders() })
    expect(delRes.status).toBe(200)
    expect(await env.COMMUNITY_MEDIA.get("docs/page_slides_1/content.md")).toBeNull()
    expect(await env.COMMUNITY_MEDIA.get("pages/page_slides_1/theme.css")).toBeNull()
    expect(await env.COMMUNITY_MEDIA.get(`pages/page_slides_1/assets/${assetJson.name}`)).toBeNull()
    expect(await env.COMMUNITY_MEDIA.get("page-covers/page_slides_1")).toBeNull()
  })

  it("updates static HTML Pages in place via PUT /api/community/pages/:id while enforcing auth, type, ownership, and payload checks", async () => {
    const botJsonHeaders = makeBotHeaders({ "Content-Type": "application/json" })

    // 1. Human actor rejected with 403 BEFORE body parsing.
    const humanRes = await reqPage("/page_html_1", {
      method: "PUT",
      headers: makeHumanHeaders({ "Content-Type": "application/json" }),
      body: "{not-json",
    })
    expect(humanRes.status).toBe(403)

    // 2. Bot actor with invalid payload -> 400.
    mockResolveBotActor.mockResolvedValue(makeBotActor())
    const badBody = await reqPage("/page_html_1", {
      method: "PUT",
      headers: botJsonHeaders,
      body: JSON.stringify({ archiveAttachmentId: "att_v2", extra: true }),
    })
    expect(badBody.status).toBe(400)

    // 3. Missing / cross-owner page -> 404.
    q.communityPage.getOwnedPage.mockResolvedValueOnce(null)
    const missing = await reqPage("/page_other", {
      method: "PUT",
      headers: botJsonHeaders,
      body: JSON.stringify({ archiveAttachmentId: "att_v2" }),
    })
    expect(missing.status).toBe(404)

    // 4. Non-static page (docs) -> 400.
    q.communityPage.getOwnedPage.mockResolvedValueOnce(makePageRecord({ artifactId: "doc_1", title: "Doc" }))
    const wrongType = await reqPage("/page_doc_1", {
      method: "PUT",
      headers: botJsonHeaders,
      body: JSON.stringify({ archiveAttachmentId: "att_v2" }),
    })
    expect(wrongType.status).toBe(400)

    // 5. Happy path: updates static HTML Page in place preserving page_id and returning updated embed.
    const htmlPage = makePageRecord({
      id: "page_html_1",
      artifactId: "art_html123456",
      archiveAttachmentId: "att_v1",
      publicShareToken: "P".repeat(43),
      type: "page",
      title: "Old Title",
    })
    q.communityPage.getOwnedPage.mockResolvedValueOnce(htmlPage)
    q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce({
      id: "att_v2",
      r2Key: "att/v2.zip",
      filename: "page.zip",
      contentType: "application/zip",
      size: 64,
      uploadScope: "bot",
    })
    await env.COMMUNITY_MEDIA.put("att/v2.zip", new Uint8Array([0x50, 0x4b, 0x05, 0x06]))
    q.communityPage.updateOwnedStaticPage.mockResolvedValueOnce({
      ...htmlPage,
      archiveAttachmentId: "att_v2",
      title: "Refreshed Title",
    })
    const hostFetch = vi.fn(async (req: Request) => {
      const path = new URL(req.url).pathname
      if (req.method === "POST" && path === `/alook/import/${htmlPage.artifactId}`) {
        return Response.json({
          artifactId: htmlPage.artifactId,
          type: "page",
          title: "Refreshed Title",
          ver: "dddd44445555",
          fileCount: 2,
          previousVer: "aaaa11112222",
        })
      }
      if (req.method === "PUT" && path === `/alook/resources/${htmlPage.artifactId}/manifest`) {
        return Response.json({ artifactId: htmlPage.artifactId, type: "page", title: "Refreshed Title", ver: "dddd44445555" })
      }
      return Response.json({ error: "unexpected" }, { status: 500 })
    })
    env.ALOOK_PAGE_HOST = { fetch: hostFetch } as unknown as ApiEnv["ALOOK_PAGE_HOST"]

    const okRes = await reqPage("/page_html_1", {
      method: "PUT",
      headers: botJsonHeaders,
      body: JSON.stringify({ archiveAttachmentId: "att_v2", title: "Refreshed Title" }),
    })
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({
      kind: "alook_page",
      id: "page_html_1",
      type: "page",
      title: "Refreshed Title",
    })
  })

  it("clears D1 first, forwards tokenHash, rolls back D1 on 503 invalidation failure, and omits clipboard-read", async () => {
    expect(OPEN_ARTIFACT_FRAME_ALLOW).not.toContain("clipboard-read")

    const callOrder: string[] = []
    const capturedBodies: Array<{ tokenHash?: string }> = []
    env.ALOOK_PAGE_HOST = {
      fetch: vi.fn(async (req: Request) => {
        callOrder.push("invalidate")
        capturedBodies.push((await req.json()) as { tokenHash?: string })
        return new Response("storage error", { status: 503 })
      }),
    } as unknown as ApiEnv["ALOOK_PAGE_HOST"]
    const prevToken = "existing_secret_token_0123456789abcdef"
    q.communityPage.getOwnedPage.mockResolvedValueOnce({ id: "page_1", artifactId: "art_html12345678", type: "page", publicShareToken: prevToken })
    q.communityPage.setPagePublicShareToken.mockImplementation(async (_db, _pageId, _owner, token: string | null) => {
      callOrder.push(`d1:${token === null ? "clear" : "restore"}`)
      return { id: "page_1", artifactId: "art_html12345678", publicShareToken: token }
    })

    const res = await reqPage("/page_1/share", {
      method: "PATCH",
      headers: makeHumanHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ publicAccess: false }),
    })

    expect(res.status).toBe(503)
    expect(callOrder).toEqual(["d1:clear", "invalidate", "d1:restore"])
    expect(capturedBodies[0]?.tokenHash).toMatch(/^[0-9a-f]{24}$/)
    expect(q.communityPage.setPagePublicShareToken).toHaveBeenLastCalledWith(expect.anything(), "page_1", "owner_1", prevToken)
  })

  it("emits page.upload operation event with ownerUserId on bot POST /api/community/pages (ok and error branches)", async () => {
    const writeDataPoint = vi.fn()
    const analyticsEnv = { ...env, ANALYTICS: { writeDataPoint } } as unknown as ApiEnv
    mockResolveBotActor.mockResolvedValueOnce(makeBotActor("owner_opted_out"))
    q.communityPage.getReadableResource.mockResolvedValueOnce({ id: "page_existing", type: "page", title: "Demo" })
    const res = await reqPage("", {
      method: "POST",
      headers: makeBotHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ archiveAttachmentId: "att_demo" }),
    }, analyticsEnv)
    expect(res.status).toBe(201)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: ["operation", "page.upload", "owner_opted_out", "api", "server", expect.any(String), "page", "page_upload", "ok", "", ""],
    }))

    writeDataPoint.mockClear()
    mockResolveBotActor.mockResolvedValueOnce(makeBotActor("owner_opted_out"))
    q.communityPage.getReadableResource.mockResolvedValueOnce(null)
    q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce(null)
    const errRes = await reqPage("", {
      method: "POST",
      headers: makeBotHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ archiveAttachmentId: "att_missing" }),
    }, analyticsEnv)
    expect(errRes.status).toBe(403)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: ["operation", "page.upload", "owner_opted_out", "api", "server", expect.any(String), "page", "page_upload", "error", "attachment_forward_forbidden", ""],
    }))
  })

  it("honors loopback X-Forwarded-Host for self-hosted public share URLs while prod ignores it", async () => {
    const shareToken = "share_tok_0123456789abcdef0123456789abcde"
    const forwardedHeaders = makeHumanHeaders({
      "X-Forwarded-Host": "localhost:15210",
      "X-Forwarded-Proto": "https",
    })
    q.communityPage.getOwnedPage.mockResolvedValueOnce({ id: "page_1", artifactId: "art_1", type: "doc", publicShareToken: shareToken })
    const selfRes = await app.request(
      "http://localhost:15214/api/community/pages/page_1/share",
      { headers: forwardedHeaders },
      { ...env, ALOOK_PUBLIC_SHARE_ORIGIN: "" } as unknown as ApiEnv,
    )
    expect(selfRes.status).toBe(200)
    await expect(selfRes.json()).resolves.toEqual({
      canManage: true,
      publicAccess: true,
      shareUrl: `http://localhost:15210/p/${shareToken}`,
      writers: [],
    })

    q.communityPage.getOwnedPage.mockResolvedValueOnce({ id: "page_1", artifactId: "art_1", type: "doc", publicShareToken: shareToken })
    const prodRes = await reqPage("/page_1/share", { headers: forwardedHeaders }, { ...env, ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page" } as unknown as ApiEnv)
    expect(prodRes.status).toBe(200)
    await expect(prodRes.json()).resolves.toEqual({
      canManage: true,
      publicAccess: true,
      shareUrl: `https://alook.page/${shareToken}`,
      writers: [],
    })
  })

  it("enforces pre-body rate limit (429) and per-page asset cap (409) on POST /api/community/pages/:id/assets while allowing idempotent re-uploads", async () => {
    const pageId = "page_slides_cap"
    q.communityPage.getReadableResource.mockResolvedValue(makePageRecord({
      id: pageId,
      artifactId: "art_slides_cap",
      archiveAttachmentId: "att_slides_cap",
      type: "slides",
      title: "Deck",
    }))
    const png2 = Buffer.concat([PNG_1X1, Buffer.from([0x00])])
    const postAsset = (body: Uint8Array, headers: Record<string, string> = makeHumanHeaders()) =>
      reqPage(`/${pageId}/assets`, { method: "POST", headers: { ...headers, "Content-Type": "image/png" }, body })

    let bodyPulls = 0
    const unconsumedBody = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          bodyPulls += 1
          controller.enqueue(PNG_1X1)
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const headSpy = vi.spyOn(env.COMMUNITY_MEDIA, "head")
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 23 })
    const rlRes = await app.request(
      new Request(`https://alook.ai/api/community/pages/${pageId}/assets`, {
        method: "POST",
        headers: makeHumanHeaders({ "Content-Type": "image/png" }),
        body: unconsumedBody,
        duplex: "half",
      } as RequestInit),
      undefined,
      env,
    )
    expect(rlRes.status).toBe(429)
    expect(rlRes.headers.get("Retry-After")).toBe("23")
    expect(mockCheckRateLimit).toHaveBeenCalledWith(env, "community:upload", "owner_1")
    expect(bodyPulls).toBe(0)
    expect(headSpy).not.toHaveBeenCalled()
    expect(q.communityPage.getReadableResource).not.toHaveBeenCalled()

    const firstRes = await postAsset(PNG_1X1)
    expect(firstRes.status).toBe(201)
    const firstJson = (await firstRes.json()) as { name: string }

    // Idempotent re-upload of an existing asset skips R2 list/put write amplification when within rate limit
    const putSpy = vi.spyOn(env.COMMUNITY_MEDIA, "put")
    putSpy.mockClear()
    expect((await postAsset(PNG_1X1)).status).toBe(201)
    expect(putSpy).not.toHaveBeenCalled()
    mockCheckRateLimit.mockReset()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })

    // 200 referenced assets in the current Slides markdown enforce 409 PAGE_ASSET_LIMIT_REACHED
    const referencedNames = [firstJson.name]
    for (let i = 0; i < 199; i++) {
      const name = `existing_${i}.png`
      referencedNames.push(name)
      await env.COMMUNITY_MEDIA.put(`pages/${pageId}/assets/${name}`, PNG_1X1)
    }
    await env.COMMUNITY_MEDIA.put(
      `docs/${pageId}/content.md`,
      referencedNames.map((n) => `![](${`./assets/${n}`})`).join("\n"),
      { httpMetadata: { contentType: "text/markdown; charset=utf-8" } },
    )

    const capRes = await postAsset(png2)
    expect(capRes.status).toBe(409)
    await expect(capRes.json()).resolves.toMatchObject({
      error: { message: "Page reached maximum asset limit" },
    })

    mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
    const botCapRes = await postAsset(png2, { Authorization: "Bearer crk_bot_tok" })
    expect(botCapRes.status).toBe(409)
    await expect(botCapRes.json()).resolves.toMatchObject({
      code: "PAGE_ASSET_LIMIT_REACHED",
      limit: 200,
    })

    // Dropping old images from Slides markdown lets cap-hit orphan GC reclaim space so iteration never bricks
    await env.COMMUNITY_MEDIA.put(
      `docs/${pageId}/content.md`,
      `![](./assets/${firstJson.name})\n`,
      { httpMetadata: { contentType: "text/markdown; charset=utf-8" } },
    )
    expect((await postAsset(png2)).status).toBe(201)
    expect(await env.COMMUNITY_MEDIA.head(`pages/${pageId}/assets/existing_0.png`)).toBeNull()
    expect(await env.COMMUNITY_MEDIA.head(`pages/${pageId}/assets/${firstJson.name}`)).not.toBeNull()
  })

  it("rate-limits all page mutation/upload/share/viewer-token routes (POST /, PUT /:id, DELETE /:id, PUT /:id/doc, PUT /:id/cover, PATCH /:id/share, POST /:id/viewer-token) before reading body or touching DB/R2", async () => {
    const botActor = makeBotActor()
    const humanHeaders = makeHumanHeaders({ "Content-Type": "application/json" })
    const botHeaders = { Authorization: "Bearer crk_bot_rl", "Content-Type": "application/json" }
    const makeTrackedStream = () => {
      let pulls = 0
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls += 1
            controller.enqueue(new TextEncoder().encode("{}"))
            controller.close()
          },
        },
        { highWaterMark: 0 },
      )
      return { stream, getPulls: () => pulls }
    }

    const cases: Array<{ method: string; path: string; bot?: boolean; policy: string }> = [
      { method: "POST", path: "/api/community/pages", bot: true, policy: "community:upload" },
      { method: "PUT", path: "/api/community/pages/page_1", bot: true, policy: "community:upload" },
      { method: "DELETE", path: "/api/community/pages/page_1", policy: "community:pageStateWrite" },
      { method: "PUT", path: "/api/community/pages/page_1/doc", policy: "community:pageStateWrite" },
      { method: "PUT", path: "/api/community/pages/page_1/cover", bot: true, policy: "community:upload" },
      { method: "PATCH", path: "/api/community/pages/page_1/share", policy: "community:pageStateWrite" },
      { method: "POST", path: "/api/community/pages/page_1/viewer-token", policy: "community:pageOpen" },
    ]

    for (const tc of cases) {
      vi.clearAllMocks()
      q.session.getSessionWithUserByToken.mockResolvedValue(
        makeHumanSession({ userId: "owner_1", email: "owner@example.test" }),
      )
      if (tc.bot) mockResolveBotActor.mockResolvedValueOnce(botActor)
      mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 11 })
      const tracked = makeTrackedStream()
      const init: RequestInit = tc.method === "DELETE"
        ? { method: tc.method, headers: tc.bot ? botHeaders : humanHeaders }
        : ({
            method: tc.method,
            headers: tc.bot ? botHeaders : humanHeaders,
            body: tracked.stream,
            duplex: "half",
          } as RequestInit)
      const res = await app.request(new Request(`https://alook.ai${tc.path}`, init), undefined, env)
      expect(res.status, `${tc.method} ${tc.path}`).toBe(429)
      expect(res.headers.get("Retry-After")).toBe("11")
      expect(mockCheckRateLimit).toHaveBeenCalledWith(env, tc.policy, "owner_1")
      expect(tracked.getPulls(), `${tc.method} ${tc.path} body not read`).toBe(0)
      expect(q.communityPage.getOwnedPage).not.toHaveBeenCalled()
      expect(q.communityPage.getReadableResource).not.toHaveBeenCalled()
    }
  })

  it("overlaps viewer-token direct-open RPC with creator-bot reads and runs linked+owned page lookups concurrently", async () => {
    const storedPage = makePageRecord({
      id: "page_overlap_1",
      artifactId: "art_overlap_1",
      archiveAttachmentId: "att_overlap_1",
      type: "page",
      title: "Overlap Test",
    })
    const order: string[] = []
    let releaseReadable!: () => void
    let releaseHost!: () => void
    q.communityPage.getReadablePage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          order.push("readable:start")
          releaseReadable = () => resolve(null)
        }),
    )
    q.communityPage.getOwnedPage.mockImplementationOnce(async () => {
      order.push("owned:start")
      releaseReadable()
      return storedPage
    })
    q.user.getUsersByIdsInternal.mockImplementationOnce(async () => {
      order.push("creatorBot:start")
      releaseHost()
      return [{ id: "bot_1", name: "PageBot", isBot: true, deletedAt: null, ownerUserId: "owner_1" }]
    })
    ;(env.ALOOK_PAGE_HOST!.fetch as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          order.push("pageHost:start")
          releaseHost = () =>
            resolve(
              Response.json({
                directUrl: "https://alook.page/direct/overlap-token",
                contentOrigin: "https://alook.page",
              }),
            )
        }),
    )

    const res = await reqPage("/page_overlap_1/viewer-token", {
      method: "POST",
      headers: makeHumanHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      directUrl: "https://alook.page/direct/overlap-token",
      canManageShare: true,
      canWrite: true,
      canSend: true,
      botName: "PageBot",
    })
    expect(order.indexOf("owned:start")).toBeGreaterThanOrEqual(0)
    expect(order.indexOf("pageHost:start")).toBeGreaterThanOrEqual(0)
    expect(order.indexOf("creatorBot:start")).toBeGreaterThanOrEqual(0)
  })

  it("creates and updates dashboard pages with KPI excerpt, CAS, and no markdown AST", async () => {
    const dashJson = JSON.stringify({
      datasets: {
        rev: { columns: [{ key: "m", label: "M" }, { key: "v", label: "MRR", type: "currency" }], rows: [["Feb", 12500]] },
      },
      widgets: [{ id: "k1", type: "metric", title: "MRR", dataset: "rev", value: "v" }],
    })
    await env.COMMUNITY_MEDIA.put("att/dash.json", dashJson, { httpMetadata: { contentType: "application/json" } })
    mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
    q.communityPage.getReadableResource.mockResolvedValueOnce(null)
    q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce({
      id: "att_d1", r2Key: "att/dash.json", filename: "pulse.json", contentType: "application/json",
      size: Buffer.byteLength(dashJson), uploadScope: "bot",
    })
    q.productPlan.getPageCapacitySummary.mockResolvedValueOnce({ ownedCount: 0, limit: 20 })
    q.communityPage.createPage.mockImplementationOnce(async (_db: unknown, row: unknown) => row)

    const createRes = await reqPage("", {
      method: "POST", headers: makeBotHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ archiveAttachmentId: "att_d1", type: "dashboard", title: "KPI Pulse" }),
    })
    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as { id: string; type: string; excerpt?: string }
    expect(created.type).toBe("dashboard")
    expect(created.excerpt).toContain("MRR:")

    q.communityPage.getReadableResource.mockResolvedValue(makePageRecord({ id: created.id, type: "dashboard", title: "KPI Pulse" }))
    const readBody = (await (await reqPage(`/${created.id}/doc`, { headers: makeHumanHeaders() })).json()) as {
      type: string; etag: string; canEdit: boolean; doc?: unknown
    }
    expect(readBody).toMatchObject({ type: "dashboard", canEdit: true })
    expect(readBody.doc).toBeUndefined()
    const putDoc = (body: Record<string, unknown>) => reqPage(`/${created.id}/doc`, {
      method: "PUT", headers: makeHumanHeaders({ "Content-Type": "application/json" }), body: JSON.stringify(body),
    })
    expect((await putDoc({ markdown: "{bad", ifMatch: readBody.etag })).status).toBe(400)
    expect((await putDoc({ markdown: dashJson, ifMatch: readBody.etag })).status).toBe(200)
  })

  it("serves dashboard GET /:id/doc with single-op cold read, composite ETag 304, title invalidation, and viewer read-only", async () => {
    const dashJson = JSON.stringify({
      datasets: { rev: { columns: [{ key: "v", label: "MRR", type: "currency" }], rows: [[12500]] } },
      widgets: [{ id: "k1", type: "metric", dataset: "rev", value: "v" }],
    })
    await env.COMMUNITY_MEDIA.put("docs/page_dash_etag/content.md", dashJson, { httpMetadata: { contentType: "application/json" } })
    q.communityPage.getReadableResource.mockResolvedValue(makePageRecord({ id: "page_dash_etag", type: "dashboard", title: "KPI Pulse" }))
    const headSpy = vi.spyOn(env.COMMUNITY_MEDIA, "head")
    const getSpy = vi.spyOn(env.COMMUNITY_MEDIA, "get")
    headSpy.mockClear()
    getSpy.mockClear()

    const readRes = await reqPage("/page_dash_etag/doc", { headers: makeHumanHeaders() })
    expect(readRes.status).toBe(200)
    expect(headSpy).toHaveBeenCalledTimes(0)
    const { etag } = (await readRes.json()) as { etag: string }
    expect(etag).toContain(":")

    const notMod = await reqPage("/page_dash_etag/doc", { headers: makeHumanHeaders({ "If-None-Match": `"${etag}"` }) })
    expect(notMod.status).toBe(304)
    expect(getSpy).toHaveBeenCalledTimes(1)

    q.communityPage.getReadableResource.mockResolvedValue(makePageRecord({ id: "page_dash_etag", type: "dashboard", title: "Renamed" }))
    const renamed = await reqPage("/page_dash_etag/doc", { headers: makeHumanHeaders({ "If-None-Match": `"${etag}"` }) })
    expect(renamed.status).toBe(200)
    expect(((await renamed.json()) as { etag: string }).etag).not.toBe(etag)

    q.session.getSessionWithUserByToken.mockResolvedValueOnce(makeHumanSession({ userId: "viewer_2", email: "v2@example.test" }))
    q.communityPage.listReadablePageChannels.mockResolvedValueOnce([])
    const viewerRead = await reqPage("/page_dash_etag/doc", { headers: makeHumanHeaders() })
    expect(viewerRead.status).toBe(200)
    expect(((await viewerRead.json()) as { canEdit: boolean }).canEdit).toBe(false)
  })

  it("rejects cover, asset, and themeCss mutations on dashboard pages", async () => {
    const dashPage = makePageRecord({ id: "page_dash_guard", type: "dashboard", title: "Dash" })
    q.communityPage.getOwnedPage.mockResolvedValue(dashPage)
    q.communityPage.getReadablePage.mockResolvedValue(dashPage)
    q.communityPage.getReadableResource.mockResolvedValue(dashPage)
    mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
    expect((await reqPage("/page_dash_guard/cover", { headers: makeHumanHeaders() })).status).toBe(404)
    const imgInit = (method: "PUT" | "POST", headers: Record<string, string>) =>
      ({ method, headers: { ...headers, "Content-Type": "image/png" }, body: PNG_1X1 })
    expect((await reqPage("/page_dash_guard/cover", imgInit("PUT", makeBotHeaders()))).status).toBe(400)
    expect((await reqPage("/page_dash_guard/assets", imgInit("POST", makeHumanHeaders()))).status).toBe(400)
    const themePut = await reqPage("/page_dash_guard/doc", {
      method: "PUT", headers: makeHumanHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ markdown: "{}", ifMatch: "v1", themeCss: "body{}" }),
    })
    expect(themePut.status).toBe(400)
  })

  it("returns 409 with composite dashboard etag on empty or suffix-only ifMatch", async () => {
    const dashPage = makePageRecord({ id: "page_dash_cas", type: "dashboard", title: "Dash" })
    const valid = JSON.stringify({
      datasets: { rev: { columns: [{ key: "m", label: "M", type: "number" }], rows: [[1]] } },
      widgets: [{ id: "k1", type: "metric", dataset: "rev", value: "m" }],
    })
    q.communityPage.getReadableResource.mockResolvedValue(dashPage)
    await env.COMMUNITY_MEDIA.put("docs/page_dash_cas/content.md", valid, { customMetadata: { title: "Dash" } })
    for (const badMatch of ['""', buildBundleCompositeEtag("", { title: "Dash" })]) {
      const res = await pagesRoutes.request("https://alook.ai/page_dash_cas/doc", {
        method: "PUT", headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: valid, ifMatch: badMatch }),
      }, env)
      expect(res.status).toBe(409)
      expect(((await res.json()) as { current?: { etag: string } }).current?.etag).toContain(":")
    }
  })

  it("allows authorized bots on GET /:id/cover and blocks unauthorized, machine, and delegated callers", async () => {
    const slidesPage = makePageRecord({ id: "page_cov_bot", type: "slides", title: "Bot Deck" })
    await env.COMMUNITY_MEDIA.put("page-covers/page_cov_bot", PNG_1X1, {
      httpMetadata: { contentType: "image/png" },
      customMetadata: { sha256: "abc123" },
    })

    // 1. Authorized household bot reads cover without sourceMessageId -> 200 + PNG bytes
    mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
    q.communityPage.getReadableResource.mockResolvedValueOnce(slidesPage)
    const botOk = await reqPage("/page_cov_bot/cover", { headers: { Authorization: "Bearer crk_bot_tok" } })
    expect(botOk.status).toBe(200)
    expect(botOk.headers.get("content-type")).toBe("image/png")
    expect(botOk.headers.get("vary")).toContain("Authorization")
    expect(new Uint8Array(await botOk.arrayBuffer())).toEqual(new Uint8Array(PNG_1X1))

    // 2. Authorized bot with sourceMessageId reads cover -> 200
    mockResolveBotActor.mockResolvedValueOnce(makeBotActor("other_owner"))
    q.communityPage.getReadablePage.mockResolvedValueOnce(slidesPage)
    const botReadable = await reqPage("/page_cov_bot/cover?sourceMessageId=msg_1", {
      headers: { Authorization: "Bearer crk_bot_tok" },
    })
    expect(botReadable.status).toBe(200)

    // 3. Authorized bot when cover is absent in R2 -> 404
    mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
    q.communityPage.getReadableResource.mockResolvedValueOnce(makePageRecord({ id: "page_no_cov", type: "page" }))
    const noCover = await reqPage("/page_no_cov/cover", { headers: { Authorization: "Bearer crk_bot_tok" } })
    expect(noCover.status).toBe(404)

    // 4. Unauthorized bot (getReadableResource returns null on replica + primary) -> 404 (no leak)
    mockResolveBotActor.mockResolvedValueOnce(makeBotActor("outsider_owner"))
    q.communityPage.getReadableResource.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const unauthBot = await reqPage("/page_cov_bot/cover", { headers: { Authorization: "Bearer crk_bot_tok" } })
    expect(unauthBot.status).toBe(404)

    // 5. Machine token and delegated human -> 403
    expect((await reqPage("/page_cov_bot/cover", { headers: makeWtHeaders() })).status).toBe(403)
    expect((await reqPage("/page_cov_bot/cover", {
      headers: makeHumanHeaders({ "X-Alook-Bot-Id": "bot_1" }),
    })).status).toBe(403)
  })

  it("rolls back publicShareToken and returns 503 when syncPageHostPublicShare fails on PATCH /:id/share", async () => {
    const existing = makePageRecord({ id: "page_sync_fail", type: "page", publicShareToken: "old_tok_123" })
    const next = { ...existing, publicShareToken: "new_tok_456" }
    q.communityPage.getOwnedPage.mockResolvedValueOnce(existing)
    q.communityPage.setPagePublicShareToken.mockResolvedValueOnce(next).mockResolvedValueOnce(existing)
    const failEnv = {
      ...env,
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_PAGE_SERVICE_KEY: "test-page-host-service-key-32bytes-minimum-ok",
      ALOOK_PAGE_HOST: { fetch: async () => new Response("down", { status: 503 }) },
    }
    const res = await pagesRoutes.request("https://alook.ai/page_sync_fail/share", {
      method: "PATCH",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ publicAccess: true }),
    }, failEnv)
    expect(res.status).toBe(503)
    expect(q.communityPage.setPagePublicShareToken).toHaveBeenLastCalledWith(
      expect.anything(), "page_sync_fail", "owner_1", "old_tok_123",
    )
  })

  it("supports type: 'game' on POST /, PUT /:id, cover GET/PUT, and direct-open viewer-token", async () => {
    const zipBytes = new TextEncoder().encode("PK")
    await env.COMMUNITY_MEDIA.put("att/game.zip", zipBytes)
    mockResolveBotActor.mockResolvedValue(makeBotActor())
    q.communityPage.getReadableResource.mockResolvedValueOnce(null)
    q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce({
      id: "att_game_1", r2Key: "att/game.zip", filename: "game.zip",
      contentType: "application/zip", size: zipBytes.byteLength, uploadScope: "bot",
    })
    q.productPlan.getPageCapacitySummary.mockResolvedValueOnce({ ownedCount: 0, limit: 10 })
    q.communityPage.createPage.mockImplementationOnce(async (_db: unknown, data: Record<string, unknown>) => data)
    const gameEnv = {
      ...env,
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_PAGE_SERVICE_KEY: "test-page-host-service-key-32bytes-minimum-ok",
      ALOOK_PAGE_HOST: {
        fetch: async (req: Request) => {
          const url = new URL(req.url)
          const aid = url.pathname.split("/").at(-1)!
          if (url.pathname.startsWith("/alook/import/")) {
            return Response.json({
              artifactId: aid, type: req.headers.get("x-alook-type") ?? "page",
              title: "Arcade", ver: "abcd1234", fileCount: 1,
            })
          }
          if (url.pathname.startsWith("/alook/direct-open/")) {
            return Response.json({
              directUrl: `https://${aid.replace("_", "-")}.alook.page/_p/abcd1234/sig/index.html`,
              contentOrigin: `https://${aid.replace("_", "-")}.alook.page`,
              type: "game", staticDirect: true, isLive: true, liveTicket: "live.game.tkt",
            })
          }
          return new Response("not found", { status: 404 })
        },
      },
    }

    const createRes = await pagesRoutes.request("https://alook.ai/", {
      method: "POST",
      headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "application/json" },
      body: JSON.stringify({ archiveAttachmentId: "att_game_1", type: "game", title: "Arcade" }),
    }, gameEnv)
    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as { id: string; type: string; title: string }
    expect(created).toMatchObject({ type: "game", title: "Arcade" })

    const gameRow = makePageRecord({ id: created.id, artifactId: "art_game123456", type: "game", title: "Arcade" })
    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow).mockResolvedValueOnce(gameRow)
    const putCov = await pagesRoutes.request(`https://alook.ai/${created.id}/cover`, {
      method: "PUT",
      headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "image/png" },
      body: PNG_1X1,
    }, gameEnv)
    expect(putCov.status).toBe(200)

    q.communityPage.getReadableResource.mockResolvedValueOnce(gameRow)
    const getCov = await pagesRoutes.request(`https://alook.ai/${created.id}/cover`, {
      headers: { Authorization: "Bearer crk_bot_tok" },
    }, gameEnv)
    expect(getCov.status).toBe(200)

    q.communityPage.getReadablePage.mockResolvedValueOnce(null)
    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([
      { id: "bot_1", name: "GameBot", isBot: true, deletedAt: null, ownerUserId: "owner_1" },
    ])
    const viewerRes = await pagesRoutes.request(`https://alook.ai/${created.id}/viewer-token`, {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: "{}",
    }, gameEnv)
    expect(viewerRes.status).toBe(200)
    expect(await viewerRes.json()).toMatchObject({
      canWrite: true, canSend: true, botName: "GameBot", isLive: true, liveTicket: "live.game.tkt",
    })
  })

  it("emits canonical lower_snake_case codes on cursor, public-resolve, cover, and asset error branches", async () => {
    const badCursor = await pagesRoutes.request("https://alook.ai/?cursor=not-json", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(badCursor.status).toBe(400)
    await expect(badCursor.json()).resolves.toMatchObject({ code: "invalid_page_cursor" })

    const shareToken = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
    q.communityPage.getPageByPublicShareToken.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const missingShare = await pagesRoutes.request("https://alook.ai/public-resolve", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAGE_HOST_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token: shareToken }),
    }, env)
    expect(missingShare.status).toBe(404)
    await expect(missingShare.json()).resolves.toMatchObject({ code: "page_not_found" })

    q.communityPage.getOwnedPage.mockResolvedValueOnce(null)
    const delMissing = await pagesRoutes.request("https://alook.ai/pg_missing", {
      method: "DELETE",
      headers: { Cookie: humanCookie() },
    }, env)
    expect(delMissing.status).toBe(404)
    await expect(delMissing.json()).resolves.toMatchObject({ code: "page_not_found" })

    const slidesRow = makePageRecord({ id: "pg_sl", type: "slides", title: "Deck" })
    q.communityPage.getReadableResource.mockResolvedValueOnce(slidesRow)
    const missingAsset = await pagesRoutes.request("https://alook.ai/pg_sl/assets/missing.png", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(missingAsset.status).toBe(404)
    await expect(missingAsset.json()).resolves.toMatchObject({ code: "page_asset_not_found" })

    const noMediaEnv = { ...env, COMMUNITY_MEDIA: undefined as unknown as R2Bucket }
    const htmlRow = makePageRecord({ id: "pg_html", type: "page", title: "Demo" })
    q.communityPage.getReadableResource.mockResolvedValueOnce(htmlRow)
    const noMediaGet = await pagesRoutes.request("https://alook.ai/pg_html/cover", {
      headers: { Cookie: humanCookie() },
    }, noMediaEnv)
    expect(noMediaGet.status).toBe(503)
    await expect(noMediaGet.json()).resolves.toMatchObject({ code: "page_cover_storage_unavailable" })

    q.communityPage.getOwnedPage.mockResolvedValueOnce(htmlRow)
    const noMediaPut = await pagesRoutes.request("https://alook.ai/pg_html/cover", {
      method: "PUT",
      headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "image/png" },
      body: PNG_1X1,
    }, noMediaEnv)
    expect(noMediaPut.status).toBe(503)
    await expect(noMediaPut.json()).resolves.toMatchObject({ code: "page_cover_storage_unavailable" })

    q.communityPage.getOwnedPage.mockResolvedValueOnce(htmlRow)
    const hugeCover = await pagesRoutes.request("https://alook.ai/pg_html/cover", {
      method: "PUT",
      headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "image/png" },
      body: new Uint8Array(2 * 1024 * 1024 + 16),
    }, env)
    expect(hugeCover.status).toBe(413)
    await expect(hugeCover.json()).resolves.toMatchObject({ code: "page_cover_too_large" })

    q.communityPage.getOwnedPage.mockResolvedValueOnce(htmlRow).mockResolvedValueOnce(null)
    const racedCover = await pagesRoutes.request("https://alook.ai/pg_html/cover", {
      method: "PUT",
      headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "image/png" },
      body: PNG_1X1,
    }, env)
    expect(racedCover.status).toBe(404)
    await expect(racedCover.json()).resolves.toMatchObject({ code: "page_not_found" })

    q.communityPage.getReadableResource.mockResolvedValueOnce(slidesRow)
    const noMediaAsset = await pagesRoutes.request("https://alook.ai/pg_sl/assets", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "image/png" },
      body: PNG_1X1,
    }, noMediaEnv)
    expect(noMediaAsset.status).toBe(503)
    await expect(noMediaAsset.json()).resolves.toMatchObject({ code: "page_asset_storage_unavailable" })

    q.communityPage.getReadableResource.mockResolvedValueOnce(slidesRow)
    const hugeAsset = await pagesRoutes.request("https://alook.ai/pg_sl/assets", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "image/png" },
      body: new Uint8Array(5 * 1024 * 1024 + 16),
    }, env)
    expect(hugeAsset.status).toBe(413)
    await expect(hugeAsset.json()).resolves.toMatchObject({ code: "page_asset_too_large" })
  })

  it("supports skill list, frontmatter doc read/write, household-only editing, and XSS-safe assets", async () => {
    const skillMd = [
      "---",
      "name: Deploy Skill",
      "description: Automates checks.",
      "---",
      "# Deploy Skill",
      "Run `scripts/run.py`.",
    ].join("\n")
    const skillRow = makePageRecord({
      id: "pg_skl_1",
      type: "skill",
      title: "Deploy Skill",
      publicShareToken: "S".repeat(43),
    })

    // 1. Seed skill doc + nested asset in R2
    await env.COMMUNITY_MEDIA!.put("docs/pg_skl_1/content.md", new TextEncoder().encode(skillMd), {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      customMetadata: {
        ownerId: "user_1",
        title: "Deploy Skill",
        excerpt: "Automates checks.",
        updatedAt: "2027-01-01T00:00:00.000Z",
        updatedBy: "bot_1",
        sha256: "skl_sha_1",
      },
    })

    // 2. GET /?type=skill&includeExcerpt=1 filters by type and enriches excerpt (clamping limit <= 50)
    q.communityPage.listOwnedPages.mockResolvedValueOnce({
      total: 1,
      pages: [{
        id: "pg_skl_1",
        type: "skill",
        title: "Deploy Skill",
        botId: "bot_1",
        publicAccess: true,
        createdAt: "2027-01-01T00:00:00.000Z",
        messageCount: 0,
      }],
    })
    const listRes = await pagesRoutes.request("https://alook.ai/?type=skill&limit=80&includeExcerpt=1", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(listRes.status).toBe(200)
    expect(q.communityPage.listOwnedPages).toHaveBeenCalledWith(expect.anything(), "owner_1", {
      type: "skill",
      limit: 50,
      cursor: undefined,
    })
    await expect(listRes.json()).resolves.toMatchObject({
      total: 1,
      pages: [{ id: "pg_skl_1", type: "skill", excerpt: "Automates checks." }],
    })

    // 3. POST /:id/assets uploads nested skill asset (multipart) + emits telemetry
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const form = new FormData()
    form.append("file", new Blob(["<script>alert(1)</script>"], { type: "text/html" }), "demo.html")
    form.append("path", "assets/demo.html")
    const upRes = await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      method: "POST",
      headers: { Cookie: humanCookie() },
      body: form,
    }, env)
    expect(upRes.status).toBe(201)
    await expect(upRes.json()).resolves.toMatchObject({
      path: "assets/demo.html",
      name: "demo.html",
      url: "/api/community/pages/pg_skl_1/assets/assets/demo.html",
    })

    // 4. GET /:id/assets lists manifest; GET /:id/doc returns frontmatter-stripped AST, skillMeta, and assets
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const manifestRes = await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(manifestRes.status).toBe(200)
    await expect(manifestRes.json()).resolves.toMatchObject({
      assets: [{ path: "assets/demo.html" }],
      truncated: false,
    })

    // Case-insensitive sibling collision is rejected (409), while exact-case overwrite succeeds (201)
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const clashForm = new FormData()
    clashForm.append("file", new Blob(["clash"]), "Demo.html")
    clashForm.append("path", "Assets/Demo.html")
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: clashForm,
    }, env)).status).toBe(409)

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const overwriteForm = new FormData()
    overwriteForm.append("file", new Blob(["<script>alert(2)</script>"], { type: "text/html" }), "demo.html")
    overwriteForm.append("path", "assets/demo.html")
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: overwriteForm,
    }, env)).status).toBe(201)

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const docRes = await pagesRoutes.request("https://alook.ai/pg_skl_1/doc", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(docRes.status).toBe(200)
    const docHttpEtag = docRes.headers.get("etag")!
    const docJson = await docRes.json() as Record<string, unknown>
    expect(docJson).toMatchObject({
      id: "pg_skl_1",
      type: "skill",
      title: "Deploy Skill",
      skillMeta: { name: "Deploy Skill", description: "Automates checks." },
      assets: [expect.objectContaining({ path: "assets/demo.html" })],
      canEdit: true,
    })
    expect(JSON.stringify(docJson.doc)).not.toContain("description: Automates checks.")

    // GET /:id/doc returns 304 when unchanged, then 200 (not stale 304) after asset upload or delete
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/doc", {
      headers: { Cookie: humanCookie(), "If-None-Match": docHttpEtag },
    }, env)).status).toBe(304)

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const extraForm = new FormData()
    extraForm.append("file", new Blob(["print(1)"]), "run.py")
    extraForm.append("path", "scripts/run.py")
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: extraForm,
    }, env)).status).toBe(201)

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const docAfterUpload = await pagesRoutes.request("https://alook.ai/pg_skl_1/doc", {
      headers: { Cookie: humanCookie(), "If-None-Match": docHttpEtag },
    }, env)
    expect(docAfterUpload.status).toBe(200)
    expect(docAfterUpload.headers.get("etag")).not.toBe(docHttpEtag)
    const etagAfterUpload = docAfterUpload.headers.get("etag")!

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets/scripts/run.py", {
      method: "DELETE", headers: { Cookie: humanCookie() },
    }, env)).status).toBe(200)

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const docAfterDelete = await pagesRoutes.request("https://alook.ai/pg_skl_1/doc", {
      headers: { Cookie: humanCookie(), "If-None-Match": etagAfterUpload },
    }, env)
    expect(docAfterDelete.status).toBe(200)

    // 5. GET /:id/assets/* enforces attachment + nosniff + sandbox CSP (200 & 304) and rejects smuggling
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const dlRes = await pagesRoutes.request("https://alook.ai/pg_skl_1/assets/assets/demo.html", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(dlRes.status).toBe(200)
    expect(dlRes.headers.get("content-disposition")).toContain('attachment; filename="demo.html"')
    expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(dlRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
    expect(dlRes.headers.get("cache-control")).toBe("private, no-cache")

    const etag = dlRes.headers.get("etag")!
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const notModRes = await pagesRoutes.request("https://alook.ai/pg_skl_1/assets/assets/demo.html", {
      headers: { Cookie: humanCookie(), "If-None-Match": etag },
    }, env)
    expect(notModRes.status).toBe(304)
    expect(notModRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")

    const smuggledRes = await pagesRoutes.request("https://alook.ai/pg_skl_1/assets/scripts%2Frun.py", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(smuggledRes.status).toBe(400)

    // 6. PUT /:id/doc updates title from frontmatter, rejects themeCss, and blocks non-household editors (403)
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const badThemeRes = await pagesRoutes.request("https://alook.ai/pg_skl_1/doc", {
      method: "PUT",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: skillMd, ifMatch: docJson.etag, themeCss: "body{}" }),
    }, env)
    expect(badThemeRes.status).toBe(400)

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    q.communityPage.updatePageTitle.mockResolvedValueOnce({
      id: "pg_skl_1",
      title: "Deploy v2",
      publicShareToken: skillRow.publicShareToken,
    })
    const updatedMd = "---\nname: Deploy v2\ndescription: New desc.\n---\n# Deploy v2\nUpdated body."
    const putRes = await pagesRoutes.request("https://alook.ai/pg_skl_1/doc", {
      method: "PUT",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: updatedMd, ifMatch: docJson.etag }),
    }, env)
    expect(putRes.status).toBe(200)
    await expect(putRes.json()).resolves.toMatchObject({
      title: "Deploy v2",
      skillMeta: { name: "Deploy v2", description: "New desc." },
      assets: [expect.objectContaining({ path: "assets/demo.html" })],
    })

    // Non-household member gets 403 on PUT /doc, POST /assets, DELETE /assets/*
    const outsiderRow = { ...skillRow, ownerUserId: "other_owner" }
    q.communityPage.getReadableResource.mockResolvedValueOnce(outsiderRow)
    q.communityPage.listReadablePageChannels.mockResolvedValueOnce([])
    const extPut = await pagesRoutes.request("https://alook.ai/pg_skl_1/doc", {
      method: "PUT",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: updatedMd, ifMatch: "any" }),
    }, env)
    expect(extPut.status).toBe(403)

    q.communityPage.getReadableResource.mockResolvedValueOnce(outsiderRow)
    q.communityPage.listReadablePageChannels.mockResolvedValueOnce([])
    const extPost = await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      method: "POST",
      headers: { Cookie: humanCookie() },
      body: new FormData(),
    }, env)
    expect(extPost.status).toBe(403)

    q.communityPage.getReadableResource.mockResolvedValueOnce(outsiderRow)
    q.communityPage.listReadablePageChannels.mockResolvedValueOnce([])
    const extDel = await pagesRoutes.request("https://alook.ai/pg_skl_1/assets/assets/demo.html", {
      method: "DELETE",
      headers: { Cookie: humanCookie() },
    }, env)
    expect(extDel.status).toBe(403)

    // 7. Validation errors on skill POST /assets (non-multipart, missing file, bad path, >2 MiB)
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      method: "POST", headers: { Cookie: humanCookie(), "Content-Type": "text/plain" }, body: "raw",
    }, env)).status).toBe(400)

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const badPathForm = new FormData()
    badPathForm.append("file", new Blob(["x"]), "SKILL.md")
    badPathForm.append("path", "SKILL.md")
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: badPathForm,
    }, env)).status).toBe(400)

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const bigForm = new FormData()
    bigForm.append("file", new Blob([new Uint8Array(2 * 1024 * 1024 + 10)]), "big.bin")
    bigForm.append("path", "assets/big.bin")
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: bigForm,
    }, env)).status).toBe(413)

    // Chunked multipart stream > 2.25 MiB WITHOUT Content-Length returns 413 page_asset_too_large
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const boundary = "----AlookChunkedBound"
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder()
        controller.enqueue(enc.encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="path"\r\n\r\nassets/big.bin\r\n`
          + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\n`
          + `Content-Type: application/octet-stream\r\n\r\n`,
        ))
        const chunk = new Uint8Array(512 * 1024)
        for (let i = 0; i < 5; i += 1) controller.enqueue(chunk)
        controller.enqueue(enc.encode(`\r\n--${boundary}--\r\n`))
        controller.close()
      },
    })
    const chunkedReq = new Request("https://alook.ai/pg_skl_1/assets", {
      method: "POST",
      headers: {
        Cookie: humanCookie(),
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: chunkedStream,
      duplex: "half",
    } as RequestInit)
    const chunkedRes = await pagesRoutes.request(chunkedReq, undefined, env)
    expect(chunkedRes.status).toBe(413)
    await expect(chunkedRes.json()).resolves.toMatchObject({ code: "page_asset_too_large" })

    // 8. Covers are rejected for skills (404 GET, 400 PUT)
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/cover", {
      headers: { Cookie: humanCookie() },
    }, env)).status).toBe(404)

    q.communityPage.getOwnedPage.mockResolvedValueOnce(skillRow)
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/cover", {
      method: "PUT", headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "image/png" }, body: PNG_1X1,
    }, env)).status).toBe(400)

    // 9. DELETE /:id/assets/* deletes asset, second delete returns 404; DELETE /:id cleans remaining assets
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const delAssetRes = await pagesRoutes.request("https://alook.ai/pg_skl_1/assets/assets/demo.html", {
      method: "DELETE", headers: { Cookie: humanCookie() },
    }, env)
    expect(delAssetRes.status).toBe(200)
    await expect(delAssetRes.json()).resolves.toEqual({ deleted: true, path: "assets/demo.html" })

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets/assets/demo.html", {
      method: "DELETE", headers: { Cookie: humanCookie() },
    }, env)).status).toBe(404)

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets/SKILL.md", {
      method: "DELETE", headers: { Cookie: humanCookie() },
    }, env)).status).toBe(400)

    q.communityPage.getReadableResource.mockResolvedValueOnce(null)
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_missing/assets/scripts/a.py", {
      method: "DELETE", headers: { Cookie: humanCookie() },
    }, env)).status).toBe(404)

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "multipart/form-data; boundary=broken" },
      body: "not-multipart",
    }, env)).status).toBe(400)

    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: new FormData(),
    }, env)).status).toBe(400)

    // 10. Per-skill asset cap (40) returns 409 and >40 R2 objects report truncated: true
    for (let i = 0; i < 40; i += 1) {
      await env.COMMUNITY_MEDIA!.put(`pages/pg_skl_1/assets/f${i}.txt`, new TextEncoder().encode("x"))
    }
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const capForm = new FormData()
    capForm.append("file", new Blob(["x"]), "f40.txt")
    capForm.append("path", "f40.txt")
    expect((await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: capForm,
    }, env)).status).toBe(409)

    await env.COMMUNITY_MEDIA!.put("pages/pg_skl_1/assets/f40.txt", new TextEncoder().encode("x"))
    q.communityPage.getReadableResource.mockResolvedValueOnce(skillRow)
    const truncRes = await pagesRoutes.request("https://alook.ai/pg_skl_1/assets", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(truncRes.status).toBe(200)
    await expect(truncRes.json()).resolves.toMatchObject({ truncated: true })

    q.communityPage.getOwnedPage.mockResolvedValueOnce(skillRow)
    q.communityPage.deleteOwnedPage.mockResolvedValueOnce({ id: "pg_skl_1" })
    const delPageRes = await pagesRoutes.request("https://alook.ai/pg_skl_1", {
      method: "DELETE", headers: { Cookie: humanCookie() },
    }, env)
    expect(delPageRes.status).toBe(200)
    expect(await env.COMMUNITY_MEDIA!.head("pages/pg_skl_1/assets/f40.txt")).toBeNull()
  })

  it("supports unified writer grants, share writers projection, and game/page host invalidation", async () => {
    const gameRow = makePageRecord({ id: "pg_game_1", artifactId: "art_game_1", type: "game", title: "Pong" })
    const bobWriterRow = {
      userId: "user_bob",
      name: "bob",
      discriminator: "0042",
      image: null,
      avatarVersion: 1,
      isBot: false,
      ownerUserId: null,
      createdAt: "2027-01-01T00:00:00.000Z",
    }
    const hiddenBotRow = {
      userId: "bot_hidden",
      name: "secretbot",
      discriminator: "9999",
      image: null,
      avatarVersion: 1,
      isBot: true,
      ownerUserId: "other_owner",
      createdAt: "2027-01-01T00:00:01.000Z",
    }

    // GET /:id/share embeds projected writers (masking hidden bots)
    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
    q.communityPage.listPageWriters.mockResolvedValueOnce([bobWriterRow, hiddenBotRow])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["bot_hidden"]))
    const shareRes = await pagesRoutes.request("https://alook.ai/pg_game_1/share", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(shareRes.status).toBe(200)
    await expect(shareRes.json()).resolves.toMatchObject({
      canManage: true,
      writers: [
        { userId: "user_bob", handle: "bob#0042", displayName: "bob", isBot: false },
        { userId: "bot_hidden", handle: "secretbot#9999", displayName: "secretbot", isBot: false },
      ],
    })

    // GET /:id/writers works for owner and household bot
    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
    q.communityPage.listPageWriters.mockResolvedValueOnce([bobWriterRow])
    const listRes = await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toMatchObject({
      writers: [{ userId: "user_bob", handle: "bob#0042" }],
    })

    // POST /:id/writers rejects invalid payload (400), read-only household bot (403), owner self (400), hidden (404)
    expect((await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }, env)).status).toBe(400)

    const prevPrimaryDb = vi.mocked(getPrimaryDb).getMockImplementation()
    vi.mocked(getPrimaryDb).mockReturnValue({ select: vi.fn() } as unknown as Database)
    try {
      mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
      q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
      q.communityPage.isPageBoundToReadOnlyServerForBot.mockResolvedValueOnce(true)
      expect((await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
        method: "POST",
        headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "application/json" },
        body: JSON.stringify({ handle: "bob#0042" }),
      }, env)).status).toBe(403)

      mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
      q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
      q.communityPage.isPageBoundToReadOnlyServerForBot.mockResolvedValueOnce(true)
      expect((await pagesRoutes.request("https://alook.ai/pg_game_1/writers/user_bob", {
        method: "DELETE",
        headers: { Authorization: "Bearer crk_bot_tok" },
      }, env)).status).toBe(403)
    } finally {
      if (prevPrimaryDb) vi.mocked(getPrimaryDb).mockImplementation(prevPrimaryDb)
      else vi.mocked(getPrimaryDb).mockReset()
    }

    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{
      id: "owner_1", name: "owner", discriminator: "0001", image: null, avatarVersion: 1,
      isBot: false, ownerUserId: null, deletedAt: null,
    }])
    expect((await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "owner#0001" }),
    }, env)).status).toBe(400)

    // Owner's own household bot already has write access -> rejected with 400 page_writer_owner_self
    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{
      id: "bot_household", name: "helper", discriminator: "0002", image: null, avatarVersion: 1,
      isBot: true, ownerUserId: "owner_1", deletedAt: null,
    }])
    const hhBotRes = await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "helper#0002" }),
    }, env)
    expect(hhBotRes.status).toBe(400)
    await expect(hhBotRes.json()).resolves.toMatchObject({ code: "page_writer_owner_self" })

    // Same-server hide_my_bots=1 bot: 201 Created, masked as isBot=false + avatarUrl=null, and can write doc (200)
    const maskedBotRow = { ...hiddenBotRow, image: "https://cdn.alook.test/bot.png", avatarVersion: 2 }
    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{
      id: "bot_hidden", name: "secretbot", discriminator: "9999", ownerUserId: "other_owner",
    }])
    q.communityMember.listServerIdsForUsers.mockResolvedValueOnce(new Map([
      ["owner_1", ["srv_shared"]],
      ["bot_hidden", ["srv_shared"]],
    ]))
    q.communityPage.grantPageWriter.mockResolvedValueOnce({ ok: true, created: true })
    q.communityPage.listPageWriters.mockResolvedValueOnce([maskedBotRow])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["bot_hidden"]))
    const sameSrvHiddenBotRes = await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "secretbot#9999" }),
    }, env)
    expect(sameSrvHiddenBotRes.status).toBe(201)
    const sameSrvHiddenJson = (await sameSrvHiddenBotRes.json()) as { writer: Record<string, unknown> }
    expect(sameSrvHiddenJson.writer).toMatchObject({
      userId: "bot_hidden",
      handle: "secretbot#9999",
      isBot: false,
      avatarUrl: "https://cdn.alook.test/bot.png",
    })
    expect("ownerUserId" in sameSrvHiddenJson.writer).toBe(false)

    // Granted disguised bot can now edit a doc via PUT /:id/doc (200)
    const docForHidden = makePageRecord({ id: "pg_hidden_doc", type: "docs", title: "Spec" })
    const seededHiddenDoc = await env.COMMUNITY_MEDIA!.put("docs/pg_hidden_doc/content.md", "# Spec\n\nBody", {
      customMetadata: { ownerId: "owner_1", title: "Spec" },
    })
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_hidden", ownerUserId: "other_owner", machineId: "m2", isActive: true },
    })
    q.communityPage.getReadableResource.mockResolvedValueOnce(docForHidden)
    q.communityPage.isExplicitPageWriter.mockResolvedValueOnce(true)
    const hiddenBotPut = await pagesRoutes.request("https://alook.ai/pg_hidden_doc/doc", {
      method: "PUT",
      headers: { Authorization: "Bearer crk_hidden_bot", "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: "# Spec\n\nEdited by granted bot", ifMatch: seededHiddenDoc!.etag }),
    }, env)
    expect(hiddenBotPut.status).toBe(200)

    // Group DM hide_my_bots=1 non-friend bot: 201 Created, masked as isBot=false + avatarUrl=null
    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{
      id: "bot_hidden", name: "secretbot", discriminator: "9999", ownerUserId: "other_owner",
    }])
    q.communityDm.hasSharedDmOrGroupDm.mockResolvedValueOnce(true)
    q.communityPage.grantPageWriter.mockResolvedValueOnce({ ok: true, created: true })
    q.communityPage.listPageWriters.mockResolvedValueOnce([maskedBotRow])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["bot_hidden"]))
    const gdmHiddenBotRes = await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "secretbot#9999" }),
    }, env)
    expect(gdmHiddenBotRes.status).toBe(201)
    const gdmHiddenJson = (await gdmHiddenBotRes.json()) as { writer: Record<string, unknown> }
    expect(gdmHiddenJson.writer).toMatchObject({
      userId: "bot_hidden",
      isBot: false,
      avatarUrl: "https://cdn.alook.test/bot.png",
    })
    expect("ownerUserId" in gdmHiddenJson.writer).toBe(false)

    // Cross-tenant strangers (unrelated server human, unrelated server bot, pending/blocked user, nonexistent)
    // ALL collapse to identical 404 page_writer_not_found
    for (const scenario of [
      {
        label: "unrelated_human",
        user: { id: "u_stranger", name: "stranger", discriminator: "1111", ownerUserId: null },
        servers: new Map([["owner_1", ["srv_a"]], ["u_stranger", ["srv_b"]]]),
        blocked: false,
      },
      {
        label: "unrelated_bot",
        user: { id: "b_stranger", name: "botx", discriminator: "2222", ownerUserId: "other_owner" },
        servers: new Map([["owner_1", ["srv_a"]], ["b_stranger", ["srv_b"]]]),
        blocked: false,
      },
      {
        label: "blocked_with_stale_dm",
        user: { id: "u_blocked", name: "blocked", discriminator: "3333", ownerUserId: null },
        servers: new Map(),
        blocked: true,
        sharedDm: true,
      },
      {
        label: "nonexistent",
        user: null,
        servers: new Map(),
        blocked: false,
      },
    ]) {
      q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
      q.user.getUsersByHandlesInternal.mockResolvedValueOnce([scenario.user])
      if (scenario.user) {
        q.communityFriendship.checkFriendshipRelationsBatch.mockResolvedValueOnce({
          actor: null,
          usersById: new Map(),
          blockedTargetIds: scenario.blocked ? new Set(["owner_1"]) : new Set(),
          acceptedTargetIds: new Set(),
        })
        q.communityMember.listServerIdsForUsers.mockResolvedValueOnce(scenario.servers)
        q.communityDm.hasSharedDmOrGroupDm.mockResolvedValueOnce(Boolean(scenario.sharedDm))
      }
      const res = await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
        method: "POST",
        headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
        body: JSON.stringify({ handle: "stranger#1111" }),
      }, env)
      expect(res.status, scenario.label).toBe(404)
      await expect(res.json()).resolves.toMatchObject({ code: "page_writer_not_found" })
    }

    // Household bot caller grants owner's accepted friend (201) and rejects strangers (404)
    const prevPrimaryDbBot = vi.mocked(getPrimaryDb).getMockImplementation()
    vi.mocked(getPrimaryDb).mockReturnValue({ select: vi.fn() } as unknown as Database)
    try {
      mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
      q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
      q.communityPage.isPageBoundToReadOnlyServerForBot.mockResolvedValueOnce(false)
      q.user.getUsersByHandlesInternal.mockResolvedValueOnce([
        { id: "user_bob", name: "bob", discriminator: "0042", ownerUserId: null },
      ])
      q.communityFriendship.checkFriendshipRelationsBatch.mockResolvedValueOnce({
        actor: null, usersById: new Map(), blockedTargetIds: new Set(), acceptedTargetIds: new Set(["owner_1"]),
      })
      q.communityPage.grantPageWriter.mockResolvedValueOnce({ ok: true, created: true })
      q.communityPage.listPageWriters.mockResolvedValueOnce([bobWriterRow])
      const botGrantOk = await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
        method: "POST",
        headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "application/json" },
        body: JSON.stringify({ handle: "bob#0042" }),
      }, env)
      expect(botGrantOk.status).toBe(201)

      mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
      q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
      q.communityPage.isPageBoundToReadOnlyServerForBot.mockResolvedValueOnce(false)
      q.user.getUsersByHandlesInternal.mockResolvedValueOnce([
        { id: "u_stranger", name: "stranger", discriminator: "1111", ownerUserId: null },
      ])
      const botGrantStranger = await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
        method: "POST",
        headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "application/json" },
        body: JSON.stringify({ handle: "stranger#1111" }),
      }, env)
      expect(botGrantStranger.status).toBe(404)

      // Hide My Bots isolation for household bot caller: resolveHiddenBotIds MUST use actor.userId ("bot_1"),
      // NOT owner_1 — external Bot B visible to owner_1 but hidden from bot_1 stays masked (isBot: false)
      const resolveHiddenForCaller = (_db: unknown, scope: { kind: string; viewerId?: string }) =>
        Promise.resolve(scope.viewerId === "bot_1" ? new Set(["bot_hidden"]) : new Set<string>())
      mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
      q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
      q.communityPage.listPageWriters.mockResolvedValueOnce([maskedBotRow])
      q.communityUserProfile.resolveHiddenBotIds.mockImplementationOnce(resolveHiddenForCaller)
      const botListHidden = await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
        headers: { Authorization: "Bearer crk_bot_tok" },
      }, env)
      expect(botListHidden.status).toBe(200)
      await expect(botListHidden.json()).resolves.toMatchObject({
        writers: [{ userId: "bot_hidden", isBot: false }],
      })

      mockResolveBotActor.mockResolvedValueOnce(makeBotActor())
      q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
      q.communityPage.isPageBoundToReadOnlyServerForBot.mockResolvedValueOnce(false)
      q.user.getUsersByHandlesInternal.mockResolvedValueOnce([
        { id: "bot_hidden", name: "secretbot", discriminator: "9999", ownerUserId: "other_owner" },
      ])
      q.communityMember.listServerIdsForUsers.mockResolvedValueOnce(new Map([
        ["bot_1", ["srv_shared"]],
        ["bot_hidden", ["srv_shared"]],
      ]))
      q.communityPage.grantPageWriter.mockResolvedValueOnce({ ok: true, created: true })
      q.communityPage.listPageWriters.mockResolvedValueOnce([maskedBotRow])
      q.communityUserProfile.resolveHiddenBotIds.mockImplementationOnce(resolveHiddenForCaller)
      const botGrantHidden = await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
        method: "POST",
        headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "application/json" },
        body: JSON.stringify({ handle: "secretbot#9999" }),
      }, env)
      expect(botGrantHidden.status).toBe(201)
      await expect(botGrantHidden.json()).resolves.toMatchObject({
        writer: { userId: "bot_hidden", isBot: false },
      })
    } finally {
      if (prevPrimaryDbBot) vi.mocked(getPrimaryDb).mockImplementation(prevPrimaryDbBot)
      else vi.mocked(getPrimaryDb).mockReset()
    }

    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{
      id: "user_bob", name: "bob", discriminator: "0042", ownerUserId: null,
    }])
    q.communityFriendship.checkFriendshipRelationsBatch.mockResolvedValueOnce({
      actor: null, usersById: new Map(), blockedTargetIds: new Set(), acceptedTargetIds: new Set(["owner_1"]),
    })
    q.communityPage.grantPageWriter.mockResolvedValueOnce({ ok: false, code: "page_writer_limit_reached" })
    expect((await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "@bob#0042" }),
    }, env)).status).toBe(409)

    // POST /:id/writers grants accepted friend / 1:1 DM peer (201)
    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{
      id: "user_bob", name: "bob", discriminator: "0042", ownerUserId: null,
    }])
    q.communityDm.hasSharedDmOrGroupDm.mockResolvedValueOnce(true)
    q.communityPage.grantPageWriter.mockResolvedValueOnce({ ok: true, created: true })
    q.communityPage.listPageWriters.mockResolvedValueOnce([bobWriterRow])
    const grantRes = await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "bob#0042" }),
    }, env)
    expect(grantRes.status).toBe(201)
    await expect(grantRes.json()).resolves.toMatchObject({
      writer: { userId: "user_bob", handle: "bob#0042" },
    })

    // DELETE /:id/writers/:userId revokes writer via primary D1 WITHOUT calling /alook/invalidate
    // (preserving active public shares and live multiplayer rooms) and removes bob from GET /:id/writers
    const pageHostFetch = env.ALOOK_PAGE_HOST!.fetch as ReturnType<typeof vi.fn>
    pageHostFetch.mockClear()
    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
    q.communityPage.revokePageWriter.mockResolvedValueOnce(true)
    q.communityPage.listPageWriters.mockResolvedValueOnce([])
    const delRes = await pagesRoutes.request("https://alook.ai/pg_game_1/writers/user_bob", {
      method: "DELETE",
      headers: { Cookie: humanCookie() },
    }, env)
    expect(delRes.status).toBe(200)
    await expect(delRes.json()).resolves.toEqual({ removed: true, writers: [] })
    expect(pageHostFetch).not.toHaveBeenCalled()

    // Subsequent GET /:id/writers reflects revocation immediately
    q.communityPage.getOwnedPage.mockResolvedValueOnce(gameRow)
    q.communityPage.listPageWriters.mockResolvedValueOnce([])
    const afterListRes = await pagesRoutes.request("https://alook.ai/pg_game_1/writers", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(afterListRes.status).toBe(200)
    await expect(afterListRes.json()).resolves.toEqual({ writers: [] })
  })

  it("supports unified docs assets, optimistic If-Match CAS, MIME-driven headers, and D1-first excerpt", async () => {
    const docRow = makePageRecord({ id: "pg_doc_bundle", type: "docs", title: "Spec", excerpt: "D1 excerpt" })
    await env.COMMUNITY_MEDIA!.put("docs/pg_doc_bundle/content.md", "# Spec\n\nBody")

    // 1. D1-first excerpt makes 0 R2 head() calls when D1 excerpt is populated
    const headSpy = vi.spyOn(env.COMMUNITY_MEDIA!, "head")
    q.communityPage.listOwnedPages.mockResolvedValueOnce({
      total: 2,
      pages: [
        { id: "pg_doc_bundle", type: "docs", title: "Spec", excerpt: "D1 excerpt", createdAt: "now", messageCount: 0 },
        { id: "pg_empty_exc", type: "docs", title: "Empty", excerpt: "", createdAt: "now", messageCount: 0 },
      ],
    })
    const listRes = await pagesRoutes.request("https://alook.ai/?type=docs&includeExcerpt=1", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { pages: Array<{ id: string; excerpt?: string }> }
    expect(listJson.pages[0]?.excerpt).toBe("D1 excerpt")
    expect("excerpt" in listJson.pages[1]!).toBe(false)
    expect(headSpy).not.toHaveBeenCalled()

    // Omitting includeExcerpt strips D1 excerpt from the response
    q.communityPage.listOwnedPages.mockResolvedValueOnce({
      total: 1,
      pages: [
        { id: "pg_doc_bundle", type: "docs", title: "Spec", excerpt: "D1 excerpt", createdAt: "now", messageCount: 0 },
      ],
    })
    const noExcerptRes = await pagesRoutes.request("https://alook.ai/?type=docs", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(noExcerptRes.status).toBe(200)
    const noExcerptJson = (await noExcerptRes.json()) as { pages: Array<Record<string, unknown>> }
    expect("excerpt" in noExcerptJson.pages[0]!).toBe(false)
    headSpy.mockRestore()

    // PUT /:id/doc on docs rejects themeCss uniformly via policy.supportsThemeCss
    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    expect((await pagesRoutes.request("https://alook.ai/pg_doc_bundle/doc", {
      method: "PUT",
      headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: "# Spec", ifMatch: "v1", themeCss: "body{}" }),
    }, env)).status).toBe(400)

    // 2. Upload text asset to docs + optimistic CAS If-Match conflict (409) & success (201)
    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const f1 = new FormData()
    f1.append("file", new Blob(["v1"], { type: "text/plain" }), "notes.txt")
    f1.append("path", "notes/v1.txt")
    const up1 = await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: f1,
    }, env)
    expect(up1.status).toBe(201)
    const up1Json = (await up1.json()) as { etag: string; path: string }
    expect(up1Json.etag).toBeTruthy()

    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const fConflict = new FormData()
    fConflict.append("file", new Blob(["v2"], { type: "text/plain" }), "notes.txt")
    fConflict.append("path", "notes/v1.txt")
    fConflict.append("ifMatch", "stale-etag")
    const upConflict = await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: fConflict,
    }, env)
    expect(upConflict.status).toBe(409)
    await expect(upConflict.json()).resolves.toMatchObject({ code: "asset_etag_conflict", etag: up1Json.etag })

    // Explicit empty If-Match header and empty multipart ifMatch field MUST trigger 409 (never bypass CAS)
    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const fEmptyField = new FormData()
    fEmptyField.append("file", new Blob(["v2"], { type: "text/plain" }), "notes.txt")
    fEmptyField.append("path", "notes/v1.txt")
    fEmptyField.append("ifMatch", "")
    expect((await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: fEmptyField,
    }, env)).status).toBe(409)

    // Non-string (File) multipart ifMatch or path field MUST fail with 400
    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const fFileIfMatch = new FormData()
    fFileIfMatch.append("file", new Blob(["v2"], { type: "text/plain" }), "notes.txt")
    fFileIfMatch.append("path", "notes/v1.txt")
    fFileIfMatch.append("ifMatch", new Blob(["v1"], { type: "text/plain" }), "etag.txt")
    expect((await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: fFileIfMatch,
    }, env)).status).toBe(400)

    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const fFilePath = new FormData()
    fFilePath.append("file", new Blob(["v2"], { type: "text/plain" }), "notes.txt")
    fFilePath.append("path", new Blob(["notes/v1.txt"], { type: "text/plain" }), "p.txt")
    expect((await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: fFilePath,
    }, env)).status).toBe(400)

    // GET /:id/doc includes both assets and assetsTruncated for bundle-enabled types
    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const docWithAssetsRes = await pagesRoutes.request("https://alook.ai/pg_doc_bundle/doc", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(docWithAssetsRes.status).toBe(200)
    await expect(docWithAssetsRes.json()).resolves.toMatchObject({
      assets: [expect.objectContaining({ path: "notes/v1.txt" })],
      assetsTruncated: false,
    })

    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const fEmptyHdr = new FormData()
    fEmptyHdr.append("file", new Blob(["v2"], { type: "text/plain" }), "notes.txt")
    fEmptyHdr.append("path", "notes/v1.txt")
    expect((await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets", {
      method: "POST", headers: { Cookie: humanCookie(), "If-Match": "" }, body: fEmptyHdr,
    }, env)).status).toBe(409)

    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const fOk = new FormData()
    fOk.append("file", new Blob(["v2"], { type: "text/plain" }), "notes.txt")
    fOk.append("path", "notes/v1.txt")
    fOk.append("ifMatch", up1Json.etag)
    expect((await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: fOk,
    }, env)).status).toBe(201)

    // 3. MIME-driven headers: real PNG served inline; spoofed .png with <script> forced attachment + sandbox CSP
    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const pngForm = new FormData()
    pngForm.append("file", new Blob([PNG_1X1], { type: "image/png" }), "chart.png")
    pngForm.append("path", "images/chart.png")
    expect((await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: pngForm,
    }, env)).status).toBe(201)

    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const realPngGet = await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets/images/chart.png", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(realPngGet.status).toBe(200)
    expect(realPngGet.headers.get("content-type")).toBe("image/png")
    expect(realPngGet.headers.get("content-disposition")).toBeNull()
    expect(realPngGet.headers.get("x-content-type-options")).toBe("nosniff")

    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const spoofForm = new FormData()
    spoofForm.append("file", new Blob(["<script>alert(1)</script>"], { type: "image/png" }), "evil.png")
    spoofForm.append("path", "images/evil.png")
    expect((await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: spoofForm,
    }, env)).status).toBe(201)

    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const spoofGet = await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets/images/evil.png", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(spoofGet.status).toBe(200)
    expect(spoofGet.headers.get("content-type")).toBe("application/octet-stream")
    expect(spoofGet.headers.get("content-disposition")).toContain('attachment; filename="evil.png"')
    expect(spoofGet.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
    expect(spoofGet.headers.get("x-content-type-options")).toBe("nosniff")

    // text/plain starting with GIF89a magic bytes MUST NOT be upgraded to inline image/gif
    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const gifTextForm = new FormData()
    gifTextForm.append("file", new Blob(["GIF89a<script>alert(1)</script>"], { type: "text/plain" }), "poly.txt")
    gifTextForm.append("path", "notes/poly.txt")
    expect((await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets", {
      method: "POST", headers: { Cookie: humanCookie() }, body: gifTextForm,
    }, env)).status).toBe(201)

    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const polyGet = await pagesRoutes.request("https://alook.ai/pg_doc_bundle/assets/notes/poly.txt", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(polyGet.status).toBe(200)
    expect(polyGet.headers.get("content-type")).toMatch(/^text\/plain\b/)
    expect(polyGet.headers.get("content-disposition")).toContain('attachment; filename="poly.txt"')
    expect(polyGet.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
    expect(polyGet.headers.get("x-content-type-options")).toBe("nosniff")

    // Legacy Slides raw binary upload: null body -> 400 (NOT 413), oversized Content-Length -> 413
    const slidesRow = makePageRecord({ id: "pg_slides_raw", type: "slides", title: "Deck" })
    q.communityPage.getReadableResource.mockResolvedValueOnce(slidesRow)
    const emptyRawRes = await pagesRoutes.request("https://alook.ai/pg_slides_raw/assets", {
      method: "POST",
      headers: { Cookie: humanCookie(), "Content-Type": "image/png" },
    }, env)
    expect(emptyRawRes.status).toBe(400)
    await expect(emptyRawRes.json()).resolves.toMatchObject({ code: "invalid_asset_upload" })

    q.communityPage.getReadableResource.mockResolvedValueOnce(slidesRow)
    const hugeRawRes = await pagesRoutes.request("https://alook.ai/pg_slides_raw/assets", {
      method: "POST",
      headers: {
        Cookie: humanCookie(),
        "Content-Type": "image/png",
        "Content-Length": String(6 * 1024 * 1024),
      },
      body: PNG_1X1,
    }, env)
    expect(hugeRawRes.status).toBe(413)
    await expect(hugeRawRes.json()).resolves.toMatchObject({ code: "page_asset_too_large" })
  })

  it("serves precomputed R2 AST cache on GET /:id/doc when sourceEtag matches and falls back cleanly on mismatch", async () => {
    const docRow = makePageRecord({ id: "pg_ast_hit", type: "docs", title: "Cached Spec" })
    const md = "# Cached Spec\n\nOriginal markdown body."
    const putObj = await env.COMMUNITY_MEDIA.put("docs/pg_ast_hit/content.md", new TextEncoder().encode(md), {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      customMetadata: { title: "Cached Spec", updatedAt: "2027-01-02T00:00:00.000Z" },
    })
    const sourceEtag = (putObj?.etag ?? putObj?.httpEtag ?? "").replace(/^W\//, "").replace(/^"+|"+$/g, "")
    const sentinelAst = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Precomputed Section" }] },
        { type: "paragraph", content: [{ type: "text", text: "Served directly from ast.json cache" }] },
      ],
    }
    await env.COMMUNITY_MEDIA.put(
      "docs/pg_ast_hit/ast.json",
      new TextEncoder().encode(JSON.stringify({ version: 1, sourceEtag, doc: sentinelAst })),
      { httpMetadata: { contentType: "application/json; charset=utf-8" } },
    )

    // 1. Matching sourceEtag serves cached AST without reparsing markdown
    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const hitRes = await pagesRoutes.request("https://alook.ai/pg_ast_hit/doc", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(hitRes.status).toBe(200)
    const hitBody = (await hitRes.json()) as { doc: unknown; headings: Array<{ text: string }> }
    expect(JSON.stringify(hitBody.doc)).toContain("Served directly from ast.json cache")
    expect(hitBody.headings.map((h) => h.text)).toEqual(["Precomputed Section"])

    // 2. Stale sourceEtag falls back transparently to parsing stored.markdown
    await env.COMMUNITY_MEDIA.put(
      "docs/pg_ast_hit/ast.json",
      new TextEncoder().encode(JSON.stringify({ version: 1, sourceEtag: "stale_etag_other", doc: sentinelAst })),
      { httpMetadata: { contentType: "application/json; charset=utf-8" } },
    )
    q.communityPage.getReadableResource.mockResolvedValueOnce(docRow)
    const missRes = await pagesRoutes.request("https://alook.ai/pg_ast_hit/doc", {
      headers: { Cookie: humanCookie() },
    }, env)
    expect(missRes.status).toBe(200)
    const missBody = (await missRes.json()) as { doc: unknown }
    expect(JSON.stringify(missBody.doc)).toContain("Original markdown body.")
    expect(JSON.stringify(missBody.doc)).not.toContain("Served directly from ast.json cache")
  })
})
