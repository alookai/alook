import { describe, expect, it } from "vitest";
import {
  AlookDocUpdateSchema,
  AlookPagePublicTokenSchema,
  AlookPageSharePatchSchema,
  deriveDocTitle,
  extractDocExcerpt,
  getAlookPageEmbeds,
} from "./page";

describe("Alook Page wire contract", () => {
  it("extracts valid cards (including optional Doc excerpt) while preserving unrelated embeds and refusing injected destinations", () => {
    const page = { kind: "alook_page", id: "page_1", type: "page", title: "A static page" };
    const doc = { kind: "alook_page", id: "page_doc", type: "docs", title: "Design Spec", excerpt: "Plain Markdown stored in R2." };
    const unrelated = { kind: "decision_card", title: "An unrelated embed" };
    const input = [unrelated, page, doc, { ...page, id: "bad/url" }, { ...page, embedUrl: "https://evil.example" }, null];
    expect(getAlookPageEmbeds(input)).toEqual([page, doc]);
    expect(input[0]).toBe(unrelated);
    expect(getAlookPageEmbeds([page, page])).toEqual([page]);
    expect(getAlookPageEmbeds(undefined)).toEqual([]);
  });

  it("validates Alook Doc updates, title derivation, and plain-text excerpts", () => {
    expect(AlookDocUpdateSchema.parse({ markdown: "# Hi", ifMatch: "etag_1" })).toEqual({ markdown: "# Hi", ifMatch: "etag_1" });
    expect(AlookDocUpdateSchema.safeParse({ markdown: "# Hi", ifMatch: "" }).success).toBe(false);
    expect(deriveDocTitle("# **Launch** `Plan`\n\nBody")).toBe("Launch Plan");
    expect(deriveDocTitle("No heading here", "Fallback Title")).toBe("Fallback Title");
    const md = [
      "# Architecture Spec",
      "",
      "> [!NOTE]",
      "> Zero Durable Objects with **ETag** locking.",
      "",
      "```bash",
      "alook page read --id page_1",
      "```",
      "",
      "- Fast [links](https://alook.ai) and `inline` code.",
    ].join("\n");
    expect(extractDocExcerpt(md)).toBe("Zero Durable Objects with ETag locking. Fast links and inline code.");
    expect(extractDocExcerpt("# Only Title")).toBeUndefined();
  });

  it("validates public share toggles and 43-char base64url public tokens strictly", () => {
    expect(AlookPageSharePatchSchema.parse({ publicAccess: true })).toEqual({ publicAccess: true });
    expect(AlookPageSharePatchSchema.parse({ publicAccess: false })).toEqual({ publicAccess: false });
    expect(AlookPageSharePatchSchema.safeParse({ publicAccess: true, extra: 1 }).success).toBe(false);
    expect(AlookPagePublicTokenSchema.safeParse("a".repeat(43)).success).toBe(true);
    expect(AlookPagePublicTokenSchema.safeParse("short").success).toBe(false);
    expect(AlookPagePublicTokenSchema.safeParse(`${"a".repeat(42)}/`).success).toBe(false);
  });
});

it("identifies bounded raster covers and rejects scriptable or spoofed formats", async () => {
 const { PAGE_COVER_MAX_BYTES, pageCoverContentType } = await import("./page");
 const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=", "base64");
 expect(pageCoverContentType(png)).toBe("image/png"); expect(pageCoverContentType(png.subarray(0, 24))).toBeNull();
 for (const source of ["<svg/>", "<html>hello</html>", "GIF89a"]) expect(pageCoverContentType(new TextEncoder().encode(source))).toBeNull();
 expect(pageCoverContentType(new Uint8Array(PAGE_COVER_MAX_BYTES + 1))).toBeNull();
});

it("enforces doc-storage bounds, theme.css head/clear, ETag matching, and paginated asset delete", async () => {
  const ds = await import("./doc-storage");
  const { SLIDE_THEME_CSS_MAX_BYTES } = await import("./slide-theme-css");
  expect(ds.matchesIfNoneMatch('"abc", W/"def"', "def")).toBe(true);
  expect(ds.matchesIfNoneMatch("*", "def")).toBe(true);
  expect(ds.matchesIfNoneMatch('"other"', "def")).toBe(false);
  expect(ds.buildSlideCompositeEtag("e1", "1234567890abcdef9999")).toBe("e1:1234567890abcdef");
  expect(ds.buildSlideCompositeEtag("e1", null)).toBe("e1");

  // Missing COMMUNITY_MEDIA -> 503
  expect(await ds.writePageAssetToR2({}, { pageId: "p1", ownerUserId: "u1", name: "a.png", bytes: new Uint8Array([1]), contentType: "image/png" }))
    .toMatchObject({ ok: false, status: 503 });
  expect(await ds.writePageThemeCssToR2({}, { pageId: "p1", ownerUserId: "u1", css: ":root{}" }))
    .toMatchObject({ ok: false, status: 503 });
  expect(await ds.headPageThemeCssFromR2({}, "p1")).toBeNull();

  const deleted: string[] = [];
  const pages = [
    { objects: [{ key: "pages/p1/assets/a.png" }], truncated: true, cursor: "c1" },
    { objects: [{ key: "pages/p1/assets/b.png" }], truncated: false },
  ];
  let pageIdx = 0;
  const bucket: import("./doc-storage").DocStorageBucket = {
    async get() { return null; },
    async head(key) { return key.endsWith("theme.css") ? { customMetadata: { sha256: "abcdef0123456789ffff" } } : null; },
    async put() { return { etag: "ok" }; },
    async delete(k) { deleted.push(...(Array.isArray(k) ? k : [k])); },
    async list() { return pages[pageIdx++] ?? { objects: [], truncated: false }; },
  };
  const env = { COMMUNITY_MEDIA: bucket };

  expect(await ds.writePageAssetToR2(env, { pageId: "p1", ownerUserId: "u1", name: "../bad.png", bytes: new Uint8Array([1]), contentType: "image/png" }))
    .toMatchObject({ ok: false, status: 400 });
  expect(await ds.writePageAssetToR2(env, { pageId: "p1", ownerUserId: "u1", name: "a.png", bytes: new Uint8Array(0), contentType: "image/png" }))
    .toMatchObject({ ok: false, status: 400 });
  expect(await ds.writePageAssetToR2(env, { pageId: "p1", ownerUserId: "u1", name: "a.png", bytes: new Uint8Array(ds.PAGE_ASSET_MAX_BYTES + 1), contentType: "image/png" }))
    .toMatchObject({ ok: false, status: 400 });
  expect(await ds.writePageThemeCssToR2(env, { pageId: "p1", ownerUserId: "u1", css: "a".repeat(SLIDE_THEME_CSS_MAX_BYTES + 1) }))
    .toMatchObject({ ok: false, status: 400 });

  expect(await ds.headPageThemeCssFromR2(env, "p1")).toEqual({ sha256: "abcdef0123456789ffff" });
  expect(await ds.writePageThemeCssToR2(env, { pageId: "p1", ownerUserId: "u1", css: null })).toEqual({ ok: true, sha256: null });
  expect(deleted).toContain("pages/p1/theme.css");

  await ds.deletePageAssetsFromR2(env, "p1");
  expect(deleted).toContain("pages/p1/assets/a.png");
  expect(deleted).toContain("pages/p1/assets/b.png");
});
