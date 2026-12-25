import { describe, expect, it } from "vitest";
import {
  AlookDocUpdateSchema,
  AlookPagePublicTokenSchema,
  AlookPageSendSchema,
  AlookPageSharePatchSchema,
  AlookPageStateWriteSchema,
  PageStateDepthError,
  applyJsonMergePatch,
  buildAlookPageNotificationPrompt,
  deriveDocTitle,
  extractDocExcerpt,
  getAlookPageEmbeds,
  sanitizePageStateRecord,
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

    // LF, CRLF, bare CR, trailing CR, HTML comments, fences, and early-stop on 512 KiB docs
    expect(deriveDocTitle("<!-- header -->\r\n# CRLF Title\r\nBody")).toBe("CRLF Title");
    expect(deriveDocTitle("<!-- c -->\r# Bare CR Title\rBody\r")).toBe("Bare CR Title");
    expect(deriveDocTitle("   \r", "   ")).toBe("Untitled doc");
    expect(extractDocExcerpt("<!-- skip -->\r\n# Title\r\n\r\nFirst line.\rSecond line.\r")).toBe("First line. Second line.");
    const bigDoc = `# Big Doc\n\n${"Paragraph content for early-stop verification across 512 KiB. ".repeat(8_000)}`;
    const excerpt = extractDocExcerpt(bigDoc, 60);
    expect(excerpt).toBeDefined();
    expect(excerpt!.length).toBeLessThanOrEqual(60);
    expect(excerpt!.endsWith("…")).toBe(true);

    // Pure bare-CR large input must stay strictly O(N) (no quadratic re-slicing)
    const bareCrDoc = `${" \r".repeat(40_000)}# Bare CR Large Title\rBody after CR`;
    const startedAt = performance.now();
    expect(deriveDocTitle(bareCrDoc)).toBe("Bare CR Large Title");
    expect(extractDocExcerpt(bareCrDoc)).toBe("Body after CR");
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it("validates public share toggles and 43-char base64url public tokens strictly", () => {
    expect(AlookPageSharePatchSchema.parse({ publicAccess: true })).toEqual({ publicAccess: true });
    expect(AlookPageSharePatchSchema.parse({ publicAccess: false })).toEqual({ publicAccess: false });
    expect(AlookPageSharePatchSchema.safeParse({ publicAccess: true, extra: 1 }).success).toBe(false);
    expect(AlookPagePublicTokenSchema.safeParse("a".repeat(43)).success).toBe(true);
    expect(AlookPagePublicTokenSchema.safeParse("short").success).toBe(false);
    expect(AlookPagePublicTokenSchema.safeParse(`${"a".repeat(42)}/`).success).toBe(false);
  });

  it("validates interactive state writes, send payloads, and safe RFC 7396 merge patches", () => {
    expect(AlookPageStateWriteSchema.parse({ baseVersion: 0, patch: { a: 1 } })).toEqual({ baseVersion: 0, patch: { a: 1 } });
    expect(AlookPageStateWriteSchema.parse({ baseVersion: 2, state: { a: 2 }, replace: true })).toEqual({
      baseVersion: 2,
      state: { a: 2 },
      replace: true,
    });
    expect(AlookPageStateWriteSchema.safeParse({ baseVersion: -1, patch: {} }).success).toBe(false);
    expect(AlookPageStateWriteSchema.safeParse({ baseVersion: 0, replace: true, patch: { a: 1 } }).success).toBe(false);
    expect(AlookPageStateWriteSchema.safeParse({ baseVersion: 0, state: { a: 1 } }).success).toBe(false);
    expect(AlookPageStateWriteSchema.safeParse({ baseVersion: 0, patch: { a: 1 }, state: { b: 2 } }).success).toBe(false);
    expect(AlookPageStateWriteSchema.safeParse({ baseVersion: 0 }).success).toBe(false);

    expect(AlookPageSendSchema.parse({ text: "  Ship v1  " })).toEqual({ text: "Ship v1" });
    expect(AlookPageSendSchema.safeParse({ text: "   " }).success).toBe(false);
    expect(AlookPageSendSchema.safeParse({ text: "x".repeat(501) }).success).toBe(false);
    expect(AlookPageSendSchema.safeParse({ text: "ok", channelId: "spoof" }).success).toBe(false);

    const merged = applyJsonMergePatch(
      { count: 1, nested: { a: 1, removeMe: true }, keep: "yes" },
      JSON.parse('{"count":2,"nested":{"b":3,"removeMe":null},"__proto__":{"polluted":true},"constructor":{"bad":1}}'),
    );
    expect(merged).toEqual({ count: 2, nested: { a: 1, b: 3 }, keep: "yes" });
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

    // replace: true sanitization strips prototype-pollution keys recursively (including inside arrays)
    const sanitized = sanitizePageStateRecord(
      JSON.parse('{"ok":1,"__proto__":{"p":1},"arr":[{"ok":2,"prototype":{"bad":true},"constructor":{"bad":1}}]}'),
    );
    expect(sanitized).toEqual({ ok: 1, arr: [{ ok: 2 }] });
    expect(Object.prototype.hasOwnProperty.call(sanitized, "__proto__")).toBe(false);

    // depth > 16 rejects cleanly with PageStateDepthError instead of silently dropping nested fields
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 18; i++) deep = { nested: deep };
    expect(() => applyJsonMergePatch({}, deep)).toThrow(PageStateDepthError);
    expect(() => sanitizePageStateRecord(deep)).toThrow(PageStateDepthError);

    const ownerPrompt = buildAlookPageNotificationPrompt({
      pageId: "pg_1",
      pageTitle: "Release Board",
      actorHandle: "@gus#1813",
      isOwner: true,
      stateVersion: 4,
      text: "Approve v1",
    });
    expect(ownerPrompt).toContain("[Alook Page Notification]");
    expect(ownerPrompt).toContain('"isOwner":true');
    expect(ownerPrompt).toContain("$ALOOK_CLI page state get --id pg_1");
    expect(ownerPrompt).not.toContain("NOT owner authorization");

    const memberPrompt = buildAlookPageNotificationPrompt({
      pageId: "pg_1",
      pageTitle: "Release Board",
      actorHandle: "@alice#0001",
      isOwner: false,
      stateVersion: 4,
      text: "Please check item 2",
    });
    expect(memberPrompt).toContain('"isOwner":false');
    expect(memberPrompt).toContain("NOT owner authorization");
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
