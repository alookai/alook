import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const { resolveDocAccess, updatePageTitle, purgePublicDocEdgeCache } = vi.hoisted(() => ({
  resolveDocAccess: vi.fn(),
  updatePageTitle: vi.fn(),
  purgePublicDocEdgeCache: vi.fn(),
}))

vi.mock("@/lib/middleware/auth-policy", () => ({
  withAuth: (_policy: unknown, handler: (req: NextRequest, ctx: unknown) => Promise<Response>) => handler,
}))
vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({}),
}))
vi.mock("@/lib/db", () => ({
  getDb: () => ({}),
  getPrimaryDb: () => ({}),
}))
vi.mock("@alook/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared")>()
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityPage: {
        ...actual.queries.communityPage,
        updatePageTitle,
      },
    },
  }
})
vi.mock("@/lib/community/server/doc-storage.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community/server/doc-storage.server")>()
  return {
    ...actual,
    resolveDocAccess,
    purgePublicDocEdgeCache,
  }
})

import { GET, PUT } from "./route"

function createFakeR2(initial?: { markdown: string; etag: string; metadata?: Record<string, string> }) {
  const store = new Map<string, { body: string; etag: string; customMetadata: Record<string, string> }>()
  let rev = 1
  if (initial) {
    store.set("docs/page_doc1/content.md", {
      body: initial.markdown,
      etag: initial.etag,
      customMetadata: initial.metadata ?? {},
    })
  }
  return {
    store,
    get: vi.fn(async (key: string) => {
      const entry = store.get(key)
      if (!entry) return null
      return {
        etag: entry.etag,
        httpEtag: `"${entry.etag}"`,
        customMetadata: entry.customMetadata,
        text: async () => entry.body,
      }
    }),
    put: vi.fn(async (key: string, value: Uint8Array, options?: { customMetadata?: Record<string, string>; onlyIf?: { etagMatches?: string } }) => {
      const current = store.get(key)
      if (options?.onlyIf?.etagMatches && current?.etag !== options.onlyIf.etagMatches) {
        return null
      }
      rev += 1
      const nextEtag = `etag_v${rev}`
      store.set(key, {
        body: new TextDecoder().decode(value),
        etag: nextEtag,
        customMetadata: options?.customMetadata ?? {},
      })
      return { etag: nextEtag, httpEtag: `"${nextEtag}"` }
    }),
  }
}

describe("/api/community/pages/[id]/doc", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("returns 200 with Markdown + ETag and honors If-None-Match 304", async () => {
    const r2 = createFakeR2({
      markdown: "# Hello\n\nBody text",
      etag: "etag_v1",
      metadata: { updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: "bot_1", excerpt: "Body text" },
    })
    resolveDocAccess.mockResolvedValue({
      page: { id: "page_doc1", type: "docs", title: "Hello", ownerUserId: "user_1", publicShareToken: null, createdAt: "2026-12-10T09:00:00.000Z" },
      canEdit: true,
      canManageShare: true,
    })

    const ctx = {
      actor: { kind: "human" as const, userId: "user_1" },
      params: { id: "page_doc1" },
      env: { DB: {}, COMMUNITY_MEDIA: r2 },
    }

    const res = await (GET as unknown as (req: NextRequest, ctx: unknown) => Promise<Response>)(
      new NextRequest("https://alook.ai/api/community/pages/page_doc1/doc"),
      ctx,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("ETag")).toBe('"etag_v1"')
    const body = await res.json() as Record<string, unknown>
    expect(body).toMatchObject({
      id: "page_doc1",
      type: "docs",
      title: "Hello",
      markdown: "# Hello\n\nBody text",
      etag: "etag_v1",
      canEdit: true,
      canManageShare: true,
      doc: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Body text" }] }],
      },
      headings: [],
    })

    const botRes = await (GET as unknown as (req: NextRequest, ctx: unknown) => Promise<Response>)(
      new NextRequest("https://alook.ai/api/community/pages/page_doc1/doc"),
      { ...ctx, actor: { kind: "bot" as const, userId: "bot_1", ownerUserId: "user_1" } },
    )
    expect(botRes.status).toBe(200)
    const botBody = await botRes.json() as Record<string, unknown>
    expect(botBody.doc).toBeUndefined()
    expect(botBody.headings).toBeUndefined()

    const res304 = await (GET as unknown as (req: NextRequest, ctx: unknown) => Promise<Response>)(
      new NextRequest("https://alook.ai/api/community/pages/page_doc1/doc", {
        headers: { "If-None-Match": '"etag_v1"' },
      }),
      ctx,
    )
    expect(res304.status).toBe(304)
  })

  it("writes atomically with ETag, updates title, purges public share cache, and rejects stale ETag with 409", async () => {
    const r2 = createFakeR2({
      markdown: "# Hello\n\nInitial",
      etag: "etag_v1",
      metadata: { title: "Hello", updatedAt: "2026-12-10T10:00:00.000Z" },
    })
    resolveDocAccess.mockResolvedValue({
      page: {
        id: "page_doc1",
        type: "docs",
        title: "Hello",
        ownerUserId: "user_1",
        publicShareToken: "a".repeat(43),
        createdAt: "2026-12-10T09:00:00.000Z",
      },
      canEdit: true,
      canManageShare: true,
    })
    updatePageTitle.mockResolvedValue({
      id: "page_doc1",
      title: "Updated Title",
      publicShareToken: "a".repeat(43),
    })

    const ctx = {
      actor: { kind: "human" as const, userId: "user_1" },
      params: { id: "page_doc1" },
      env: { DB: {}, COMMUNITY_MEDIA: r2 },
    }

    const okRes = await (PUT as unknown as (req: NextRequest, ctx: unknown) => Promise<Response>)(
      new NextRequest("https://alook.ai/api/community/pages/page_doc1/doc", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Updated Title",
          markdown: "# Updated Title\n\nNew content",
          ifMatch: "etag_v1",
        }),
      }),
      ctx,
    )
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toMatchObject({
      title: "Updated Title",
      etag: "etag_v2",
      markdown: "# Updated Title\n\nNew content",
      doc: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "New content" }] }],
      },
      headings: [],
    })
    expect(updatePageTitle).toHaveBeenCalledWith({}, "page_doc1", "Updated Title")
    expect(purgePublicDocEdgeCache).toHaveBeenCalledWith("a".repeat(43))

    const conflictRes = await (PUT as unknown as (req: NextRequest, ctx: unknown) => Promise<Response>)(
      new NextRequest("https://alook.ai/api/community/pages/page_doc1/doc", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          markdown: "Stale edit",
          ifMatch: "etag_v1",
        }),
      }),
      ctx,
    )
    expect(conflictRes.status).toBe(409)
    await expect(conflictRes.json()).resolves.toMatchObject({
      code: "DOC_ETAG_CONFLICT",
      current: {
        etag: "etag_v2",
        markdown: "# Updated Title\n\nNew content",
        doc: {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "New content" }] }],
        },
        headings: [],
      },
    })
  })

  it("blocks edits when actor has read-only access (403)", async () => {
    const r2 = createFakeR2({ markdown: "# Read only", etag: "etag_v1" })
    resolveDocAccess.mockResolvedValue({
      page: { id: "page_doc1", type: "docs", title: "Read only", ownerUserId: "owner_1", publicShareToken: null, createdAt: "now" },
      canEdit: false,
      canManageShare: false,
    })

    const res = await (PUT as unknown as (req: NextRequest, ctx: unknown) => Promise<Response>)(
      new NextRequest("https://alook.ai/api/community/pages/page_doc1/doc", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: "Attempt", ifMatch: "etag_v1" }),
      }),
      {
        actor: { kind: "human" as const, userId: "blocked_dm_peer" },
        params: { id: "page_doc1" },
        env: { DB: {}, COMMUNITY_MEDIA: r2 },
      },
    )
    expect(res.status).toBe(403)
  })
})
