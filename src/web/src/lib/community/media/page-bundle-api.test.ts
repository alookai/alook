import { afterEach, describe, expect, it, vi } from "vitest"
import { webInternalTransport, webSdk } from "@/lib/alook-sdk"
import { ApiError } from "@/lib/errors"
import {
  buildPageAssetUrl,
  deletePageBundleAsset,
  extractLeadingSkillFrontmatter,
  fetchPageBundleAssetText,
  listOwnedSkillPages,
  PageAssetConflictError,
  prependSkillFrontmatter,
  revokePageShareWriter,
  savePageBundleAssetText,
} from "./page-bundle-api"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("page-bundle-api", () => {
  it("validates safe asset paths and builds asset URLs with optional sourceMessageId", () => {
    expect(() => buildPageAssetUrl("pg_1", "../secret.txt")).toThrow(/Invalid page asset path/)
    expect(() => buildPageAssetUrl("pg_1", "")).toThrow(/Invalid page asset path/)
    expect(buildPageAssetUrl("pg_1", "scripts/run.py")).toBe(
      "/api/community/pages/pg_1/assets/scripts/run.py",
    )
    expect(buildPageAssetUrl("pg_1", "scripts/run.py", "msg_9")).toBe(
      "/api/community/pages/pg_1/assets/scripts/run.py?sourceMessageId=msg_9",
    )
  })

  it("extracts and re-prepends leading YAML frontmatter verbatim across delimiters and CRLF", () => {
    const fm = "---\nname: release-notes-helper\ndescription: Weekly notes\ncustom: kept\n---\n\n"
    expect(extractLeadingSkillFrontmatter(`${fm}# Body`)).toBe(fm)
    expect(extractLeadingSkillFrontmatter("\uFEFF---\r\nname: bom\r\n...\r\n# Body")).toBe(
      "---\nname: bom\n...\n\n",
    )
    expect(extractLeadingSkillFrontmatter("# Plain markdown without frontmatter")).toBe("")
    expect(extractLeadingSkillFrontmatter("---\nunclosed: true\n# Body")).toBe("")

    expect(prependSkillFrontmatter("---\nname: sk\n---\n\n", "# Updated")).toBe(
      "---\nname: sk\n---\n\n# Updated",
    )
    expect(prependSkillFrontmatter("---\nname: sk\n---\n\n", "---\nname: already\n---\n\n# Body")).toBe(
      "---\nname: already\n---\n\n# Body",
    )
    expect(prependSkillFrontmatter("", "# Plain")).toBe("# Plain")
  })

  it("exercises webInternalTransport.fetchPageAssetRaw and savePageAssetRaw directly", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("print('raw')", { status: 200 }))
      .mockResolvedValueOnce(new Response("{}", { status: 201 }))

    const readRes = await webInternalTransport.fetchPageAssetRaw(
      "/api/community/pages/pg_1/assets/scripts/run.py",
    )
    expect(await readRes.text()).toBe("print('raw')")
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("/api/community/pages/pg_1/assets/scripts/run.py"),
      expect.objectContaining({ credentials: "include" }),
    )

    const form = new FormData()
    form.set("path", "scripts/run.py")
    const saveRes = await webInternalTransport.savePageAssetRaw(
      "/api/community/pages/pg_1/assets",
      form,
    )
    expect(saveRes.status).toBe(201)
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("/api/community/pages/pg_1/assets"),
      expect.objectContaining({ method: "POST", body: form, credentials: "include" }),
    )
  })

  it("lists owned skill pages via webSdk.pages.list", async () => {
    const spy = vi.spyOn(webSdk.pages, "list").mockResolvedValue({
      pages: [{ id: "pg_sk", type: "skill", title: "Release Helper", excerpt: "Drafts notes" }],
    })
    const pages = await listOwnedSkillPages({ limit: 25 })
    expect(spy).toHaveBeenCalledWith(
      { type: "skill", limit: 25, includeExcerpt: true },
      { signal: undefined },
    )
    expect(pages).toEqual([
      { id: "pg_sk", type: "skill", title: "Release Helper", excerpt: "Drafts notes" },
    ])
  })

  it("fetches raw asset text, strips weak/quoted ETag headers, and throws ApiError on failure", async () => {
    vi.spyOn(webInternalTransport, "fetchPageAssetRaw")
      .mockResolvedValueOnce(
        new Response("print('ok')", { status: 200, headers: { etag: 'W/"abc-123"' } }),
      )
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))

    const ok = await fetchPageBundleAssetText("pg_1", "scripts/run.py", { sourceMessageId: "m1" })
    expect(ok).toEqual({ text: "print('ok')", etag: "abc-123" })
    await expect(fetchPageBundleAssetText("pg_1", "scripts/missing.py")).rejects.toBeInstanceOf(ApiError)
  })

  it("saves asset text via multipart POST and maps 409 asset_etag_conflict or ApiError", async () => {
    const spy = vi.spyOn(webInternalTransport, "savePageAssetRaw")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ path: "scripts/run.py", size: 42, etag: "etag-2" }), { status: 201 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: "Modified elsewhere", code: "asset_etag_conflict", etag: "etag-9" }),
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }),
      )

    const saved = await savePageBundleAssetText("pg_1", {
      path: "scripts/run.py",
      text: "print(1)",
      contentType: "text/x-python",
      ifMatch: "etag-1",
      sourceMessageId: "m1",
    })
    expect(saved).toEqual({ path: "scripts/run.py", size: 42, etag: "etag-2" })
    expect(spy).toHaveBeenCalledWith(
      "/api/community/pages/pg_1/assets?sourceMessageId=m1",
      expect.any(FormData),
    )

    await expect(
      savePageBundleAssetText("pg_1", { path: "scripts/run.py", text: "x", ifMatch: "etag-1" }),
    ).rejects.toMatchObject({
      name: "PageAssetConflictError",
      status: 409,
      code: "asset_etag_conflict",
      currentEtag: "etag-9",
    })
    expect(new PageAssetConflictError("x", "e").currentEtag).toBe("e")

    await expect(
      savePageBundleAssetText("pg_1", { path: "scripts/run.py", text: "x" }),
    ).rejects.toBeInstanceOf(ApiError)
  })

  it("delegates deletePageBundleAsset and revokePageShareWriter to webSdk.pages", async () => {
    const delSpy = vi.spyOn(webSdk.pages, "deleteAsset").mockResolvedValue(undefined)
    const revSpy = vi.spyOn(webSdk.pages, "revokeWriter").mockResolvedValue({
      removed: true,
      writers: [{ userId: "u_2", handle: "toni#1234", displayName: "Toni", isBot: true }],
    })

    await deletePageBundleAsset("pg_1", "scripts/run.py", "m1")
    expect(delSpy).toHaveBeenCalledWith("pg_1", "scripts/run.py", "m1")

    const revoked = await revokePageShareWriter("pg_1", "u_1")
    expect(revSpy).toHaveBeenCalledWith("pg_1", "u_1")
    expect(revoked).toEqual({
      removed: true,
      writers: [{ userId: "u_2", handle: "toni#1234", displayName: "Toni", isBot: true }],
    })
  })
})
