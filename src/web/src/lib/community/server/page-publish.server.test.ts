import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ owned: vi.fn(), binding: vi.fn(), resource: vi.fn(), create: vi.fn(), capacity: vi.fn() }))
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return { ...actual, queries: { ...actual.queries,
    communityAttachment: { getOwnedAttachmentById: (...args: unknown[]) => mocks.owned(...args) },
    communityPage: { pageBindingStatement: (...args: unknown[]) => mocks.binding(...args), getReadableResource: (...args: unknown[]) => mocks.resource(...args), createPage: (...args: unknown[]) => mocks.create(...args) },
    productPlan: { ...actual.queries.productPlan, getPageCapacitySummary: (...args: unknown[]) => mocks.capacity(...args) },
  } }
})
import { queries } from "@alook/shared"
import { preparePagePublication, registerPageArchive } from "./page-publish.server"
const host = vi.fn(async (request: Request) => Response.json({ artifactId: new URL(request.url).pathname.split("/").at(-1), type: "page", title: "My Page" }))
const media = vi.fn(async () => ({ body: new Blob(["archive"]).stream(), size: 7 }))
const env = { ALOOK_PAGE_ORIGIN: "https://pages.invalid", ALOOK_PAGE_SERVICE_KEY: "test-key-that-is-at-least-32-bytes", ALOOK_PAGE_HOST: { fetch: host }, COMMUNITY_MEDIA: { get: media } } as unknown as RuntimeEnv
beforeEach(() => { vi.clearAllMocks(); mocks.resource.mockResolvedValue(null); mocks.create.mockImplementation(async (_db, value) => value); mocks.owned.mockResolvedValue({ r2Key: "uploaded", contentType: "application/zip", size: 7 }); mocks.binding.mockReturnValue("binding"); mocks.capacity.mockResolvedValue({ plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 8, ownedCount: 0 }) })
it("registers an owned archive under ownerUserId and repeats registration without reimport or overwriting edits", async () => {
  const result = await registerPageArchive({} as never, env, "owner", "bot", "attachment")
  expect(result.ok).toBe(true)
  expect(mocks.owned).toHaveBeenCalledWith({}, "attachment", "bot")
  if (!result.ok) return
  expect(result.page).toEqual({ kind: "alook_page", id: expect.stringMatching(/^page_[0-9a-f]{32}$/), type: "page", title: "My Page" })
  expect(mocks.create).toHaveBeenCalledWith({}, expect.objectContaining({ id: result.page.id, archiveAttachmentId: "attachment", ownerUserId: "owner", botId: "bot" }))
  expect(mocks.binding).not.toHaveBeenCalled()
  mocks.resource.mockResolvedValue({ ...result.page, ownerUserId: "owner", botId: "bot" })
  expect(await registerPageArchive({} as never, env, "owner", "bot", "attachment")).toEqual(result)
  expect(host).toHaveBeenCalledOnce()
  expect(media).toHaveBeenCalledOnce()
  expect(host.mock.calls[0]![0].headers.get("x-alook-subject")).toBe("owner")
})
it("percent-encodes non-ASCII and emoji titles in the x-alook-title import header", async () => {
  const title = "项目进度看板 🚀" // cjk-fixture
  host.mockImplementationOnce(async (request: Request) => Response.json({
    artifactId: new URL(request.url).pathname.split("/").at(-1),
    type: "page",
    title: decodeURIComponent(request.headers.get("x-alook-title") ?? ""),
  }))
  const result = await registerPageArchive({} as never, env, "owner", "bot", "attachment-unicode", title)
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.page.title).toBe(title)
  expect(host.mock.calls[0]![0].headers.get("x-alook-title")).toBe(encodeURIComponent(title))
})
it("links an authorized reader's existing resource with no archive read or import", async () => {
  mocks.resource.mockResolvedValue({ id: "page_existing", artifactId: "art_live", botId: "original-bot", type: "page", title: "Shared" })
  const result = await preparePagePublication({} as never, "forwarding-bot", "page_existing")
  expect(mocks.resource).toHaveBeenCalledWith({}, "page_existing", "forwarding-bot")
  expect(result.ok && JSON.parse(result.embeds)).toEqual([{ kind: "alook_page", id: "page_existing", type: "page", title: "Shared" }])
  expect(result.ok && result.statements("new-message")).toEqual(["binding"])
  expect(mocks.binding).toHaveBeenCalledWith({}, { id: "page_existing", messageId: "new-message", authorId: "forwarding-bot" })
  expect(media).not.toHaveBeenCalled(); expect(host).not.toHaveBeenCalled()
  mocks.resource.mockResolvedValue(null)
  expect(await preparePagePublication({} as never, "outsider", "page_existing")).toMatchObject({ ok: false, status: 404 })
})
it("does not register when ownership or host publication fails", async () => {
  mocks.owned.mockResolvedValueOnce(null)
  expect(await registerPageArchive({} as never, env, "owner", "bot", "foreign")).toMatchObject({ ok: false, status: 400 })
  expect(host).not.toHaveBeenCalled()
  host.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }))
  expect(await registerPageArchive({} as never, env, "owner", "bot", "attachment")).toMatchObject({ ok: false, status: 503 })
  expect(mocks.create).not.toHaveBeenCalled()
  host.mockResolvedValueOnce(Response.json({ artifactId: "art_bad", type: "docs", title: "Legacy" }))
  expect(await registerPageArchive({} as never, env, "owner", "bot", "attachment")).toMatchObject({ ok: false, status: 503 })
})
it("rejects creation before touching R2 or page-host when the owner reaches their Page limit, while allowing idempotent retries", async () => {
  mocks.capacity.mockResolvedValueOnce({ plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 8, ownedCount: 8 })
  const limited = await registerPageArchive({} as never, env, "owner", "bot", "attachment")
  expect(limited).toMatchObject({
    ok: false,
    status: 409,
    code: "PAGE_LIMIT_REACHED",
    limit: 8,
    ownedCount: 8,
  })
  expect(limited.ok === false && limited.error).toContain("8/8")
  expect(limited.ok === false && limited.error).toContain("Delete an existing Page")
  expect(media).not.toHaveBeenCalled()
  expect(host).not.toHaveBeenCalled()
  expect(mocks.create).not.toHaveBeenCalled()

  mocks.resource.mockResolvedValueOnce({ id: "page_existing", type: "page", title: "Existing" })
  expect(await registerPageArchive({} as never, env, "owner", "bot", "attachment")).toEqual({
    ok: true,
    page: { kind: "alook_page", id: "page_existing", type: "page", title: "Existing" },
  })
})
it("cleans up the imported artifact and returns 409 when a concurrent insert hits the database Page limit trigger", async () => {
  mocks.capacity
    .mockResolvedValueOnce({ plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 8, ownedCount: 7 })
    .mockResolvedValueOnce({ plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 8, ownedCount: 8 })
  mocks.create.mockRejectedValueOnce(new Error("query failed", { cause: new Error("PAGE_LIMIT_REACHED") }))
  const raced = await registerPageArchive({} as never, env, "owner", "bot", "attachment")
  expect(raced).toMatchObject({ ok: false, status: 409, code: "PAGE_LIMIT_REACHED", limit: 8, ownedCount: 8 })
  expect(host).toHaveBeenCalledTimes(2)
  const cleanupReq = host.mock.calls[1]![0] as Request
  expect(cleanupReq.method).toBe("DELETE")
  expect(new URL(cleanupReq.url).pathname).toMatch(/^\/alook\/resources\/art_[0-9a-f]{32}$/)
  expect(cleanupReq.headers.get("x-alook-subject")).toBe("owner")
})
it("fails closed with 503 when Page quota entitlement data is unavailable", async () => {
  mocks.capacity.mockRejectedValueOnce(new queries.productPlan.ProductEntitlementUnavailableError("pages.max", "entitlement_missing"))
  expect(await registerPageArchive({} as never, env, "owner", "bot", "attachment")).toMatchObject({
    ok: false,
    status: 503,
    code: "PAGE_LIMIT_UNAVAILABLE",
  })
  expect(media).not.toHaveBeenCalled()
  expect(host).not.toHaveBeenCalled()
})
