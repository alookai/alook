import { describe, expect, it } from "vitest";
import {
  AlookDocUpdateSchema,
  AlookPageKvQuerySchema,
  AlookPageKvWriteSchema,
  AlookPagePublicTokenSchema,
  AlookPageSendSchema,
  AlookPageSharePatchSchema,
  buildAlookPageNotificationPrompt,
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

  it("validates live KV query/write schemas, send payloads, and notification prompt formatting", () => {
    expect(AlookPageKvQuerySchema.parse({})).toEqual({});
    expect(AlookPageKvQuerySchema.parse({ key: "votes:option_a", meta: "1" })).toEqual({
      key: "votes:option_a",
      meta: "1",
    });
    expect(AlookPageKvQuerySchema.safeParse({ key: "__proto__" }).success).toBe(false);
    expect(AlookPageKvQuerySchema.safeParse({ key: "bad key!" }).success).toBe(false);
    expect(AlookPageKvQuerySchema.safeParse({ meta: "2" }).success).toBe(false);

    expect(AlookPageKvWriteSchema.parse({ op: "set", key: "score", value: { n: 1 } })).toEqual({
      op: "set",
      key: "score",
      value: { n: 1 },
    });
    expect(AlookPageKvWriteSchema.parse({ op: "inc", key: "score", delta: 2 })).toEqual({
      op: "inc",
      key: "score",
      delta: 2,
    });
    expect(AlookPageKvWriteSchema.parse({ op: "inc", key: "score" })).toEqual({ op: "inc", key: "score" });
    expect(AlookPageKvWriteSchema.parse({ op: "del", key: "score" })).toEqual({ op: "del", key: "score" });
    expect(AlookPageKvWriteSchema.safeParse({ op: "set", key: "constructor", value: 1 }).success).toBe(false);
    expect(AlookPageKvWriteSchema.safeParse({ op: "inc", key: "score", delta: Number.NaN }).success).toBe(false);
    expect(AlookPageKvWriteSchema.safeParse({ op: "del", key: "score", extra: 1 }).success).toBe(false);

    expect(AlookPageSendSchema.parse({ text: "  Ship v1  " })).toEqual({ text: "Ship v1" });
    expect(AlookPageSendSchema.safeParse({ text: "   " }).success).toBe(false);
    expect(AlookPageSendSchema.safeParse({ text: "x".repeat(501) }).success).toBe(false);
    expect(AlookPageSendSchema.safeParse({ text: "ok", channelId: "spoof" }).success).toBe(false);

    const ownerPrompt = buildAlookPageNotificationPrompt({
      pageId: "pg_1",
      pageTitle: "Release Board",
      actorHandle: "@gus#1813",
      isOwner: true,
      text: "Approve v1",
    });
    expect(ownerPrompt).toContain("[Alook Page Notification]");
    expect(ownerPrompt).toContain('"isOwner":true');
    expect(ownerPrompt).toContain("$ALOOK_CLI page kv get --id pg_1");
    expect(ownerPrompt).not.toContain("page state get");
    expect(ownerPrompt).not.toContain("NOT owner authorization");

    const memberPrompt = buildAlookPageNotificationPrompt({
      pageId: "pg_1",
      pageTitle: "Release Board",
      actorHandle: "@alice#0001",
      isOwner: false,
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
  expect(ds.buildBundleCompositeEtag("e1", { themeHash: "1234567890abcdef9999" }))
    .toBe("e1:1234567890abcdef");
  expect(ds.buildBundleCompositeEtag("e1", { themeHash: null })).toBe("e1");
  expect(ds.buildBundleCompositeEtag("e1", { assets: [] })).toBe("e1");
  expect(ds.buildBundleCompositeEtag("e1", {
    assets: [{ path: "a.py", size: 3, etag: "h1", updatedAt: "now" }],
  })).toMatch(/^e1:[a-f0-9]{12}$/);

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

  expect(await ds.writePageAssetToR2(env, {
    pageId: "p1", ownerUserId: "u1", name: "../bad.png",
    bytes: new Uint8Array([1]), contentType: "image/png",
  })).toMatchObject({ ok: false, status: 400 });
  expect(await ds.writePageAssetToR2(env, {
    pageId: "p1", ownerUserId: "u1", name: "a.png",
    bytes: new Uint8Array([1]), contentType: "image/png", kind: "dashboard",
  })).toMatchObject({ ok: false, status: 400 });
  const { PAGE_BUNDLE_POLICIES } = await import("./page");
  expect(await ds.writePageAssetToR2(env, {
    pageId: "p1", ownerUserId: "u1", name: "a.png",
    bytes: new Uint8Array(PAGE_BUNDLE_POLICIES.slides.maxAssetBytes + 1), contentType: "image/png",
  })).toMatchObject({ ok: false, status: 400 });
  expect(await ds.writePageThemeCssToR2(env, { pageId: "p1", ownerUserId: "u1", css: "a".repeat(SLIDE_THEME_CSS_MAX_BYTES + 1) }))
    .toMatchObject({ ok: false, status: 400 });

  expect(await ds.headPageThemeCssFromR2(env, "p1")).toEqual({ sha256: "abcdef0123456789ffff" });
  expect(await ds.writePageThemeCssToR2(env, { pageId: "p1", ownerUserId: "u1", css: null })).toEqual({ ok: true, sha256: null });
  expect(deleted).toContain("pages/p1/theme.css");

  await ds.deletePageAssetsFromR2(env, "p1");
  expect(deleted).toContain("pages/p1/assets/a.png");
  expect(deleted).toContain("pages/p1/assets/b.png");
});

it("supports skill doc frontmatter storage, nested asset CRUD, and forward label", async () => {
  const ds = await import("./doc-storage");
  const { formatForwardedMessageAgentText } = await import("./forward");
  const { PAGE_BUNDLE_POLICIES } = await import("./page");

  const objects = new Map<string, {
    bytes: Uint8Array;
    httpMetadata?: { contentType?: string };
    customMetadata?: Record<string, string>;
    uploaded: Date;
  }>();
  const bucket: import("./doc-storage").DocStorageBucket = {
    async get(key) {
      const obj = objects.get(key);
      if (!obj) return null;
      return {
        text: async () => new TextDecoder().decode(obj.bytes),
        arrayBuffer: async () => obj.bytes.slice().buffer,
        size: obj.bytes.byteLength,
        etag: obj.customMetadata?.sha256 ?? "e1",
        httpMetadata: obj.httpMetadata,
        customMetadata: obj.customMetadata,
      };
    },
    async head(key) {
      const obj = objects.get(key);
      if (!obj) return null;
      return {
        etag: obj.customMetadata?.sha256 ?? "e1",
        httpMetadata: obj.httpMetadata,
        customMetadata: obj.customMetadata,
      };
    },
    async put(key, value, opts) {
      objects.set(key, {
        bytes: new Uint8Array(value),
        httpMetadata: opts?.httpMetadata,
        customMetadata: opts?.customMetadata,
        uploaded: new Date("2027-01-01T00:00:00.000Z"),
      });
      return { etag: opts?.customMetadata?.sha256 ?? "e1" };
    },
    async delete(k) {
      for (const key of Array.isArray(k) ? k : [k]) objects.delete(key);
    },
    async list(opts) {
      const prefix = opts?.prefix ?? "";
      const matched = [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, obj]) => ({
          key,
          size: obj.bytes.byteLength,
          uploaded: obj.uploaded,
          httpMetadata: obj.httpMetadata,
        }));
      return { objects: matched, truncated: false };
    },
  };
  const env = { COMMUNITY_MEDIA: bucket };

  const written = await ds.writeDocToR2(env, {
    pageId: "skl_1",
    ownerUserId: "u1",
    markdown: "---\nname: Code Review\ndescription: Checks diffs carefully.\n---\n# Body",
    title: "",
    updatedBy: "bot_1",
    type: "skill",
  });
  expect(written).toMatchObject({ ok: true, title: "Code Review", excerpt: "Checks diffs carefully." });

  expect(await ds.writePageAssetToR2(env, {
    pageId: "skl_1",
    ownerUserId: "u1",
    name: "../bad.py",
    bytes: new Uint8Array([1]),
    contentType: "text/x-python",
    kind: "skill",
  })).toMatchObject({ ok: false, status: 400 });
  expect(await ds.writePageAssetToR2(env, {
    pageId: "skl_1",
    ownerUserId: "u1",
    name: "scripts/big.bin",
    bytes: new Uint8Array(PAGE_BUNDLE_POLICIES.skill.maxAssetBytes + 1),
    contentType: "application/octet-stream",
    kind: "skill",
  })).toMatchObject({ ok: false, status: 400 });
  expect(await ds.writePageAssetToR2(env, {
    pageId: "skl_1",
    ownerUserId: "u1",
    name: "scripts/__init__.py",
    bytes: new Uint8Array(0),
    contentType: "text/x-python; charset=utf-8",
    kind: "skill",
  })).toMatchObject({ ok: true, name: "scripts/__init__.py" });
  expect(await ds.writePageAssetToR2(env, {
    pageId: "skl_1",
    ownerUserId: "u1",
    name: "assets/schema.json",
    bytes: new TextEncoder().encode("{}"),
    contentType: "application/json; charset=utf-8",
    kind: "skill",
  })).toMatchObject({ ok: true, name: "assets/schema.json" });

  expect(await ds.readPageAssetFromR2(env, "skl_1", "assets/schema.json", null, "skill"))
    .toMatchObject({ contentType: "application/json; charset=utf-8", size: 2 });
  expect(await ds.readPageAssetFromR2(env, "skl_1", "assets/schema.json", null, "dashboard")).toBeNull();
  expect(await ds.readPageAssetFromR2(env, "skl_1", "slides.md", null, "slides")).toBeNull();

  const savedAsset = await ds.writePageAssetToR2(env, {
    pageId: "skl_1",
    ownerUserId: "u1",
    name: "assets/schema.json",
    bytes: new TextEncoder().encode('{"v":1}'),
    contentType: "application/json; charset=utf-8",
    kind: "skill",
  });
  expect(savedAsset).toMatchObject({ ok: true });
  const etag1 = savedAsset.ok ? savedAsset.etag : "";
  expect(await ds.writePageAssetToR2(env, {
    pageId: "skl_1",
    ownerUserId: "u1",
    name: "assets/schema.json",
    bytes: new TextEncoder().encode('{"v":2}'),
    contentType: "application/json; charset=utf-8",
    kind: "skill",
    ifMatch: "wrong-etag",
  })).toMatchObject({ ok: false, status: 409, currentEtag: etag1 });
  expect(await ds.writePageAssetToR2(env, {
    pageId: "skl_1",
    ownerUserId: "u1",
    name: "assets/schema.json",
    bytes: new TextEncoder().encode('{"v":2}'),
    contentType: "application/json; charset=utf-8",
    kind: "skill",
    ifMatch: etag1,
  })).toMatchObject({ ok: true });

  // Concurrent R2 precondition race (put returns null or throws 412) returns 409 with latest ETag
  const raceHead = { etag: "r2_v2", customMetadata: { sha256: etag1 } };
  const nullPutBucket: import("./doc-storage").DocStorageBucket = {
    async get() { return null; },
    async head() { return raceHead; },
    async put() { return null; },
    async delete() {},
  };
  expect(await ds.writePageAssetToR2({ COMMUNITY_MEDIA: nullPutBucket }, {
    pageId: "skl_1", ownerUserId: "u1", name: "a.txt",
    bytes: new Uint8Array([1]), contentType: "text/plain", kind: "skill", ifMatch: etag1,
  })).toMatchObject({ ok: false, status: 409, currentEtag: etag1 });
  const precondThrowBucket: import("./doc-storage").DocStorageBucket = {
    ...nullPutBucket,
    async put() { throw new Error("412 precondition failed"); },
  };
  expect(await ds.writePageAssetToR2({ COMMUNITY_MEDIA: precondThrowBucket }, {
    pageId: "skl_1", ownerUserId: "u1", name: "a.txt",
    bytes: new Uint8Array([1]), contentType: "text/plain", kind: "skill", ifMatch: etag1,
  })).toMatchObject({ ok: false, status: 409, currentEtag: etag1 });
  const genericThrowBucket: import("./doc-storage").DocStorageBucket = {
    ...nullPutBucket,
    async put() { throw new Error("transient io failure"); },
  };
  expect(await ds.writePageAssetToR2({ COMMUNITY_MEDIA: genericThrowBucket }, {
    pageId: "skl_1", ownerUserId: "u1", name: "a.txt",
    bytes: new Uint8Array([1]), contentType: "text/plain", kind: "skill", ifMatch: etag1,
  })).toMatchObject({ ok: false, status: 503 });

  const listed = await ds.listPageAssetsFromR2(env, "skl_1", "skill");
  expect(listed.truncated).toBe(false);
  expect(listed.assets.map((a) => a.path)).toEqual(["assets/schema.json", "scripts/__init__.py"]);
  expect(listed.assets[0]).toMatchObject({ name: "schema.json" });
  const capped = await ds.listPageAssetsFromR2(env, "skl_1", "skill", 1);
  expect(capped.truncated).toBe(true);
  expect(capped.assets).toHaveLength(1);
  expect(await ds.deletePageAssetFromR2(env, "skl_1", "scripts/__init__.py")).toBe(true);
  expect(await ds.deletePageAssetFromR2(env, "skl_1", "scripts/__init__.py")).toBe(false);
  expect(await ds.deletePageAssetFromR2(env, "skl_1", "SKILL.md")).toBe(false);

  const fwdText = formatForwardedMessageAgentText({
    kind: "forwarded_message",
    sourceKind: "channel",
    sourceLabel: "/srv#1/general",
    items: [{
      authorName: "Alice",
      content: "",
      createdAt: "2027-01-01T00:00:00.000Z",
      pages: [{ kind: "alook_page", id: "skl_1", type: "skill", title: "Code Review" }],
    }],
  }, "");
  expect(fwdText).toContain("[Skill: Code Review]");
});
