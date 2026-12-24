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
const mockResolveWorkThreadMachineActor = vi.fn()
const mockCheckRateLimit = vi.fn()

vi.mock("../services/db", () => makeMockDbServices())

vi.mock("../services/bot-auth", () => ({
  resolveBotActor: (...args: unknown[]) => mockResolveBotActor(...args),
  resolveWorkThreadMachineActor: (...args: unknown[]) => mockResolveWorkThreadMachineActor(...args),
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
  },
  communityPage: {
    listOwnedPages: vi.fn(),
    getOwnedPage: vi.fn(),
    getReadablePage: vi.fn(),
    getReadableResource: vi.fn(),
    listReadablePageChannels: vi.fn(),
    deleteOwnedPage: vi.fn(),
    updateOwnedStaticPage: vi.fn(),
    getPageByPublicShareToken: vi.fn(),
    setPagePublicShareToken: vi.fn(),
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
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../app"
import { pagesRoutes } from "./pages"
import { resolveDocAccess } from "@alook/shared/doc-storage"

const SECRET = "pages-test-secret"
const PAGE_HOST_KEY = "page-host-service-key-32-bytes-ok"

const humanCookie = (token = "tok_pg") => makeSignedSessionCookie(SECRET, token)
const makeFakeR2 = (): R2Bucket => makeFakeR2Bucket().bucket

describe("pages & public-pages routes", () => {
  let env: ApiEnv

  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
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
    const res = await app.request(
      "https://alook.ai/api/community/pages",
      {
        method: "POST",
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: "{not-valid-json",
      },
      env,
    )
    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toEqual({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "not_allowed",
        message: "forbidden: bot or work thread required",
        retryable: false,
      },
    })
  })

  it("lists pages, reads doc with 304, rejects ETag conflict and bad cover MIME, and deletes doc", async () => {
    q.communityPage.listOwnedPages.mockResolvedValue({ pages: [], nextCursor: null })
    const listRes = await app.request(
      "https://alook.ai/api/community/pages",
      {
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      env,
    )
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toEqual({ pages: [], nextCursor: null })

    const pageId = "page_doc_1"
    const storedPage = {
      id: pageId,
      artifactId: "art_doc_1",
      archiveAttachmentId: "att_doc_1",
      ownerUserId: "owner_1",
      botId: "bot_1",
      publicShareToken: null,
      type: "docs" as const,
      title: "Launch Notes",
      createdAt: "2026-08-24T00:00:00.000Z",
    }
    await env.COMMUNITY_MEDIA.put(`docs/${pageId}/content.md`, "# Launch Notes\n\nHello world.", {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
    })
    q.communityPage.getOwnedPage.mockResolvedValue(storedPage)
    q.communityPage.getReadablePage.mockResolvedValue(storedPage)
    q.communityPage.getReadableResource.mockResolvedValue(storedPage)

    const docRes = await app.request(
      `https://alook.ai/api/community/pages/${pageId}/doc`,
      {
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      env,
    )
    expect(docRes.status).toBe(200)
    const docBody = (await docRes.json()) as { markdown: string; etag: string; doc: { type: string } }
    const etag = `"${docBody.etag}"`
    expect(docBody.etag).toBeTruthy()
    expect(docBody.markdown).toContain("Hello world.")
    expect(docBody.doc.type).toBe("doc")

    const notModifiedRes = await app.request(
      `https://alook.ai/api/community/pages/${pageId}/doc`,
      {
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "If-None-Match": etag,
        },
      },
      env,
    )
    expect(notModifiedRes.status).toBe(304)

    const conflictRes = await app.request(
      `https://alook.ai/api/community/pages/${pageId}/doc`,
      {
        method: "PUT",
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
          "If-Match": '"wrong-etag"',
        },
        body: JSON.stringify({ markdown: "Updated", ifMatch: "wrong-etag" }),
      },
      env,
    )
    expect(conflictRes.status).toBe(409)

    const humanCoverForbidden = await app.request(
      `https://alook.ai/api/community/pages/${pageId}/cover`,
      {
        method: "PUT",
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "image/png",
        },
        body: new Uint8Array([1, 2, 3, 4]),
      },
      env,
    )
    expect(humanCoverForbidden.status).toBe(403)

    q.communityPage.getOwnedPage.mockResolvedValueOnce({ ...storedPage, type: "page" })
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: {
        botUserId: "bot_1",
        ownerUserId: "owner_1",
        machineId: "m1",
        isActive: true,
      },
    })
    const coverRejectRes = await app.request(
      `https://alook.ai/api/community/pages/${pageId}/cover`,
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "image/png",
        },
        body: new Uint8Array([1, 2, 3, 4]),
      },
      env,
    )
    expect(coverRejectRes.status).toBe(415)

    q.communityPage.deleteOwnedPage.mockResolvedValue(true)
    const delRes = await app.request(
      `https://alook.ai/api/community/pages/${pageId}`,
      {
        method: "DELETE",
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      env,
    )
    expect(delRes.status).toBe(200)
    await expect(delRes.json()).resolves.toEqual({ deleted: true })
  })

  it("validates timing-safe Bearer key on public-resolve and mints public viewer-token", async () => {
    const unauthorized = await app.request(
      "https://alook.ai/api/community/pages/public-resolve",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ token: "a".repeat(32) }),
      },
      env,
    )
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    await expect(unauthorized.json()).resolves.toEqual({ error: "Unauthorized" })

    const shareToken = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
    q.communityPage.getPageByPublicShareToken.mockResolvedValue({
      id: "page_pub_1",
      artifactId: "art_pub_1",
      archiveAttachmentId: "att_pub_1",
      ownerUserId: "owner_1",
      botId: "bot_1",
      publicShareToken: shareToken,
      type: "page",
      title: "Shared HTML",
      createdAt: "2026-08-24T00:00:00.000Z",
    })

    const resolveRes = await app.request(
      "https://alook.ai/api/community/pages/public-resolve",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PAGE_HOST_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token: shareToken }),
      },
      env,
    )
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
    const viewerData = (await viewerTokenRes.json()) as {
      directUrl: string
      title: string
    }
    expect(viewerData.directUrl).toMatch(/^https:\/\/alook\.page\//)
    expect(viewerData.title).toBe("Shared HTML")
  })

  it("grants owner-identity edit access (without share management) for work_thread_machine actors in resolveDocAccess and pages routes", async () => {
    const access = await resolveDocAccess(
      {} as Database,
      "page_doc_1",
      {
        kind: "work_thread_machine",
        userId: "owner_1",
        ownerUserId: "owner_1",
        machineId: "machine_1",
        workThreadId: "wt_1",
      },
    )
    expect(access).toMatchObject({
      page: { id: "page_doc_1", ownerUserId: "owner_1" },
      canEdit: true,
      canManageShare: false,
    })

    await env.COMMUNITY_MEDIA.put("docs/page_doc_1/content.md", "# Launch Notes\n\nHello")
    mockResolveWorkThreadMachineActor.mockResolvedValue({
      kind: "work_thread_machine",
      actor: {
        kind: "work_thread_machine",
        userId: "owner_1",
        ownerUserId: "owner_1",
        machineId: "machine_1",
        workThreadId: "wt_1",
      },
    })

    const readable = await app.request(
      "https://alook.ai/api/community/pages/page_doc_1/doc",
      {
        method: "GET",
        headers: {
          Authorization: "Bearer cmk_work_thread_machine_token",
          "X-Work-Thread-Id": "wt_1",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      env,
    )
    expect(readable.status).toBe(200)
    const docBody = (await readable.json()) as { canEdit: boolean; canManageShare: boolean; etag: string }
    expect(docBody.canEdit).toBe(true)
    expect(docBody.canManageShare).toBe(false)

    const editableWrite = await app.request(
      "https://alook.ai/api/community/pages/page_doc_1/doc",
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer cmk_work_thread_machine_token",
          "X-Work-Thread-Id": "wt_1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ markdown: "# Launch Notes\n\nUpdated", ifMatch: docBody.etag }),
      },
      env,
    )
    expect(editableWrite.status).toBe(200)

    const forbiddenShare = await app.request(
      "https://alook.ai/api/community/pages/page_doc_1/share",
      {
        method: "PATCH",
        headers: {
          Authorization: "Bearer cmk_work_thread_machine_token",
          "X-Work-Thread-Id": "wt_1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ publicAccess: true }),
      },
      env,
    )
    expect(forbiddenShare.status).toBe(403)

    // work_thread_machine POST /pages enforces 1:1 DM non-forwarding (getBotAttachableAttachmentById returns null)
    q.communityPage.getReadableResource.mockResolvedValueOnce(null)
    q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce(null)
    const wtHumanCreate = await app.request(
      "https://alook.ai/api/community/pages",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmk_work_thread_machine_token",
          "X-Work-Thread-Id": "wt_1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ archiveAttachmentId: "att_human_dm_doc", type: "docs" }),
      },
      env,
    )
    expect(wtHumanCreate.status).toBe(403)
    await expect(wtHumanCreate.json()).resolves.toMatchObject({
      code: "ATTACHMENT_FORWARD_FORBIDDEN",
      hint: expect.stringContaining("1:1 DM attachments cannot be forwarded outward"),
    })
    expect(q.communityAttachment.getBotAttachableAttachmentById).toHaveBeenLastCalledWith(
      expect.anything(),
      "att_human_dm_doc",
      "owner_1",
      { ownUploadScope: "work_thread" },
    )

    // work_thread_machine CANNOT edit OTHER user's collaborative Docs/Slides (canEdit: false -> 403)
    const otherUserDoc = {
      id: "page_other_doc",
      artifactId: "doc_other",
      archiveAttachmentId: "att_other",
      ownerUserId: "other_user_2",
      botId: "other_user_2",
      publicShareToken: null,
      type: "docs",
      title: "Other User Doc",
      createdAt: "2026-12-16T05:00:00.000Z",
    }
    q.communityPage.getReadableResource.mockResolvedValueOnce(otherUserDoc)
    const crossTenantAccess = await resolveDocAccess(
      {} as never,
      "page_other_doc",
      { kind: "work_thread_machine", userId: "owner_1", ownerUserId: "owner_1" },
    )
    expect(crossTenantAccess).toEqual({
      page: otherUserDoc,
      canEdit: false,
      canManageShare: false,
    })

    q.communityPage.getReadableResource.mockResolvedValueOnce(otherUserDoc)
    const crossTenantPut = await app.request(
      "https://alook.ai/api/community/pages/page_other_doc/doc",
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer cmk_work_thread_machine_token",
          "X-Work-Thread-Id": "wt_1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ markdown: "# Hijacked", ifMatch: "etag-1" }),
      },
      env,
    )
    expect(crossTenantPut.status).toBe(403)

    // work_thread_machine CANNOT delete any page (403)
    const wtDelete = await app.request(
      "https://alook.ai/api/community/pages/page_doc_1",
      {
        method: "DELETE",
        headers: {
          Authorization: "Bearer cmk_work_thread_machine_token",
          "X-Work-Thread-Id": "wt_1",
        },
      },
      env,
    )
    expect(wtDelete.status).toBe(403)
  })

  it("supports slides read/write preserving theme.css, page-scoped asset upload/immutable read, and R2 cascade delete", async () => {
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
      "base64",
    )
    const slidesPage = {
      id: "page_slides_1",
      artifactId: "sld_1",
      archiveAttachmentId: "att_slides_1",
      ownerUserId: "owner_1",
      botId: "bot_1",
      publicShareToken: null,
      type: "slides",
      title: "Launch Deck",
      createdAt: "2026-12-16T05:00:00.000Z",
    }
    q.communityPage.getReadablePage.mockResolvedValue(slidesPage)
    q.communityPage.getReadableResource.mockResolvedValue(slidesPage)
    q.communityPage.getOwnedPage.mockResolvedValue(slidesPage)
    q.communityPage.deleteOwnedPage.mockResolvedValue({ id: slidesPage.id })

    await env.COMMUNITY_MEDIA.put("docs/page_slides_1/content.md", "<!-- theme: noir -->\n\n# Launch Deck")
    await env.COMMUNITY_MEDIA.put("pages/page_slides_1/theme.css", ":root { --slide-accent: #C84B31; }")

    const getRes = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1/doc",
      { method: "GET", headers: { Cookie: humanCookie(), [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } },
      env,
    )
    expect(getRes.status).toBe(200)
    const initial = (await getRes.json()) as { type: string; markdown: string; themeCss?: string; etag: string }
    expect(initial.type).toBe("slides")
    expect(initial.themeCss).toBe(":root { --slide-accent: #C84B31; }")

    // Human Markdown edit omitting themeCss MUST preserve existing theme.css
    const putPreserve = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1/doc",
      {
        method: "PUT",
        headers: {
          Cookie: humanCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ markdown: "<!-- theme: noir -->\n\n# Launch Deck\n\n---\n\n## Slide 2", ifMatch: initial.etag }),
      },
      env,
    )
    expect(putPreserve.status).toBe(200)
    const preserved = (await putPreserve.json()) as { themeCss?: string; etag: string }
    expect(preserved.themeCss).toBe(":root { --slide-accent: #C84B31; }")

    // Reject non-image SVG upload (415)
    const badAsset = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1/assets",
      {
        method: "POST",
        headers: { Cookie: humanCookie(), "Content-Type": "image/svg+xml", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
        body: "<svg onload=alert(1)/>",
      },
      env,
    )
    expect(badAsset.status).toBe(415)

    // Reject POST /:id/assets without contract header (400)
    const uploadWithoutHeader = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1/assets",
      {
        method: "POST",
        headers: { Cookie: humanCookie(), "Content-Type": "image/png" },
        body: png1x1,
      },
      env,
    )
    expect(uploadWithoutHeader.status).toBe(400)

    // Upload valid PNG asset
    const uploadAsset = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1/assets",
      {
        method: "POST",
        headers: { Cookie: humanCookie(), "Content-Type": "image/png", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
        body: png1x1,
      },
      env,
    )
    expect(uploadAsset.status).toBe(201)
    const assetJson = (await uploadAsset.json()) as { path: string; name: string; contentType: string; url: string }
    expect(assetJson.path).toMatch(/^\.\/assets\/[0-9a-f]{16}\.png$/)
    expect(assetJson.contentType).toBe("image/png")

    // Browser <img> GET & HEAD without X-Alook-Community-Contract header MUST succeed (200 + bytes + private immutable cache)
    const browserReadAsset = await app.request(
      `https://alook.ai${assetJson.url}?sourceMessageId=msg_1`,
      { method: "GET", headers: { Cookie: humanCookie() } },
      env,
    )
    expect(browserReadAsset.status).toBe(200)
    expect(browserReadAsset.headers.get("cache-control")).toBe("private, max-age=31536000, immutable")
    expect(browserReadAsset.headers.get("content-type")).toBe("image/png")
    expect(browserReadAsset.headers.get("vary")).toContain("Authorization")
    expect(new Uint8Array(await browserReadAsset.arrayBuffer())).toEqual(new Uint8Array(png1x1))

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

    // Serve asset with private immutable Cache-Control (B3) + 304 on If-None-Match (without contract header)
    const assetEtag = browserReadAsset.headers.get("etag")!
    const cachedAsset = await app.request(
      `https://alook.ai${assetJson.url}`,
      { method: "GET", headers: { Cookie: humanCookie(), "If-None-Match": assetEtag } },
      env,
    )
    expect(cachedAsset.status).toBe(304)

    // B4: Oversized UTF-8 themeCss (> 64 KiB bytes, < 64K UTF-16 chars) rejected BEFORE mutating content.md
    const beforeMd = await (await env.COMMUNITY_MEDIA.get("docs/page_slides_1/content.md"))!.text()
    const oversizedUtf8Css = `:root{--x:"${"\u00e9".repeat(35_000)}"}`
    const badThemeRes = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1/doc",
      {
        method: "PUT",
        headers: { Cookie: humanCookie(), "Content-Type": "application/json", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
        body: JSON.stringify({ markdown: "# Should Not Persist", themeCss: oversizedUtf8Css, ifMatch: preserved.etag }),
      },
      env,
    )
    expect(badThemeRes.status).toBe(400)
    expect(await (await env.COMMUNITY_MEDIA.get("docs/page_slides_1/content.md"))!.text()).toBe(beforeMd)

    // P2: 409 conflict snapshot includes themeCss (tested directly against pagesRoutes before contract-envelope wrapping)
    const conflictRes = await pagesRoutes.request(
      "https://alook.ai/page_slides_1/doc",
      {
        method: "PUT",
        headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: "# Stale", ifMatch: "wrong_etag" }),
      },
      env,
    )
    expect(conflictRes.status).toBe(409)
    const conflictJson = (await conflictRes.json()) as { current?: { themeCss?: string } }
    expect(conflictJson.current?.themeCss).toBe(":root { --slide-accent: #C84B31; }")

    // B4: Clearing themeCss with unchanged Markdown invalidates composite HTTP ETag (no stale 304)
    const beforeClearGet = await pagesRoutes.request(
      "https://alook.ai/page_slides_1/doc",
      { method: "GET", headers: { Cookie: humanCookie() } },
      env,
    )
    const compositeBeforeClear = beforeClearGet.headers.get("etag")!
    expect(compositeBeforeClear).toContain(":")
    const cachedBeforeClear = await pagesRoutes.request(
      "https://alook.ai/page_slides_1/doc",
      { method: "GET", headers: { Cookie: humanCookie(), "If-None-Match": compositeBeforeClear } },
      env,
    )
    expect(cachedBeforeClear.status).toBe(304)
    const clearedRes = await pagesRoutes.request(
      "https://alook.ai/page_slides_1/doc",
      {
        method: "PUT",
        headers: { Cookie: humanCookie(), "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: beforeMd, themeCss: null, ifMatch: preserved.etag }),
      },
      env,
    )
    expect(clearedRes.status).toBe(200)
    expect(clearedRes.headers.get("etag")).not.toBe(compositeBeforeClear)
    const afterClearGet = await pagesRoutes.request(
      "https://alook.ai/page_slides_1/doc",
      { method: "GET", headers: { Cookie: humanCookie(), "If-None-Match": compositeBeforeClear } },
      env,
    )
    expect(afterClearGet.status).toBe(200)
    expect(((await afterClearGet.json()) as { themeCss?: string }).themeCss).toBeUndefined()

    // B2: Reject asset upload/read on type:"docs" pages to prevent R2 orphans
    q.communityPage.getReadableResource.mockResolvedValueOnce({ ...slidesPage, id: "page_doc_only", type: "docs" })
    const docAssetUpload = await app.request(
      "https://alook.ai/api/community/pages/page_doc_only/assets",
      { method: "POST", headers: { Cookie: humanCookie(), "Content-Type": "image/png", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, body: png1x1 },
      env,
    )
    expect(docAssetUpload.status).toBe(400)
    q.communityPage.getReadableResource.mockResolvedValueOnce({ ...slidesPage, id: "page_doc_only", type: "docs" })
    const docAssetGet = await app.request(
      `https://alook.ai/api/community/pages/page_doc_only/assets/${assetJson.name}`,
      { method: "GET", headers: { Cookie: humanCookie(), [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } },
      env,
    )
    expect(docAssetGet.status).toBe(404)

    // Reject readonly asset upload (403)
    q.communityPage.getReadableResource.mockResolvedValueOnce({ ...slidesPage, ownerUserId: "other_owner" })
    q.communityPage.listReadablePageChannels.mockResolvedValueOnce([])
    const roAssetUpload = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1/assets",
      { method: "POST", headers: { Cookie: humanCookie(), "Content-Type": "image/png", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, body: png1x1 },
      env,
    )
    expect(roAssetUpload.status).toBe(403)

    // Reject path traversal asset name
    const badName = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1/assets/..evil.png",
      { method: "GET", headers: { Cookie: humanCookie(), [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } },
      env,
    )
    expect(badName.status).toBe(400)

    // Slides support 16:10 covers via PUT/GET /:id/cover (with non-member 404), while Docs still reject covers
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    const coverOnSlides = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1/cover",
      { method: "PUT", headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "image/png", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, body: png1x1 },
      env,
    )
    expect(coverOnSlides.status).toBe(200)
    await expect(coverOnSlides.json()).resolves.toMatchObject({ id: "page_slides_1" })
    expect(await env.COMMUNITY_MEDIA.get("page-covers/page_slides_1")).not.toBeNull()

    const slidesCoverGet = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1/cover?sourceMessageId=msg_slides_1",
      { method: "GET", headers: { Cookie: humanCookie() } },
      env,
    )
    expect(slidesCoverGet.status).toBe(200)
    expect(slidesCoverGet.headers.get("content-type")).toBe("image/png")
    expect(new Uint8Array(await slidesCoverGet.arrayBuffer())).toEqual(new Uint8Array(png1x1))

    // Non-member cannot read Slides cover (404)
    q.communityPage.getReadablePage.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const nonMemberSlidesCover = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1/cover?sourceMessageId=msg_slides_1",
      { method: "GET", headers: { Cookie: humanCookie() } },
      env,
    )
    expect(nonMemberSlidesCover.status).toBe(404)

    // Docs still reject PUT /:id/cover (400) and return 404 on GET /:id/cover
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    q.communityPage.getOwnedPage.mockResolvedValueOnce({ ...slidesPage, id: "page_doc_only", type: "docs" })
    const coverOnDocs = await app.request(
      "https://alook.ai/api/community/pages/page_doc_only/cover",
      { method: "PUT", headers: { Authorization: "Bearer crk_bot_tok", "Content-Type": "image/png", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, body: png1x1 },
      env,
    )
    expect(coverOnDocs.status).toBe(400)
    await env.COMMUNITY_MEDIA.put("page-covers/page_doc_only", png1x1)
    q.communityPage.getReadablePage.mockResolvedValueOnce({ ...slidesPage, id: "page_doc_only", type: "docs" })
    const docsCoverGet = await app.request(
      "https://alook.ai/api/community/pages/page_doc_only/cover?sourceMessageId=msg_doc_1",
      { method: "GET", headers: { Cookie: humanCookie() } },
      env,
    )
    expect(docsCoverGet.status).toBe(404)

    // Cascade delete removes content.md, theme.css, assets/*, and Slides cover
    const delRes = await app.request(
      "https://alook.ai/api/community/pages/page_slides_1",
      { method: "DELETE", headers: { Cookie: humanCookie(), [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } },
      env,
    )
    expect(delRes.status).toBe(200)
    expect(await env.COMMUNITY_MEDIA.get("docs/page_slides_1/content.md")).toBeNull()
    expect(await env.COMMUNITY_MEDIA.get("pages/page_slides_1/theme.css")).toBeNull()
    expect(await env.COMMUNITY_MEDIA.get(`pages/page_slides_1/assets/${assetJson.name}`)).toBeNull()
    expect(await env.COMMUNITY_MEDIA.get("page-covers/page_slides_1")).toBeNull()
  })

  it("updates static HTML Pages in place via PUT /api/community/pages/:id while enforcing auth, type, ownership, and payload checks", async () => {
    // 1. Human actor rejected with 403 BEFORE body parsing.
    const humanRes = await app.request(
      "https://alook.ai/api/community/pages/page_html_1",
      {
        method: "PUT",
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: "{not-json",
      },
      env,
    )
    expect(humanRes.status).toBe(403)

    // 2. Bot actor with invalid payload -> 400.
    mockResolveBotActor.mockResolvedValue({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
    const badBody = await app.request(
      "https://alook.ai/api/community/pages/page_html_1",
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ archiveAttachmentId: "att_v2", extra: true }),
      },
      env,
    )
    expect(badBody.status).toBe(400)

    // 3. Missing / cross-owner page -> 404.
    q.communityPage.getOwnedPage.mockResolvedValueOnce(null)
    const missing = await app.request(
      "https://alook.ai/api/community/pages/page_other",
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ archiveAttachmentId: "att_v2" }),
      },
      env,
    )
    expect(missing.status).toBe(404)

    // 4. Non-static page (docs) -> 400.
    q.communityPage.getOwnedPage.mockResolvedValueOnce({
      id: "page_doc_1",
      artifactId: "doc_1",
      archiveAttachmentId: "att_doc_1",
      ownerUserId: "owner_1",
      botId: "bot_1",
      publicShareToken: null,
      type: "docs",
      title: "Doc",
      createdAt: "2026-08-24T00:00:00.000Z",
    })
    const wrongType = await app.request(
      "https://alook.ai/api/community/pages/page_doc_1",
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ archiveAttachmentId: "att_v2" }),
      },
      env,
    )
    expect(wrongType.status).toBe(400)

    // 5. Happy path: updates static HTML Page in place preserving page_id and returning updated embed.
    const htmlPage = {
      id: "page_html_1",
      artifactId: "art_html123456",
      archiveAttachmentId: "att_v1",
      ownerUserId: "owner_1",
      botId: "bot_1",
      publicShareToken: "P".repeat(43),
      type: "page",
      title: "Old Title",
      createdAt: "2026-08-24T00:00:00.000Z",
    }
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

    const okRes = await app.request(
      "https://alook.ai/api/community/pages/page_html_1",
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ archiveAttachmentId: "att_v2", title: "Refreshed Title" }),
      },
      env,
    )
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

    const res = await app.request(
      "https://alook.ai/api/community/pages/page_1/share",
      {
        method: "PATCH",
        headers: { Cookie: humanCookie(), [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), "Content-Type": "application/json" },
        body: JSON.stringify({ publicAccess: false }),
      },
      env,
    )

    expect(res.status).toBe(503)
    expect(callOrder).toEqual(["d1:clear", "invalidate", "d1:restore"])
    expect(capturedBodies[0]?.tokenHash).toMatch(/^[0-9a-f]{24}$/)
    expect(q.communityPage.setPagePublicShareToken).toHaveBeenLastCalledWith(expect.anything(), "page_1", "owner_1", prevToken)
  })

  it("emits page.upload operation event with ownerUserId on bot POST /api/community/pages (ok and error branches)", async () => {
    const writeDataPoint = vi.fn()
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_opted_out", machineId: "m1", isActive: true },
    })
    q.communityPage.getReadableResource.mockResolvedValueOnce({
      id: "page_existing",
      type: "page",
      title: "Demo",
    })
    const res = await app.request(
      "https://alook.ai/api/community/pages",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ archiveAttachmentId: "att_demo" }),
      },
      { ...env, ANALYTICS: { writeDataPoint } } as unknown as ApiEnv,
    )
    expect(res.status).toBe(201)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: ["operation", "page.upload", "owner_opted_out", "api", "server", expect.any(String), "page", "page_upload", "ok", "", ""],
    }))

    writeDataPoint.mockClear()
    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_opted_out", machineId: "m1", isActive: true },
    })
    q.communityPage.getReadableResource.mockResolvedValueOnce(null)
    q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce(null)
    const errRes = await app.request(
      "https://alook.ai/api/community/pages",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ archiveAttachmentId: "att_missing" }),
      },
      { ...env, ANALYTICS: { writeDataPoint } } as unknown as ApiEnv,
    )
    expect(errRes.status).toBe(403)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: ["operation", "page.upload", "owner_opted_out", "api", "server", expect.any(String), "page", "page_upload", "error", "attachment_forward_forbidden", ""],
    }))
  })

  it("honors loopback X-Forwarded-Host for self-hosted public share URLs while prod ignores it", async () => {
    const shareToken = "share_tok_0123456789abcdef0123456789abcde"
    q.communityPage.getOwnedPage.mockResolvedValueOnce({ id: "page_1", artifactId: "art_1", type: "doc", publicShareToken: shareToken })
    const selfRes = await app.request(
      "http://localhost:15214/api/community/pages/page_1/share",
      {
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "X-Forwarded-Host": "localhost:15210",
          "X-Forwarded-Proto": "https",
        },
      },
      { ...env, ALOOK_PUBLIC_SHARE_ORIGIN: "" } as unknown as ApiEnv,
    )
    expect(selfRes.status).toBe(200)
    await expect(selfRes.json()).resolves.toEqual({
      canManage: true,
      publicAccess: true,
      shareUrl: `http://localhost:15210/p/${shareToken}`,
    })

    q.communityPage.getOwnedPage.mockResolvedValueOnce({ id: "page_1", artifactId: "art_1", type: "doc", publicShareToken: shareToken })
    const prodRes = await app.request(
      "https://alook.ai/api/community/pages/page_1/share",
      {
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "X-Forwarded-Host": "localhost:15210",
          "X-Forwarded-Proto": "https",
        },
      },
      { ...env, ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page" } as unknown as ApiEnv,
    )
    expect(prodRes.status).toBe(200)
    await expect(prodRes.json()).resolves.toEqual({
      canManage: true,
      publicAccess: true,
      shareUrl: `https://alook.page/${shareToken}`,
    })
  })

  it("enforces pre-body rate limit (429) and per-page asset cap (409) on POST /api/community/pages/:id/assets while allowing idempotent re-uploads", async () => {
    const pageId = "page_slides_cap"
    q.communityPage.getReadableResource.mockResolvedValue({
      id: pageId,
      artifactId: "art_slides_cap",
      archiveAttachmentId: "att_slides_cap",
      ownerUserId: "owner_1",
      botId: "bot_1",
      publicShareToken: null,
      type: "slides" as const,
      title: "Deck",
      createdAt: "2026-08-24T00:00:00.000Z",
    })
    const png1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
      "base64",
    )
    const png2 = Buffer.concat([png1, Buffer.from([0x00])])
    const postAsset = (body: Uint8Array, headers: Record<string, string> = {
      Cookie: humanCookie(),
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }) =>
      app.request(
        `https://alook.ai/api/community/pages/${pageId}/assets`,
        { method: "POST", headers: { ...headers, "Content-Type": "image/png" }, body },
        env,
      )

    let bodyPulls = 0
    const unconsumedBody = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          bodyPulls += 1
          controller.enqueue(png1)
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
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "image/png",
        },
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

    const firstRes = await postAsset(png1)
    expect(firstRes.status).toBe(201)
    const firstJson = (await firstRes.json()) as { name: string }

    // Idempotent re-upload of an existing asset skips R2 list/put write amplification when within rate limit
    const putSpy = vi.spyOn(env.COMMUNITY_MEDIA, "put")
    putSpy.mockClear()
    expect((await postAsset(png1)).status).toBe(201)
    expect(putSpy).not.toHaveBeenCalled()
    mockCheckRateLimit.mockReset()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })

    // 200 referenced assets in the current Slides markdown enforce 409 PAGE_ASSET_LIMIT_REACHED
    const referencedNames = [firstJson.name]
    for (let i = 0; i < 199; i++) {
      const name = `existing_${i}.png`
      referencedNames.push(name)
      await env.COMMUNITY_MEDIA.put(`pages/${pageId}/assets/${name}`, png1)
    }
    await env.COMMUNITY_MEDIA.put(
      `docs/${pageId}/content.md`,
      referencedNames.map((n) => `![](${`./assets/${n}`})`).join("\n"),
      { httpMetadata: { contentType: "text/markdown; charset=utf-8" } },
    )

    const capRes = await postAsset(png2)
    expect(capRes.status).toBe(409)
    await expect(capRes.json()).resolves.toMatchObject({
      error: { message: "Slides deck reached maximum asset limit" },
    })

    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true },
    })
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
    const botActor = { kind: "bot" as const, actor: { botUserId: "bot_1", ownerUserId: "owner_1", machineId: "m1", isActive: true } }
    const humanHeaders = {
      Cookie: humanCookie(),
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      "Content-Type": "application/json",
    }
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
    const storedPage = {
      id: "page_overlap_1",
      artifactId: "art_overlap_1",
      archiveAttachmentId: "att_overlap_1",
      ownerUserId: "owner_1",
      botId: "bot_1",
      publicShareToken: null,
      type: "page" as const,
      title: "Overlap Test",
      createdAt: "2026-08-24T00:00:00.000Z",
    }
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

    const res = await app.request(
      "https://alook.ai/api/community/pages/page_overlap_1/viewer-token",
      {
        method: "POST",
        headers: {
          Cookie: humanCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      },
      env,
    )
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
})
