import { afterEach, describe, expect, it, vi } from "vitest"
import { ApiError } from "@/lib/errors"
import * as apiClient from "@/lib/api/client"
import {
  AlookDocConflictError,
  buildPageCoverUrl,
  classifyPageViewerError,
  describePageType,
  extractAlookPagesFromEmbeds,
  fetchDocContent,
  fetchPageViewerToken,
  resolvePageHostPreconnectOrigin,
  saveDocContent,
  type AlookDocPayload,
} from "./open-artifact"

describe("open-artifact", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("extracts deduplicated alook_page embeds including game type and preserves unrelated embeds", () => {
    const page1 = { kind: "alook_page", id: "pg_1", type: "page", title: "Launch brief", excerpt: "  Summary text  " }
    const page1Dup = { kind: "alook_page", id: "pg_1", type: "page", title: "Launch brief" }
    const game1 = { kind: "alook_page", id: "pg_game", type: "game", title: "Starlight Rally" }
    const pageInvalid = { kind: "alook_page", id: "", type: "page", title: "Broken" }
    const pageBadExcerpt = {
      kind: "alook_page",
      id: "pg_bad_ex",
      type: "docs",
      title: "Too long",
      excerpt: "x".repeat(241),
    }
    const pageNonStringId = { kind: "alook_page", id: 123, type: "page", title: "Bad id" }
    const link = { title: "Docs", url: "https://example.com" }

    expect(extractAlookPagesFromEmbeds(undefined)).toEqual({ pages: [], otherEmbeds: [] })
    expect(extractAlookPagesFromEmbeds([])).toEqual({ pages: [], otherEmbeds: [] })

    const result = extractAlookPagesFromEmbeds([
      page1,
      page1Dup,
      game1,
      pageInvalid,
      pageBadExcerpt,
      pageNonStringId,
      link,
    ])
    expect(result.pages).toEqual([
      { kind: "alook_page", id: "pg_1", type: "page", title: "Launch brief", excerpt: "Summary text" },
      game1,
    ])
    expect(result.otherEmbeds).toEqual([link])
  })

  it("classifies 401, 404/403/410, 503, and generic errors cleanly", () => {
    expect(classifyPageViewerError(new ApiError("Unauthorized", 401))).toMatchObject({
      kind: "unauthenticated",
      retryable: false,
    })
    expect(classifyPageViewerError(new ApiError("Not found", 404))).toMatchObject({
      kind: "revoked",
      retryable: false,
    })
    expect(classifyPageViewerError(new ApiError("Unavailable", 503))).toMatchObject({
      kind: "unavailable",
      title: "Page temporarily unavailable",
      retryable: true,
    })
    expect(classifyPageViewerError(new Error("Network down"))).toMatchObject({
      kind: "error",
      description: "Something went wrong while opening this page. Try again in a moment.",
      retryable: true,
    })
  })

  it("describes page, doc, slides, dashboard, and game artifact types accurately", () => {
    expect(describePageType("docs")).toEqual({ kind: "docs", label: "Doc" })
    expect(describePageType("slides")).toEqual({ kind: "slides", label: "Slides" })
    expect(describePageType("dashboard")).toEqual({ kind: "dashboard", label: "Dashboard" })
    expect(describePageType("skill")).toEqual({ kind: "skill", label: "Skill" })
    expect(describePageType("game")).toEqual({ kind: "game", label: "Game" })
    expect(describePageType("page")).toEqual({ kind: "page", label: "Page" })
    expect(describePageType("")).toEqual({ kind: "page", label: "Page" })
  })

  it("builds encoded page cover URLs with optional sourceMessageId", () => {
    expect(buildPageCoverUrl("pg/1")).toBe("/api/community/pages/pg%2F1/cover")
    expect(buildPageCoverUrl("pg_1", "  ")).toBe("/api/community/pages/pg_1/cover")
    expect(buildPageCoverUrl("pg_1", " msg/42 ")).toBe("/api/community/pages/pg_1/cover?sourceMessageId=msg%2F42")
  })

  it("calls POST /api/community/pages/:id/viewer-token with optional sourceMessageId and validates the payload", async () => {
    const spy = vi.spyOn(apiClient, "apiFetch").mockResolvedValue({
      embedUrl: "https://art-1.alook.page/_p/v1/sig/index.html",
      directUrl: "https://art-1.alook.page/_p/v1/sig/index.html",
      allowedOrigins: ["https://art-1.alook.page"],
      expiresAt: "2026-11-27T13:00:00Z",
    })

    const res = await fetchPageViewerToken("pg/1")
    expect(spy).toHaveBeenCalledWith("/api/community/pages/pg%2F1/viewer-token", {
      method: "POST",
      signal: undefined,
    })
    expect(res.directUrl).toBe("https://art-1.alook.page/_p/v1/sig/index.html")

    await fetchPageViewerToken("pg_1", { sourceMessageId: " msg_42 " })
    expect(spy).toHaveBeenLastCalledWith("/api/community/pages/pg_1/viewer-token", {
      method: "POST",
      body: JSON.stringify({ sourceMessageId: "msg_42" }),
      signal: undefined,
    })

    spy.mockResolvedValueOnce({
      embedUrl: "https://art-game.alook.page/_p/v1/sig/index.html",
      directUrl: "https://art-game.alook.page/_p/v1/sig/index.html",
      allowedOrigins: ["https://art-game.alook.page"],
      expiresAt: "2026-11-27T13:00:00Z",
      isLive: true,
      liveTicket: "ticket_live_1",
      viewer: { id: "u_1", name: "Gus", avatarUrl: null },
    })
    const liveRes = await fetchPageViewerToken("pg_game")
    expect(liveRes.isLive).toBe(true)
    expect(liveRes.liveTicket).toBe("ticket_live_1")
    expect(liveRes.viewer).toEqual({ id: "u_1", name: "Gus", avatarUrl: null })
  })

  it("resolves Page host preconnect origin from explicit env or production alook.ai hostnames only", () => {
    expect(resolvePageHostPreconnectOrigin({ envOrigin: "https://pages.staging.invalid" })).toBe("https://pages.staging.invalid")
    expect(resolvePageHostPreconnectOrigin({ envOrigin: "javascript:alert(1)" })).toBeNull()
    expect(resolvePageHostPreconnectOrigin({ hostname: "alook.ai" })).toBe("https://page.alook.ai")
    expect(resolvePageHostPreconnectOrigin({ hostname: "alook.ai." })).toBe("https://page.alook.ai")
    expect(resolvePageHostPreconnectOrigin({ hostname: "app.alook.ai" })).toBe("https://page.alook.ai")
    expect(resolvePageHostPreconnectOrigin({ hostname: "app.alook.ai.." })).toBe("https://page.alook.ai")
    expect(resolvePageHostPreconnectOrigin({ hostname: "alook.page." })).toBeNull()
    expect(resolvePageHostPreconnectOrigin({ hostname: "art-1.alook.page." })).toBeNull()
    expect(resolvePageHostPreconnectOrigin({ hostname: "localhost" })).toBeNull()
    expect(resolvePageHostPreconnectOrigin({ hostname: "evil-alook.ai" })).toBeNull()
    expect(resolvePageHostPreconnectOrigin({ hostname: "evil-alook.ai." })).toBeNull()
  })

  it("sends If-None-Match in fetchDocContent and returns fallback on 304 Not Modified", async () => {
    const fallback: AlookDocPayload = {
      id: "pg_dash_1",
      type: "dashboard",
      title: "Live Pulse",
      markdown: "{}",
      etag: "etag-1",
      updatedAt: "2026-12-26T12:00:00.000Z",
      canEdit: false,
      canManageShare: true,
    }
    const spy = vi.spyOn(apiClient, "apiFetch")
      .mockRejectedValueOnce(new ApiError("Not Modified", 304))
      .mockRejectedValueOnce(new ApiError("Not Modified", 304))
      .mockRejectedValueOnce(new ApiError("Server Error", 500))

    expect(await fetchDocContent("pg_dash_1", { ifNoneMatch: "etag-1", fallback })).toBe(fallback)
    expect(spy).toHaveBeenNthCalledWith(
      1,
      "/api/community/pages/pg_dash_1/doc",
      { headers: { "If-None-Match": '"etag-1"' }, signal: undefined },
    )
    await expect(fetchDocContent("pg_dash_1", { ifNoneMatch: 'W/"etag-1"' })).rejects.toThrow("Not Modified")
    expect(spy).toHaveBeenNthCalledWith(
      2,
      "/api/community/pages/pg_dash_1/doc",
      { headers: { "If-None-Match": 'W/"etag-1"' }, signal: undefined },
    )
    await expect(fetchDocContent("pg_dash_1", { fallback })).rejects.toThrow("Server Error")
  })

  it("refetches latest doc snapshot in saveDocContent when 409 omits current and tolerates refetch error", async () => {
    const conflictRes = () => Response.json({ code: "DOC_ETAG_CONFLICT", error: "Conflict" }, { status: 409 })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(conflictRes()).mockResolvedValueOnce(conflictRes()))
    vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce({
        id: "pg_1", type: "docs", title: "Latest", markdown: "# new", themeCss: "h1{}",
        doc: { type: "doc", content: [] }, headings: [{ id: "h1", level: 1, text: "new" }],
        etag: "e2", updatedAt: "2026-12-26T12:00:00.000Z", updatedBy: "u2",
        canEdit: true, canManageShare: true,
      })
      .mockRejectedValueOnce(new Error("offline"))

    const err1 = await saveDocContent("pg_1", { markdown: "# old", ifMatch: "e1" }).catch((e) => e)
    expect(err1).toBeInstanceOf(AlookDocConflictError)
    expect((err1 as AlookDocConflictError).current).toMatchObject({
      title: "Latest", etag: "e2", themeCss: "h1{}", updatedBy: "u2",
    })
    const err2 = await saveDocContent("pg_1", { markdown: "# old", ifMatch: "e1" }).catch((e) => e)
    expect(err2).toBeInstanceOf(AlookDocConflictError)
    expect((err2 as AlookDocConflictError).current).toBeUndefined()
  })
})
