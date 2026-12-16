import { describe, expect, it, vi, beforeEach } from "vitest";
import { queries } from "../db/exports";
import { createPageZip } from "./page-zip";
import { registerSlidesAttachment, type PagePublishMediaBucket } from "./page-publish";

const PNG_1X1 = new Uint8Array(
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=", "base64"),
);

function makeMemoryBucket(initial: Record<string, Uint8Array> = {}) {
  const store = new Map<string, { bytes: Uint8Array; customMetadata?: Record<string, string>; contentType?: string }>();
  for (const [k, v] of Object.entries(initial)) store.set(k, { bytes: v });
  let failPutKey: string | null = null;

  const bucket: PagePublishMediaBucket = {
    async get(key) {
      const item = store.get(key);
      if (!item) return null;
      return {
        size: item.bytes.byteLength,
        body: new ReadableStream({ start(c) { c.enqueue(item.bytes); c.close(); } }),
        arrayBuffer: async () => item.bytes.slice().buffer,
        text: async () => new TextDecoder().decode(item.bytes),
        etag: `etag_${key}`,
        httpEtag: `"etag_${key}"`,
        customMetadata: item.customMetadata,
      };
    },
    async head(key) {
      const item = store.get(key);
      return item ? { etag: `etag_${key}`, httpEtag: `"etag_${key}"`, customMetadata: item.customMetadata } : null;
    },
    async put(key, value, options) {
      if (failPutKey && key.includes(failPutKey)) throw new Error("Simulated R2 put failure");
      store.set(key, { bytes: new Uint8Array(value), customMetadata: options?.customMetadata, contentType: options?.httpMetadata?.contentType });
      return { etag: `etag_${key}`, httpEtag: `"etag_${key}"` };
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
    },
    async list(options) {
      const prefix = options?.prefix ?? "";
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key }));
      return { objects: keys, truncated: false };
    },
  };
  return { bucket, store, setFailPutKey: (k: string | null) => { failPutKey = k; } };
}

describe("registerSlidesAttachment", () => {
  const db = {} as Parameters<typeof registerSlidesAttachment>[0];

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValue(null as never);
    vi.spyOn(queries.productPlan, "getPageCapacitySummary").mockResolvedValue({ ownedCount: 0, limit: 20 } as never);
    vi.spyOn(queries.communityPage, "createPage").mockResolvedValue({ id: "page_ok" } as never);
  });

  it("registers single slides.md and handles idempotent re-register", async () => {
    const md = new TextEncoder().encode("# Q4 Deck\n\n---\n\n## Next");
    const { bucket, store } = makeMemoryBucket({ "att/slides.md": md });
    vi.spyOn(queries.communityAttachment, "getOwnedAttachmentById").mockResolvedValue({
      id: "att_1", r2Key: "att/slides.md", filename: "deck.md", contentType: "text/markdown", size: md.byteLength,
    } as never);

    const created = await registerSlidesAttachment(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", "att_1");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.page.type).toBe("slides");
    expect(created.page.title).toBe("Q4 Deck");
    expect(store.has(`docs/${created.page.id}/content.md`)).toBe(true);

    vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValue({
      id: created.page.id, type: "slides", title: "Q4 Deck",
    } as never);
    const repeat = await registerSlidesAttachment(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", "att_1");
    expect(repeat.ok).toBe(true);
    if (repeat.ok) expect(repeat.etag).toBe(`etag_docs/${created.page.id}/content.md`);
  });

  it("registers valid Slides ZIP (slides.md + theme.css + assets/hero.png) and persists all objects", async () => {
    const zip = createPageZip([
      { path: "slides.md", data: new TextEncoder().encode("# Deck Zip\n\n![Hero](./assets/hero.png)") },
      { path: "theme.css", data: new TextEncoder().encode(":root { --slide-accent: #C84B31; }") },
      { path: "assets/hero.png", data: PNG_1X1 },
    ], "deck");
    const { bucket, store } = makeMemoryBucket({ "att/deck.zip": zip });
    vi.spyOn(queries.communityAttachment, "getOwnedAttachmentById").mockResolvedValue({
      id: "att_zip", r2Key: "att/deck.zip", filename: "deck.zip", contentType: "application/zip", size: zip.byteLength,
    } as never);

    const res = await registerSlidesAttachment(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", "att_zip");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(store.has(`docs/${res.page.id}/content.md`)).toBe(true);
    expect(store.has(`pages/${res.page.id}/theme.css`)).toBe(true);
    expect(store.has(`pages/${res.page.id}/assets/hero.png`)).toBe(true);
  });

  it("rejects invalid ZIP, traversal, non-image assets, >32 MiB unpacked bomb, and bad UTF-8 with 400 (B5)", async () => {
    const cases: Array<{ name: string; bytes: Uint8Array; expected: string }> = [
      { name: "corrupt", bytes: new TextEncoder().encode("not a zip"), expected: "Invalid Slides ZIP" },
      { name: "traversal", bytes: createPageZip([{ path: "../slides.md", data: new TextEncoder().encode("# x") }], ""), expected: "Unsafe Slides archive path" },
      { name: "abs-path", bytes: createPageZip([{ path: "/slides.md", data: new TextEncoder().encode("# x") }], ""), expected: "Unsafe Slides archive path" },
      {
        name: "dup-slides",
        bytes: createPageZip([
          { path: "slides.md", data: new TextEncoder().encode("# One") },
          { path: "slides.md", data: new TextEncoder().encode("# Two") },
        ], "s"),
        expected: "Duplicate slides.md",
      },
      {
        name: "dup-theme",
        bytes: createPageZip([
          { path: "slides.md", data: new TextEncoder().encode("# One") },
          { path: "theme.css", data: new TextEncoder().encode(":root{}") },
          { path: "theme.css", data: new TextEncoder().encode(":root{--x:1}") },
        ], "s"),
        expected: "Duplicate theme.css",
      },
      {
        name: "symlink",
        bytes: (() => {
          const z = new Uint8Array(createPageZip([{ path: "slides.md", data: new TextEncoder().encode("# x") }], "s"));
          const buf = Buffer.from(z.buffer, z.byteOffset, z.byteLength);
          const cd = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
          buf.writeUInt32LE((0o120777 << 16) >>> 0, cd + 38);
          return z;
        })(),
        expected: "Invalid Slides ZIP",
      },
      { name: "non-image", bytes: createPageZip([{ path: "slides.md", data: new TextEncoder().encode("# x") }, { path: "assets/evil.png", data: new TextEncoder().encode("<svg/>") }], "s"), expected: "PNG, JPEG, WebP, or GIF" },
      { name: "bad-utf8", bytes: createPageZip([{ path: "slides.md", data: new Uint8Array([0xff, 0xfe, 0x80]) }], "s"), expected: "Invalid UTF-8" },
      {
        name: "unpacked-bomb",
        bytes: createPageZip([
          { path: "slides.md", data: new TextEncoder().encode("# Big") },
          ...Array.from({ length: 8 }, (_, idx) => {
            const payload = new Uint8Array(4_500_000);
            payload.set(PNG_1X1, 0);
            return { path: `assets/a${idx}.png`, data: payload };
          }),
        ], "s"),
        expected: "32 MiB",
      },
    ];

    for (const tc of cases) {
      const { bucket } = makeMemoryBucket({ "att/bad.zip": tc.bytes });
      vi.spyOn(queries.communityAttachment, "getOwnedAttachmentById").mockResolvedValue({
        id: `att_${tc.name}`, r2Key: "att/bad.zip", filename: "bad.zip", contentType: "application/zip", size: tc.bytes.byteLength,
      } as never);
      const res = await registerSlidesAttachment(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", `att_${tc.name}`);
      expect(res.ok, tc.name).toBe(false);
      if (!res.ok) {
        expect(res.status, tc.name).toBe(400);
        expect(res.error, tc.name).toContain(tc.expected);
      }
    }
  });

  it("cleans up R2 doc, theme.css, and assets on R2 error or entitlement limit race", async () => {
    const zip = createPageZip([
      { path: "slides.md", data: new TextEncoder().encode("# Race Deck") },
      { path: "theme.css", data: new TextEncoder().encode(":root{--slide-bg:#000}") },
      { path: "assets/a.png", data: PNG_1X1 },
    ], "deck");

    const { bucket, store, setFailPutKey } = makeMemoryBucket({ "att/race.zip": zip });
    vi.spyOn(queries.communityAttachment, "getOwnedAttachmentById").mockResolvedValue({
      id: "att_race", r2Key: "att/race.zip", filename: "race.zip", contentType: "application/zip", size: zip.byteLength,
    } as never);

    // 1. Fail on content.md write -> assets and theme.css rolled back
    setFailPutKey("content.md");
    const r2Err = await registerSlidesAttachment(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", "att_race");
    expect(r2Err.ok).toBe(false);
    if (!r2Err.ok) expect(r2Err.status).toBe(503);
    expect([...store.keys()]).toEqual(["att/race.zip"]);

    // 2. Entitlement limit race on createPage -> doc, theme.css, and assets rolled back
    setFailPutKey(null);
    const limitErr = new Error("PAGE_LIMIT_RACE");
    vi.spyOn(queries.communityPage, "createPage").mockRejectedValueOnce(limitErr);
    vi.spyOn(queries.productPlan, "isPageEntitlementLimitError").mockReturnValueOnce(true);
    const race = await registerSlidesAttachment(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", "att_race");
    expect(race.ok).toBe(false);
    if (!race.ok) {
      expect(race.status).toBe(409);
      expect(race.code).toBe("PAGE_LIMIT_REACHED");
    }
    expect([...store.keys()]).toEqual(["att/race.zip"]);
  });
});
