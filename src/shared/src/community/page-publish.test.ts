import { describe, expect, it, vi, beforeEach } from "vitest";
import { queries } from "../db/exports";
import { createPageZip } from "./page-zip";
import {
  registerDocBackedAttachment,
  registerPageArchive,
  updatePageArchive,
  type PagePublishMediaBucket,
} from "./page-publish";

const registerSlidesAttachment = (
  db: Parameters<typeof registerDocBackedAttachment>[0],
  env: Parameters<typeof registerDocBackedAttachment>[1],
  ownerUserId: string,
  botId: string,
  attachmentId: string,
  title?: string,
  options?: Parameters<typeof registerDocBackedAttachment>[7],
) => registerDocBackedAttachment(db, env, ownerUserId, botId, attachmentId, "slides", title, options);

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
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValue({
      id: "att_1", r2Key: "att/slides.md", filename: "deck.md", contentType: "text/markdown", size: md.byteLength, uploadScope: "bot",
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
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValue({
      id: "att_zip", r2Key: "att/deck.zip", filename: "deck.zip", contentType: "application/zip", size: zip.byteLength, uploadScope: "bot",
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
      vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValue({
        id: `att_${tc.name}`, r2Key: "att/bad.zip", filename: "bad.zip", contentType: "application/zip", size: tc.bytes.byteLength, uploadScope: "bot",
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
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValue({
      id: "att_race", r2Key: "att/race.zip", filename: "race.zip", contentType: "application/zip", size: zip.byteLength, uploadScope: "bot",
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

  it("uploads multi-asset Slides ZIP with bounded R2 concurrency (<= 6)", async () => {
    const zip = createPageZip([
      { path: "slides.md", data: new TextEncoder().encode("# Bounded Deck\n\n---\n\n## Slide 2") },
      { path: "theme.css", data: new TextEncoder().encode(":root { --slide-accent: #111; }") },
      ...Array.from({ length: 20 }, (_, i) => ({ path: `assets/img-${i}.png`, data: PNG_1X1 })),
    ], "deck");
    const { bucket, store } = makeMemoryBucket({ "att/many.zip": zip });
    const origPut = bucket.put.bind(bucket);
    let inFlight = 0;
    let maxInFlight = 0;
    bucket.put = async (key, value, options) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      try {
        return await origPut(key, value, options);
      } finally {
        inFlight -= 1;
      }
    };
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValue({
      id: "att_many", r2Key: "att/many.zip", filename: "many.zip", contentType: "application/zip", size: zip.byteLength, uploadScope: "bot",
    } as never);

    const res = await registerSlidesAttachment(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", "att_many");
    expect(res.ok).toBe(true);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(6);
    expect(store.size).toBe(23); // 1 source zip + content.md + theme.css + 20 assets
  });

  it("waits for all in-flight R2 writes to settle before cleanup and stops launching new writes on error", async () => {
    const zip = createPageZip([
      { path: "slides.md", data: new TextEncoder().encode("# Fail Deck") },
      { path: "theme.css", data: new TextEncoder().encode(":root{}") },
      ...Array.from({ length: 18 }, (_, i) => ({ path: `assets/img-${i}.png`, data: PNG_1X1 })),
    ], "deck");
    const { bucket, store } = makeMemoryBucket({ "att/fail.zip": zip });
    const origPut = bucket.put.bind(bucket);
    const origDelete = bucket.delete.bind(bucket);
    const origList = bucket.list!.bind(bucket);
    let inFlight = 0;
    let putCount = 0;
    let inFlightWhenCleanupStarted = -1;

    bucket.put = async (key, value, options) => {
      inFlight += 1;
      const seq = ++putCount;
      try {
        await new Promise((r) => setTimeout(r, seq === 2 ? 2 : 12));
        if (seq === 2) throw new Error("Simulated mid-flight R2 error");
        return await origPut(key, value, options);
      } finally {
        inFlight -= 1;
      }
    };
    bucket.delete = async (keys) => {
      if (inFlightWhenCleanupStarted === -1) inFlightWhenCleanupStarted = inFlight;
      return origDelete(keys);
    };
    bucket.list = async (options) => {
      if (inFlightWhenCleanupStarted === -1) inFlightWhenCleanupStarted = inFlight;
      return origList(options);
    };

    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValue({
      id: "att_fail", r2Key: "att/fail.zip", filename: "fail.zip", contentType: "application/zip", size: zip.byteLength, uploadScope: "bot",
    } as never);

    await expect(
      registerSlidesAttachment(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", "att_fail"),
    ).rejects.toThrow("Simulated mid-flight R2 error");
    expect(inFlightWhenCleanupStarted).toBe(0);
    expect(putCount).toBeLessThan(20);
    expect([...store.keys()]).toEqual(["att/fail.zip"]);
  });

  it("preserves an earlier deterministic R2 write failure over a later in-flight throw", async () => {
    const docStorage = await import("./doc-storage");
    const zip = createPageZip([
      { path: "slides.md", data: new TextEncoder().encode("# Det Fail Deck") },
      ...Array.from({ length: 8 }, (_, i) => ({ path: `assets/img-${i}.png`, data: PNG_1X1 })),
    ], "deck");
    const { bucket, store } = makeMemoryBucket({ "att/detfail.zip": zip });
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValue({
      id: "att_detfail", r2Key: "att/detfail.zip", filename: "detfail.zip", contentType: "application/zip", size: zip.byteLength, uploadScope: "bot",
    } as never);
    let callNum = 0;
    vi.spyOn(docStorage, "writePageAssetToR2").mockImplementation(async () => {
      const idx = ++callNum;
      if (idx === 1) {
        await new Promise((r) => setTimeout(r, 2));
        return { ok: false, status: 400, error: "Deterministic bad asset" };
      }
      await new Promise((r) => setTimeout(r, 10));
      throw new Error("Later in-flight network error");
    });

    const res = await registerSlidesAttachment(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", "att_detfail");
    expect(res).toEqual({ ok: false, status: 400, error: "Deterministic bad asset" });
    expect([...store.keys()]).toEqual(["att/detfail.zip"]);
  });
});

describe("updatePageArchive", () => {
  const db = {} as Parameters<typeof updatePageArchive>[0];
  const existingPage = {
    id: "page_static_1",
    artifactId: "art_static123456",
    archiveAttachmentId: "att_v1",
    ownerUserId: "owner_1",
    botId: "bot_1",
    publicShareToken: "P".repeat(43),
    type: "page",
    title: "Original Title",
    createdAt: "2026-08-24T00:00:00.000Z",
  };
  const serviceKey = "test-page-host-service-key-32bytes-minimum-ok";

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("updates static HTML Page in place preserving id, title when omitted, and bypassing new-page quota cap", async () => {
    const zipBytes = createPageZip([{ path: "index.html", data: new TextEncoder().encode("<h1>v2</h1>") }], "v2");
    const { bucket } = makeMemoryBucket({ "att/v2.zip": zipBytes });
    vi.spyOn(queries.communityPage, "getOwnedPage").mockResolvedValue(existingPage as never);
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValue({
      id: "att_v2", r2Key: "att/v2.zip", filename: "v2.zip", contentType: "application/zip", size: zipBytes.byteLength, uploadScope: "bot",
    } as never);
    const capacitySpy = vi.spyOn(queries.productPlan, "getPageCapacitySummary");
    const updateRowSpy = vi.spyOn(queries.communityPage, "updateOwnedStaticPage").mockResolvedValue({
      ...existingPage,
      archiveAttachmentId: "att_v2",
      title: "Original Title",
    } as never);

    const hostCalls: Array<{ method: string; path: string; stage: string | null; titleHeader: string | null; body?: unknown }> = [];
    const pageHost = {
      fetch: vi.fn(async (req: Request) => {
        const u = new URL(req.url);
        if (req.method === "POST" && u.pathname === `/alook/import/${existingPage.artifactId}`) {
          hostCalls.push({ method: req.method, path: u.pathname, stage: req.headers.get("x-alook-stage"), titleHeader: req.headers.get("x-alook-title") });
          return Response.json({
            artifactId: existingPage.artifactId,
            type: "page",
            title: decodeURIComponent(req.headers.get("x-alook-title") ?? ""),
            ver: "bbbb222233334444",
            fileCount: 1,
            previousVer: "aaaa111122223333",
          });
        }
        if (req.method === "PUT" && u.pathname === `/alook/resources/${existingPage.artifactId}/manifest`) {
          const body = await req.json();
          hostCalls.push({ method: req.method, path: u.pathname, stage: null, titleHeader: null, body });
          return Response.json({ artifactId: existingPage.artifactId, type: "page", title: "Original Title", ver: "bbbb222233334444" });
        }
        return Response.json({ error: "unexpected" }, { status: 500 });
      }),
    };

    const res = await updatePageArchive(
      db,
      {
        COMMUNITY_MEDIA: bucket,
        ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
        ALOOK_PAGE_HOST: pageHost,
        ALOOK_PAGE_SERVICE_KEY: serviceKey,
      },
      "owner_1",
      "bot_1",
      existingPage.id,
      "att_v2",
    );

    expect(res).toEqual({
      ok: true,
      page: { kind: "alook_page", id: existingPage.id, type: "page", title: "Original Title" },
    });
    expect(capacitySpy).not.toHaveBeenCalled();
    expect(updateRowSpy).toHaveBeenCalledWith(db, {
      id: existingPage.id,
      ownerUserId: "owner_1",
      expectedArchiveAttachmentId: "att_v1",
      archiveAttachmentId: "att_v2",
      title: "Original Title",
    });
    expect(hostCalls).toEqual([
      { method: "POST", path: `/alook/import/${existingPage.artifactId}`, stage: "1", titleHeader: "Original%20Title" },
      {
        method: "PUT",
        path: `/alook/resources/${existingPage.artifactId}/manifest`,
        stage: null,
        titleHeader: null,
        body: {
          ver: "bbbb222233334444", title: "Original Title", fileCount: 1,
          expectedPreviousVer: "aaaa111122223333", type: "page",
        },
      },
    ]);
  });

  it("rejects missing/cross-owner (404), non-page types (400), unowned foreign attachment (400), and handles idempotent retry", async () => {
    const { bucket } = makeMemoryBucket();
    const env = {
      COMMUNITY_MEDIA: bucket,
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_PAGE_HOST: { fetch: vi.fn() },
      ALOOK_PAGE_SERVICE_KEY: serviceKey,
    };

    vi.spyOn(queries.communityPage, "getOwnedPage").mockResolvedValueOnce(null as never);
    await expect(updatePageArchive(db, env, "other_owner", "bot_1", "page_static_1", "att_v2")).resolves.toMatchObject({ ok: false, status: 404 });

    vi.spyOn(queries.communityPage, "getOwnedPage").mockResolvedValueOnce({ ...existingPage, type: "docs" } as never);
    await expect(updatePageArchive(db, env, "owner_1", "bot_1", "page_static_1", "att_v2")).resolves.toMatchObject({ ok: false, status: 400 });

    vi.spyOn(queries.communityPage, "getOwnedPage").mockResolvedValueOnce({ ...existingPage, type: "slides" } as never);
    await expect(updatePageArchive(db, env, "owner_1", "bot_1", "page_static_1", "att_v2")).resolves.toMatchObject({ ok: false, status: 400 });

    // P2-1: Unowned/foreign or 1:1 DM attachment ID fails ownership/forwarding check with 403 ATTACHMENT_FORWARD_FORBIDDEN + re-upload hint.
    vi.spyOn(queries.communityPage, "getOwnedPage").mockResolvedValueOnce(existingPage as never);
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValueOnce(null as never);
    await expect(updatePageArchive(db, env, "owner_1", "bot_1", "page_static_1", "att_foreign_tenant")).resolves.toMatchObject({
      ok: false,
      status: 403,
      code: "ATTACHMENT_FORWARD_FORBIDDEN",
      hint: expect.stringContaining("1:1 DM attachments cannot be forwarded outward"),
    });

    // Idempotent retry with same attachment and omitted title returns immediately without touching page-host.
    vi.spyOn(queries.communityPage, "getOwnedPage").mockResolvedValueOnce(existingPage as never);
    await expect(updatePageArchive(db, env, "owner_1", "bot_1", "page_static_1", "att_v1")).resolves.toEqual({
      ok: true,
      page: { kind: "alook_page", id: "page_static_1", type: "page", title: "Original Title" },
    });
    expect(env.ALOOK_PAGE_HOST.fetch).not.toHaveBeenCalled();
  });

  it("enforces D1/manifest CAS, cleans up staged R2 version on DB/malformed/commit failures, and guards D1 rollback", async () => {
    const zipBytes = createPageZip([{ path: "index.html", data: new TextEncoder().encode("<h1>v2</h1>") }], "v2");
    const { bucket } = makeMemoryBucket({ "att/v2.zip": zipBytes });
    const getOwnedSpy = vi.spyOn(queries.communityPage, "getOwnedPage").mockResolvedValue(existingPage as never);
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValue({
      id: "att_v2", r2Key: "att/v2.zip", filename: "v2.zip", contentType: "application/zip", size: zipBytes.byteLength, uploadScope: "bot",
    } as never);

    const deletedVersions: string[] = [];
    let commitStatus = 200;
    const pageHost = {
      fetch: vi.fn(async (req: Request) => {
        const u = new URL(req.url);
        if (req.method === "POST" && u.pathname.startsWith("/alook/import/")) {
          return Response.json({
            artifactId: existingPage.artifactId,
            type: "page",
            title: "New Title",
            ver: "cccc333344445555",
            fileCount: 1,
            previousVer: "aaaa111122223333",
          });
        }
        if (req.method === "DELETE" && u.pathname.includes("/versions/")) {
          deletedVersions.push(u.pathname);
          return Response.json({ deleted: true });
        }
        if (req.method === "PUT" && u.pathname.endsWith("/manifest")) {
          return commitStatus === 200
            ? Response.json({ ok: true })
            : Response.json({ error: "conflict-or-err" }, { status: commitStatus });
        }
        return Response.json({ error: "unexpected" }, { status: 500 });
      }),
    };
    const env = {
      COMMUNITY_MEDIA: bucket,
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_PAGE_HOST: pageHost,
      ALOOK_PAGE_SERVICE_KEY: serviceKey,
    };

    // 1. DB throws unique constraint -> staged version cleaned up, returns 409.
    const updateSpy = vi.spyOn(queries.communityPage, "updateOwnedStaticPage")
      .mockRejectedValueOnce(new Error("UNIQUE constraint failed: community_page.archive_attachment_id"));
    const dbErr = await updatePageArchive(db, env, "owner_1", "bot_1", existingPage.id, "att_v2", "New Title");
    expect(dbErr).toMatchObject({ ok: false, status: 409 });
    expect(deletedVersions).toEqual([`/alook/resources/${existingPage.artifactId}/versions/cccc333344445555`]);

    // 2. Commit fails (500) -> CAS-guarded D1 revert + staged version cleaned up, returns 503.
    deletedVersions.length = 0;
    commitStatus = 500;
    updateSpy.mockResolvedValue({ ...existingPage, archiveAttachmentId: "att_v2", title: "New Title" } as never);
    const commitErr = await updatePageArchive(db, env, "owner_1", "bot_1", existingPage.id, "att_v2", "New Title");
    expect(commitErr).toMatchObject({ ok: false, status: 503 });
    expect(updateSpy).toHaveBeenLastCalledWith(db, {
      id: existingPage.id,
      ownerUserId: "owner_1",
      expectedArchiveAttachmentId: "att_v2",
      archiveAttachmentId: "att_v1",
      title: "Original Title",
    });
    expect(deletedVersions).toEqual([`/alook/resources/${existingPage.artifactId}/versions/cccc333344445555`]);

    // 2b. Manifest CAS conflict (409) -> CAS-guarded D1 revert + staged cleanup, returns 409.
    deletedVersions.length = 0;
    commitStatus = 409;
    const manifestConflict = await updatePageArchive(db, env, "owner_1", "bot_1", existingPage.id, "att_v2", "New Title");
    expect(manifestConflict).toMatchObject({ ok: false, status: 409 });
    expect(deletedVersions).toEqual([`/alook/resources/${existingPage.artifactId}/versions/cccc333344445555`]);

    // 3a. Concurrent D1 CAS mismatch (!updated, page still exists) -> cleans up staged version and returns 409.
    deletedVersions.length = 0;
    commitStatus = 200;
    updateSpy.mockResolvedValueOnce(null as never);
    expect(await updatePageArchive(db, env, "owner_1", "bot_1", existingPage.id, "att_v2")).toMatchObject({ ok: false, status: 409 });
    expect(deletedVersions).toEqual([`/alook/resources/${existingPage.artifactId}/versions/cccc333344445555`]);

    // 3b. Concurrent page deletion (!updated, page gone) -> cleans up staged version and returns 404.
    deletedVersions.length = 0;
    updateSpy.mockResolvedValueOnce(null as never);
    getOwnedSpy.mockResolvedValueOnce(existingPage as never).mockResolvedValueOnce(null as never);
    expect(await updatePageArchive(db, env, "owner_1", "bot_1", existingPage.id, "att_v2")).toMatchObject({ ok: false, status: 404 });
    expect(deletedVersions).toEqual([`/alook/resources/${existingPage.artifactId}/versions/cccc333344445555`]);

    // 4. Unexpected DB error rethrows after cleaning up staged version.
    deletedVersions.length = 0;
    updateSpy.mockRejectedValueOnce(new Error("D1 offline"));
    await expect(updatePageArchive(db, env, "owner_1", "bot_1", existingPage.id, "att_v2")).rejects.toThrow("D1 offline");
    expect(deletedVersions).toEqual([`/alook/resources/${existingPage.artifactId}/versions/cccc333344445555`]);

    // 5. P2-2: Malformed page-host response after staging ver cleans up the staged R2 version before returning 503.
    deletedVersions.length = 0;
    const malformedHost = {
      fetch: vi.fn(async (req: Request) => {
        const u = new URL(req.url);
        if (req.method === "POST") {
          return Response.json({ artifactId: existingPage.artifactId, type: "page", title: "Bad", ver: "eeee555566667777", fileCount: 0 });
        }
        if (req.method === "DELETE") {
          deletedVersions.push(u.pathname);
          return Response.json({ deleted: true });
        }
        return Response.json({ error: "unexpected" }, { status: 500 });
      }),
    };
    expect(await updatePageArchive(db, { ...env, ALOOK_PAGE_HOST: malformedHost }, "owner_1", "bot_1", existingPage.id, "att_v2")).toMatchObject({ ok: false, status: 503 });
    expect(deletedVersions).toEqual([`/alook/resources/${existingPage.artifactId}/versions/eeee555566667777`]);

    // 5. Host config / archive / page-host error paths.
    expect(await updatePageArchive(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", existingPage.id, "att_v2")).toMatchObject({ ok: false, status: 503 });
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValueOnce(null as never);
    expect(await updatePageArchive(db, env, "owner_1", "bot_1", existingPage.id, "att_missing")).toMatchObject({ ok: false, status: 403, code: "ATTACHMENT_FORWARD_FORBIDDEN" });
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValueOnce({
      id: "att_gone", r2Key: "att/gone.zip", filename: "gone.zip", contentType: "application/zip", size: 10, uploadScope: "bot",
    } as never);
    expect(await updatePageArchive(db, env, "owner_1", "bot_1", existingPage.id, "att_gone")).toMatchObject({ ok: false, status: 400 });
    const oversizedBucket = makeMemoryBucket({ "att/huge.zip": new Uint8Array(1) }).bucket;
    const origGet = oversizedBucket.get.bind(oversizedBucket);
    oversizedBucket.get = async (k) => {
      const obj = await origGet(k);
      return obj ? { ...obj, size: 17 * 1024 * 1024 } : null;
    };
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValueOnce({
      id: "att_huge", r2Key: "att/huge.zip", filename: "huge.zip", contentType: "application/zip", size: 10, uploadScope: "bot",
    } as never);
    expect(await updatePageArchive(db, { ...env, COMMUNITY_MEDIA: oversizedBucket }, "owner_1", "bot_1", existingPage.id, "att_huge")).toMatchObject({ ok: false, status: 400 });

    const errorHosts = [
      { fetch: vi.fn(async () => { throw new Error("network down"); }), expected: 503 },
      { fetch: vi.fn(async () => Response.json({ error: "bad zip" }, { status: 400 })), expected: 400 },
      { fetch: vi.fn(async () => new Response("not-json", { status: 200 })), expected: 503 },
      { fetch: vi.fn(async () => Response.json({ artifactId: "art_wrong" })), expected: 503 },
      { fetch: vi.fn(async () => Response.json({ artifactId: existingPage.artifactId, type: "docs", title: "Bad" })), expected: 503 },
    ];
    for (const h of errorHosts) {
      expect(await updatePageArchive(db, { ...env, ALOOK_PAGE_HOST: { fetch: h.fetch } }, "owner_1", "bot_1", existingPage.id, "att_v2")).toMatchObject({ ok: false, status: h.expected });
    }
  });
});

describe("registerPageArchive", () => {
  const db = {} as Parameters<typeof registerPageArchive>[0];
  const serviceKey = "test-page-host-service-key-32bytes-minimum-ok";

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("registers static HTML Page, handles idempotency, capacity limit, and entitlement race cleanup", async () => {
    const zipBytes = createPageZip([{ path: "index.html", data: new TextEncoder().encode("<h1>Hi</h1>") }], "hi");
    const { bucket } = makeMemoryBucket({ "att/hi.zip": zipBytes });
    const deleted: string[] = [];
    const pageHost = {
      fetch: vi.fn(async (req: Request) => {
        const u = new URL(req.url);
        if (req.method === "POST" && u.pathname.startsWith("/alook/import/")) {
          const artifactId = u.pathname.split("/").pop()!;
          return Response.json({ artifactId, type: "page", title: "Hi", ver: "111122223333" });
        }
        if (req.method === "DELETE") {
          deleted.push(u.pathname);
          return Response.json({ deleted: true });
        }
        return Response.json({ error: "unexpected" }, { status: 500 });
      }),
    };
    const env = {
      COMMUNITY_MEDIA: bucket,
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_PAGE_HOST: pageHost,
      ALOOK_PAGE_SERVICE_KEY: serviceKey,
    };

    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValue({
      id: "att_hi", r2Key: "att/hi.zip", filename: "hi.zip", contentType: "application/zip", size: zipBytes.byteLength, uploadScope: "bot",
    } as never);

    // 1. Idempotent re-register returns existing page.
    vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValueOnce({ id: "page_hi", type: "page", title: "Hi" } as never);
    expect(await registerPageArchive(db, env, "owner_1", "bot_1", "att_hi")).toEqual({
      ok: true,
      page: { kind: "alook_page", id: "page_hi", type: "page", title: "Hi" },
    });

    // 2. Capacity reached returns 409 before importing.
    vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValue(null as never);
    vi.spyOn(queries.productPlan, "getPageCapacitySummary").mockResolvedValueOnce({ ownedCount: 8, limit: 8 } as never);
    expect(await registerPageArchive(db, env, "owner_1", "bot_1", "att_hi")).toMatchObject({ ok: false, status: 409, code: "PAGE_LIMIT_REACHED" });

    // 3. Happy path creates page.
    vi.spyOn(queries.productPlan, "getPageCapacitySummary").mockResolvedValue({ ownedCount: 0, limit: 8 } as never);
    vi.spyOn(queries.communityPage, "createPage").mockResolvedValueOnce({ id: "page_created" } as never);
    expect(await registerPageArchive(db, env, "owner_1", "bot_1", "att_hi", "Hi")).toMatchObject({
      ok: true,
      page: { kind: "alook_page", type: "page", title: "Hi" },
    });

    // 4. Entitlement limit race cleans up imported artifact on page-host.
    vi.spyOn(queries.communityPage, "createPage").mockRejectedValueOnce(new Error("PAGE_LIMIT_REACHED"));
    vi.spyOn(queries.productPlan, "isPageEntitlementLimitError").mockReturnValueOnce(true);
    expect(await registerPageArchive(db, env, "owner_1", "bot_1", "att_hi")).toMatchObject({ ok: false, status: 409, code: "PAGE_LIMIT_REACHED" });
    expect(deleted.length).toBe(1);
  });

  it("loads page-zip cleanly and matches native CRC32 when node:zlib omits crc32", async () => {
    const sample = [{ path: "index.html", data: new TextEncoder().encode("<h1>CRC parity</h1>") }];
    const nativeZip = createPageZip(sample, "page");
    const realZlib = await import("node:zlib");
    vi.resetModules();
    vi.doMock("node:zlib", () => ({
      deflateRawSync: realZlib.deflateRawSync,
      inflateRawSync: realZlib.inflateRawSync,
    }));
    try {
      const mod = await import("./page-zip");
      const fallbackZip = mod.createPageZip(sample, "page");
      expect(Buffer.from(fallbackZip)).toEqual(Buffer.from(nativeZip));
      const inspected = mod.readPageZipEntries(fallbackZip);
      expect(mod.extractPageZipEntry(fallbackZip, inspected.files[0]!).toString("utf8")).toBe("<h1>CRC parity</h1>");
    } finally {
      vi.doUnmock("node:zlib");
      vi.resetModules();
    }
  });

  it(
    "enforces upload_scope provenance for bot publishers across registerSlidesAttachment, registerPageArchive, and updatePageArchive",
    async () => {
    vi.restoreAllMocks();
    vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValue(null as never);
    vi.spyOn(queries.productPlan, "getPageCapacitySummary").mockResolvedValue({ ownedCount: 0, limit: 20 } as never);
    vi.spyOn(queries.communityPage, "createPage").mockResolvedValue({ id: "page_ok" } as never);
    const md = new TextEncoder().encode("# Private Secret\n\nBody");
    const zip = createPageZip([{ path: "index.html", data: new TextEncoder().encode("<h1>Hi</h1>") }], "site");
    const { bucket } = makeMemoryBucket({ "att/private.md": md, "att/private.zip": zip });
    const hostFetch = vi.fn(async () => Response.json({ artifactId: "art_x", type: "page", title: "Hi" }));
    const env = {
      COMMUNITY_MEDIA: bucket,
      ALOOK_PAGE_ORIGIN: "https://alook.page",
      ALOOK_PAGE_HOST: { fetch: hostFetch },
      ALOOK_PAGE_SERVICE_KEY: "k".repeat(40),
    };

    // 1:1 DM attachment (getBotAttachableAttachmentById returns null) is rejected for bots
    const getAttachableSpy = vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById");
    getAttachableSpy.mockResolvedValueOnce(null as never);
    const dmDoc = await registerSlidesAttachment(db, env, "owner_1", "bot_1", "att_human_dm_md", undefined, { requiredUploadScope: "bot" });
    expect(dmDoc).toMatchObject({
      ok: false,
      status: 403,
      code: "ATTACHMENT_FORWARD_FORBIDDEN",
      hint: expect.stringContaining("1:1 DM attachments cannot be forwarded outward"),
    });
    expect(getAttachableSpy).toHaveBeenLastCalledWith(db, "att_human_dm_md", "bot_1", { ownUploadScope: "bot" });

    // bot can publish readable server-channel 'human' attachment returned by getBotAttachableAttachmentById
    getAttachableSpy.mockResolvedValueOnce({
      id: "att_srv_md", r2Key: "att/private.md", filename: "server.md", contentType: "text/markdown", size: md.byteLength, uploadScope: "human",
    } as never);
    const botSrvDoc = await registerSlidesAttachment(db, env, "owner_1", "bot_1", "att_srv_md", undefined, { requiredUploadScope: "bot" });
    expect(botSrvDoc.ok).toBe(true);

    // bot cannot bind 'remote_clone' archive or 1:1 DM archive (null) in registerPageArchive or updatePageArchive
    getAttachableSpy.mockResolvedValueOnce({
      id: "att_remote_zip", r2Key: "att/private.zip", filename: "site.zip", contentType: "application/zip", size: zip.byteLength, uploadScope: "remote_clone",
    } as never);
    expect(await registerPageArchive(db, env, "owner_1", "bot_1", "att_remote_zip", "Title", { requiredUploadScope: "bot" })).toMatchObject({
      ok: false,
      status: 403,
      code: "ATTACHMENT_FORWARD_FORBIDDEN",
    });
    expect(getAttachableSpy).toHaveBeenLastCalledWith(db, "att_remote_zip", "bot_1", { ownUploadScope: "bot" });

    vi.spyOn(queries.communityPage, "getOwnedPage").mockResolvedValueOnce({
      id: "page_1", artifactId: "art_1", archiveAttachmentId: "att_old", ownerUserId: "owner_1", botId: "bot_1", type: "page", title: "Old",
    } as never);
    getAttachableSpy.mockResolvedValueOnce(null as never);
    const updateRejected = await updatePageArchive(
      db, env, "owner_1", "bot_1", "page_1", "att_dm_zip", "New", { requiredUploadScope: "bot" },
    );
    expect(updateRejected).toMatchObject({ ok: false, status: 403, code: "ATTACHMENT_FORWARD_FORBIDDEN" });
    expect(hostFetch).not.toHaveBeenCalled();
  });

  it("registers a valid dashboard attachment with KPI excerpt and rejects invalid JSON", async () => {
    vi.restoreAllMocks();
    vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValue(null as never);
    vi.spyOn(queries.productPlan, "getPageCapacitySummary").mockResolvedValue({ ownedCount: 0, limit: 20 } as never);
    vi.spyOn(queries.communityPage, "createPage").mockResolvedValue({ id: "page_dash" } as never);
    const valid = new TextEncoder().encode(JSON.stringify({
      datasets: { kpi: { columns: [{ key: "v", label: "ARR", type: "currency" }], rows: [[50000]] } },
      widgets: [{ id: "m1", type: "metric", title: "ARR", dataset: "kpi", value: "v" }],
    }));
    const bad = new TextEncoder().encode("{not-json");
    const { bucket } = makeMemoryBucket({ "att/ok.json": valid, "att/bad.json": bad });
    const getAttach = vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById");
    const att = (id: string, r2Key: string, size: number) =>
      ({ id, r2Key, filename: `${id}.json`, contentType: "application/json", size, uploadScope: "bot" });

    getAttach.mockResolvedValueOnce(att("att_ok", "att/ok.json", valid.byteLength) as never);
    const created = await registerDocBackedAttachment(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", "att_ok", "dashboard", "Pulse");
    expect(created).toMatchObject({ ok: true, page: { type: "dashboard", excerpt: expect.stringContaining("ARR:") } });

    getAttach.mockResolvedValueOnce(att("att_bad", "att/bad.json", bad.byteLength) as never);
    expect(await registerDocBackedAttachment(db, { COMMUNITY_MEDIA: bucket }, "owner_1", "bot_1", "att_bad", "dashboard"))
      .toMatchObject({ ok: false, status: 400 });
  });

  it(
    "parallelizes independent D1 reads in updatePageArchive and registerPageArchive with exact error precedence",
    async () => {
    vi.restoreAllMocks();
    const zipBytes = createPageZip([{ path: "index.html", data: new TextEncoder().encode("<h1>v2</h1>") }], "v2");
    const { bucket } = makeMemoryBucket({ "att/v2.zip": zipBytes });
    const fakeDb = { select: vi.fn() } as unknown as Parameters<typeof updatePageArchive>[0];
    const pageHost = {
      fetch: vi.fn(async (req: Request) => {
        const u = new URL(req.url);
        if (req.method === "POST") {
          return Response.json({
            artifactId: "art_p1",
            type: "page",
            title: "Updated",
            ver: "112233445566",
            fileCount: 1,
            previousVer: "aabbccddeeff",
          });
        }
        return Response.json({ ok: true, path: u.pathname });
      }),
    };
    const env = {
      COMMUNITY_MEDIA: bucket,
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_PAGE_HOST: pageHost,
      ALOOK_PAGE_SERVICE_KEY: serviceKey,
    };

    // 1. updatePageArchive launches getOwnedPage, read-only guard, and attachment lookup concurrently
    let resolvePage!: (v: unknown) => void;
    let resolveRo!: (v: boolean) => void;
    let resolveAtt!: (v: unknown) => void;
    const ownedSpy = vi.spyOn(queries.communityPage, "getOwnedPage").mockImplementationOnce(
      () => new Promise((r) => { resolvePage = r; }) as never,
    );
    const roSpy = vi.spyOn(queries.communityPage, "isPageBoundToReadOnlyServerForBot").mockImplementationOnce(
      () => new Promise((r) => { resolveRo = r; }),
    );
    const attSpy = vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockImplementationOnce(
      () => new Promise((r) => { resolveAtt = r; }) as never,
    );
    vi.spyOn(queries.communityPage, "updateOwnedStaticPage").mockResolvedValueOnce({ id: "page_1" } as never);

    const updPromise = updatePageArchive(fakeDb, env, "owner_1", "bot_1", "page_1", "att_v2", "Updated");
    await Promise.resolve();
    expect(ownedSpy).toHaveBeenCalledTimes(1);
    expect(roSpy).toHaveBeenCalledTimes(1);
    expect(attSpy).toHaveBeenCalledTimes(1);
    resolvePage({
      id: "page_1",
      artifactId: "art_p1",
      archiveAttachmentId: "att_v1",
      ownerUserId: "owner_1",
      botId: "bot_1",
      type: "page",
      title: "Old",
    });
    resolveRo(false);
    resolveAtt({
      id: "att_v2",
      r2Key: "att/v2.zip",
      filename: "v2.zip",
      contentType: "application/zip",
      size: zipBytes.byteLength,
      uploadScope: "bot",
    });
    expect(await updPromise).toMatchObject({ ok: true, page: { id: "page_1", title: "Updated" } });

    // 2. Exact precedence in updatePageArchive: 404 > 400 > 403(read-only) > 403(attachment)
    ownedSpy.mockResolvedValueOnce(null as never);
    roSpy.mockResolvedValueOnce(true);
    attSpy.mockRejectedValueOnce(new Error("att_boom"));
    expect(await updatePageArchive(fakeDb, env, "owner_1", "bot_1", "page_missing", "att_v2")).toMatchObject({
      ok: false,
      status: 404,
    });

    ownedSpy.mockResolvedValueOnce({
      id: "page_doc",
      artifactId: "doc_1",
      archiveAttachmentId: "att_v1",
      ownerUserId: "owner_1",
      botId: "bot_1",
      type: "docs",
      title: "Doc",
    } as never);
    roSpy.mockResolvedValueOnce(true);
    attSpy.mockResolvedValueOnce(null as never);
    expect(await updatePageArchive(fakeDb, env, "owner_1", "bot_1", "page_doc", "att_v2")).toMatchObject({
      ok: false,
      status: 400,
    });

    ownedSpy.mockResolvedValueOnce({
      id: "page_ro",
      artifactId: "art_ro",
      archiveAttachmentId: "att_v1",
      ownerUserId: "owner_1",
      botId: "bot_1",
      type: "page",
      title: "RO",
    } as never);
    roSpy.mockResolvedValueOnce(true);
    attSpy.mockResolvedValueOnce(null as never);
    expect(await updatePageArchive(fakeDb, env, "owner_1", "bot_1", "page_ro", "att_v2")).toMatchObject({
      ok: false,
      status: 403,
      error: expect.stringContaining("read-only"),
    });

    // 3. registerPageArchive: attachment + capacity run concurrently after idempotency check,
    // and missing R2 object (400) still precedes PAGE_LIMIT_REACHED (409)
    const readableSpy = vi.spyOn(queries.communityPage, "getReadableResource");
    const capSpy = vi.spyOn(queries.productPlan, "getPageCapacitySummary");
    readableSpy.mockResolvedValueOnce(null as never);
    let resolveRegAtt!: (v: unknown) => void;
    let resolveRegCap!: (v: unknown) => void;
    attSpy.mockImplementationOnce(() => new Promise((r) => { resolveRegAtt = r; }) as never);
    capSpy.mockImplementationOnce(() => new Promise((r) => { resolveRegCap = r; }) as never);
    const regPromise = registerPageArchive(fakeDb, env, "owner_1", "bot_1", "att_missing_r2");
    await Promise.resolve();
    await Promise.resolve();
    expect(attSpy).toHaveBeenCalledTimes(5);
    expect(capSpy).toHaveBeenCalledTimes(1);
    resolveRegAtt({
      id: "att_missing_r2",
      r2Key: "att/not-in-r2.zip",
      filename: "gone.zip",
      contentType: "application/zip",
      size: 12,
      uploadScope: "bot",
    });
    resolveRegCap({ ownedCount: 8, limit: 8 });
    expect(await regPromise).toMatchObject({ ok: false, status: 400 });
  });

  it("supports first-class type: 'game' on registerPageArchive and preserves it on updatePageArchive", async () => {
    const { PageTypeSchema, isStaticHtmlPageType, getAlookPageEmbeds } = await import("../index");
    expect(PageTypeSchema.parse("game")).toBe("game");
    expect(isStaticHtmlPageType("game")).toBe(true);
    expect(isStaticHtmlPageType("docs")).toBe(false);
    expect(getAlookPageEmbeds([{ kind: "alook_page", id: "pg_g1", type: "game", title: "Pong" }]))
      .toEqual([{ kind: "alook_page", id: "pg_g1", type: "game", title: "Pong" }]);

    const fakeDb = {} as Parameters<typeof registerPageArchive>[0];
    const importedHeaders: Record<string, string>[] = [];
    const committedBodies: unknown[] = [];
    const r2Bytes = new TextEncoder().encode("PK");
    const { bucket } = makeMemoryBucket({ "att/g1.zip": r2Bytes, "att/g2.zip": r2Bytes });
    const env = {
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_PAGE_SERVICE_KEY: serviceKey,
      COMMUNITY_MEDIA: bucket,
      ALOOK_PAGE_HOST: {
        fetch: async (req: Request) => {
          const url = new URL(req.url);
          if (url.pathname.startsWith("/alook/import/")) {
            importedHeaders.push(Object.fromEntries(req.headers.entries()));
            const aid = url.pathname.split("/").at(-1)!;
            return Response.json({
              artifactId: aid, type: req.headers.get("x-alook-type") ?? "page",
              title: "Pong", ver: "abcd1234", fileCount: 1,
            });
          }
          if (url.pathname.endsWith("/manifest") && req.method === "PUT") {
            committedBodies.push(await req.json());
            return Response.json({ ok: true });
          }
          return new Response("not found", { status: 404 });
        },
      },
    };

    vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValueOnce(null as never);
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValueOnce({
      id: "att_game_1", r2Key: "att/g1.zip", filename: "game.zip",
      contentType: "application/zip", size: 2, uploadScope: "bot",
    } as never);
    vi.spyOn(queries.productPlan, "getPageCapacitySummary")
      .mockResolvedValueOnce({ ownedCount: 0, limit: 10, isFounder: false, plan: "free" } as never);
    const createSpy = vi.spyOn(queries.communityPage, "createPage")
      .mockImplementationOnce(async (_db, data) => data as never);

    const reg = await registerPageArchive(fakeDb, env, "owner_1", "bot_1", "att_game_1", "Pong", { type: "game" });
    expect(reg).toEqual({
      ok: true,
      page: { kind: "alook_page", id: expect.stringMatching(/^page_/), type: "game", title: "Pong" },
    });
    expect(importedHeaders[0]?.["x-alook-type"]).toBe("game");
    expect(createSpy).toHaveBeenCalledWith(fakeDb, expect.objectContaining({ type: "game", title: "Pong" }));

    const gameRow = {
      id: "page_game_1", artifactId: "art_game_1", archiveAttachmentId: "att_game_1",
      ownerUserId: "owner_1", botId: "bot_1", type: "game", title: "Pong", createdAt: "2027-01-01T00:00:00.000Z",
    };
    vi.spyOn(queries.communityPage, "getOwnedPage").mockResolvedValueOnce(gameRow as never);
    vi.spyOn(queries.communityPage, "isPageBoundToReadOnlyServerForBot").mockResolvedValueOnce(false);
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValueOnce({
      id: "att_game_2", r2Key: "att/g2.zip", filename: "game2.zip",
      contentType: "application/zip", size: 2, uploadScope: "bot",
    } as never);
    vi.spyOn(queries.communityPage, "updateOwnedStaticPage").mockResolvedValueOnce({
      ...gameRow, archiveAttachmentId: "att_game_2", title: "Pong v2",
    } as never);

    const upd = await updatePageArchive(fakeDb, env, "owner_1", "bot_1", "page_game_1", "att_game_2", "Pong v2");
    expect(upd).toEqual({ ok: true, page: { kind: "alook_page", id: "page_game_1", type: "game", title: "Pong" } });
    expect(importedHeaders[1]?.["x-alook-type"]).toBe("game");
    expect(committedBodies[0]).toMatchObject({ type: "game", title: "Pong" });

    // Explicit type: "page" forwards x-alook-type: page on register and update (overrides .artifact.json: "game")
    vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValueOnce(null as never);
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValueOnce({
      id: "att_game_1", r2Key: "att/g1.zip", filename: "game.zip",
      contentType: "application/zip", size: 2, uploadScope: "bot",
    } as never);
    vi.spyOn(queries.productPlan, "getPageCapacitySummary")
      .mockResolvedValueOnce({ ownedCount: 0, limit: 10, isFounder: false, plan: "free" } as never);
    vi.spyOn(queries.communityPage, "createPage").mockImplementationOnce(async (_db, data) => data as never);
    const regPage = await registerPageArchive(fakeDb, env, "owner_1", "bot_1", "att_game_1", "Doc", { type: "page" });
    expect(regPage).toMatchObject({ ok: true, page: { type: "page" } });
    expect(importedHeaders[2]?.["x-alook-type"]).toBe("page");

    const pageRow = { ...gameRow, id: "page_plain_1", artifactId: "art_plain_1", type: "page" };
    vi.spyOn(queries.communityPage, "getOwnedPage").mockResolvedValueOnce(pageRow as never);
    vi.spyOn(queries.communityPage, "isPageBoundToReadOnlyServerForBot").mockResolvedValueOnce(false);
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValueOnce({
      id: "att_game_2", r2Key: "att/g2.zip", filename: "game2.zip",
      contentType: "application/zip", size: 2, uploadScope: "bot",
    } as never);
    vi.spyOn(queries.communityPage, "updateOwnedStaticPage").mockResolvedValueOnce({
      ...pageRow, archiveAttachmentId: "att_game_2",
    } as never);
    const updPage = await updatePageArchive(fakeDb, env, "owner_1", "bot_1", "page_plain_1", "att_game_2");
    expect(updPage).toMatchObject({ ok: true, page: { type: "page" } });
    expect(importedHeaders[3]?.["x-alook-type"]).toBe("page");
    expect(committedBodies[1]).toMatchObject({ type: "page" });

    // Non-static type returned by page-host on import is rejected with 503
    vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValueOnce(null as never);
    vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById").mockResolvedValueOnce({
      id: "att_game_1", r2Key: "att/g1.zip", filename: "game.zip",
      contentType: "application/zip", size: 2, uploadScope: "bot",
    } as never);
    vi.spyOn(queries.productPlan, "getPageCapacitySummary")
      .mockResolvedValueOnce({ ownedCount: 0, limit: 10, isFounder: false, plan: "free" } as never);
    const badHostEnv = {
      ...env,
      ALOOK_PAGE_HOST: {
        fetch: async (req: Request) => Response.json({
          artifactId: new URL(req.url).pathname.split("/").at(-1), type: "docs", title: "Bad", ver: "abcd1234",
        }),
      },
    };
    expect(await registerPageArchive(fakeDb, badHostEnv, "owner_1", "bot_1", "att_game_1"))
      .toMatchObject({ ok: false, status: 503, error: "Invalid Page host response" });
  });

  it("publishes type: 'skill' from SKILL.md or ZIP with nested assets and cleans up on failure", async () => {
    const fakeDb = {} as Parameters<typeof registerDocBackedAttachment>[0];
    const skillMd = "---\nname: Release Audit\ndescription: Checks PR readiness.\n---\n# Body\nRun scripts/check.py";
    const zipBytes = createPageZip([
      { path: "SKILL.md", data: new TextEncoder().encode(skillMd) },
      { path: "scripts/check.py", data: new TextEncoder().encode("print('ok')\n") },
      { path: "references/guide.md", data: new TextEncoder().encode("# Guide\n") },
      { path: "assets/fake.png", data: new TextEncoder().encode("<script>alert(1)</script>") },
    ], "skill");
    const badMissingMd = createPageZip([{ path: "scripts/check.py", data: new TextEncoder().encode("x") }], "skill");
    const badUnsafePath = createPageZip([
      { path: "SKILL.md", data: new TextEncoder().encode(skillMd) },
      { path: ".git/config", data: new TextEncoder().encode("secret") },
    ], "skill");
    const badTooMany = createPageZip([
      { path: "SKILL.md", data: new TextEncoder().encode(skillMd) },
      ...Array.from({ length: 41 }, (_, i) => ({
        path: `scripts/f${i}.txt`,
        data: new TextEncoder().encode("a"),
      })),
    ], "skill");
    const badEmptyMd = createPageZip([{ path: "SKILL.md", data: new Uint8Array(0) }], "skill");

    const { bucket, store } = makeMemoryBucket({
      "att/skill.md": new TextEncoder().encode(skillMd),
      "att/skill.zip": zipBytes,
      "att/missing.zip": badMissingMd,
      "att/unsafe.zip": badUnsafePath,
      "att/toomany.zip": badTooMany,
      "att/emptymd.zip": badEmptyMd,
    });
    const env = { COMMUNITY_MEDIA: bucket };

    const mockPublishDeps = (att: {
      id: string; r2Key: string; filename: string; contentType: string; size: number;
    }) => {
      vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValueOnce(null as never);
      vi.spyOn(queries.communityAttachment, "getBotAttachableAttachmentById")
        .mockResolvedValueOnce({ ...att, uploadScope: "bot" } as never);
      vi.spyOn(queries.productPlan, "getPageCapacitySummary")
        .mockResolvedValueOnce({ ownedCount: 0, limit: 10, isFounder: false, plan: "free" } as never);
    };

    // 1. Single SKILL.md
    mockPublishDeps({
      id: "att_skl_md", r2Key: "att/skill.md", filename: "SKILL.md", contentType: "text/markdown", size: skillMd.length,
    });
    vi.spyOn(queries.communityPage, "createPage").mockImplementationOnce(async (_db, data) => data as never);
    const mdRes = await registerDocBackedAttachment(fakeDb, env, "owner_1", "bot_1", "att_skl_md", "skill");
    expect(mdRes).toMatchObject({
      ok: true,
      page: { kind: "alook_page", type: "skill", title: "Release Audit", excerpt: "Checks PR readiness." },
    });

    // 2. Skill ZIP archive writes SKILL.md + nested assets to R2
    mockPublishDeps({
      id: "att_skl_zip",
      r2Key: "att/skill.zip",
      filename: "skill.zip",
      contentType: "application/zip",
      size: zipBytes.byteLength,
    });
    vi.spyOn(queries.communityPage, "createPage").mockImplementationOnce(async (_db, data) => data as never);
    const zipRes = await registerDocBackedAttachment(fakeDb, env, "owner_1", "bot_1", "att_skl_zip", "skill");
    expect(zipRes).toMatchObject({
      ok: true,
      page: { kind: "alook_page", type: "skill", title: "Release Audit", excerpt: "Checks PR readiness." },
    });
    if (zipRes.ok) {
      expect(store.has(`docs/${zipRes.page.id}/content.md`)).toBe(true);
      expect(store.has(`pages/${zipRes.page.id}/assets/scripts/check.py`)).toBe(true);
      expect(store.has(`pages/${zipRes.page.id}/assets/references/guide.md`)).toBe(true);
      expect(store.get(`pages/${zipRes.page.id}/assets/assets/fake.png`)?.contentType).toBe("application/octet-stream");
    }

    // 3. Invalid ZIP archives fail with 400
    for (const [id, key, bytes, errRe] of [
      ["att_skl_miss", "att/missing.zip", badMissingMd, /root SKILL\.md/],
      ["att_skl_unsafe", "att/unsafe.zip", badUnsafePath, /Invalid or duplicate skill asset/],
      ["att_skl_many", "att/toomany.zip", badTooMany, /exceeds 40 assets/],
      ["att_skl_empty", "att/emptymd.zip", badEmptyMd, /SKILL\.md cannot be empty/],
    ] as const) {
      mockPublishDeps({ id, r2Key: key, filename: "bad.zip", contentType: "application/zip", size: bytes.byteLength });
      const res = await registerDocBackedAttachment(fakeDb, env, "owner_1", "bot_1", id, "skill");
      expect(res, id).toMatchObject({ ok: false, status: 400, error: expect.stringMatching(errRe) });
    }

    // 4. Re-registering an existing docs attachment as skill returns 409 BEFORE touching R2
    const r2PutSpy = vi.spyOn(bucket, "put");
    r2PutSpy.mockClear();
    vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValueOnce({
      id: "page_existing_doc",
      type: "docs",
      title: "Existing Doc",
      ownerUserId: "owner_1",
    } as never);
    const crossTypeRes = await registerDocBackedAttachment(fakeDb, env, "owner_1", "bot_1", "att_skl_md", "skill");
    expect(crossTypeRes).toMatchObject({
      ok: false,
      status: 409,
      error: "Attachment is already registered as a different Page type",
    });
    expect(r2PutSpy).not.toHaveBeenCalled();

    // 4b. Re-registering skill/slides as page/game (or omitted type), or page as game, returns 409 without touching R2
    const hostEnv = {
      ...env,
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_PAGE_HOST: { fetch: vi.fn() },
      ALOOK_PAGE_SERVICE_KEY: serviceKey,
    };
    for (const [existingType, requestedType] of [
      ["skill", undefined],
      ["slides", "page"],
      ["page", "game"],
    ] as const) {
      vi.spyOn(queries.communityPage, "getReadableResource").mockResolvedValueOnce({
        id: "page_existing_zip",
        type: existingType,
        title: "Existing",
        ownerUserId: "owner_1",
      } as never);
      const res = await registerPageArchive(
        fakeDb, hostEnv, "owner_1", "bot_1", "att_skl_zip", undefined,
        requestedType ? { type: requestedType } : undefined,
      );
      expect(res, `${existingType}->${requestedType ?? "default"}`).toMatchObject({
        ok: false,
        status: 409,
        error: "Attachment is already registered as a different Page type",
      });
    }
    expect(hostEnv.ALOOK_PAGE_HOST.fetch).not.toHaveBeenCalled();
    expect(r2PutSpy).not.toHaveBeenCalled();
    r2PutSpy.mockRestore();

    // 5. Cleanup deletes both doc and skill assets when createPage returns null
    mockPublishDeps({
      id: "att_skl_cleanup",
      r2Key: "att/skill.zip",
      filename: "skill.zip",
      contentType: "application/zip",
      size: zipBytes.byteLength,
    });
    vi.spyOn(queries.communityPage, "createPage").mockResolvedValueOnce(null as never);
    const failRes = await registerDocBackedAttachment(fakeDb, env, "owner_1", "bot_1", "att_skl_cleanup", "skill");
    expect(failRes).toMatchObject({ ok: false, status: 404 });
    const leaked = [...store.keys()].filter((k) => k.includes("att_skl_cleanup"));
    expect(leaked).toEqual([]);
  });
});

describe("doc-storage AST precompute cache", () => {
  it("persists ast.json for docs/skill on write, skips slides/dashboard, validates corrupt reads, and cleans up on delete", async () => {
    const {
      deleteDocFromR2,
      docAstKey,
      readDocAstFromR2,
      writeDocToR2,
    } = await import("./doc-storage");
    const { bucket, store } = makeMemoryBucket();

    const docRes = await writeDocToR2({ COMMUNITY_MEDIA: bucket }, {
      pageId: "pg_ast_doc",
      ownerUserId: "owner_1",
      markdown: "# Hello\n\nBody text.",
      title: "Hello",
      updatedBy: "owner_1",
      type: "docs",
    });
    expect(docRes.ok).toBe(true);
    if (!docRes.ok) return;
    expect(store.has(docAstKey("pg_ast_doc"))).toBe(true);
    const cachedDoc = await readDocAstFromR2({ COMMUNITY_MEDIA: bucket }, "pg_ast_doc");
    expect(cachedDoc?.sourceEtag).toBe(docRes.etag);
    expect(cachedDoc?.doc.type).toBe("doc");

    const skillRes = await writeDocToR2({ COMMUNITY_MEDIA: bucket }, {
      pageId: "pg_ast_skill",
      ownerUserId: "owner_1",
      markdown: "---\nname: Deploy\ndescription: Ship it\n---\n# Deploy\n\nStep 1.",
      title: "Deploy",
      updatedBy: "owner_1",
      type: "skill",
    });
    expect(skillRes.ok).toBe(true);
    const cachedSkill = await readDocAstFromR2({ COMMUNITY_MEDIA: bucket }, "pg_ast_skill");
    expect(cachedSkill?.doc.type).toBe("doc");
    expect(JSON.stringify(cachedSkill?.doc)).not.toContain("description: Ship it");

    // Slides and dashboard do not write ast.json
    await writeDocToR2({ COMMUNITY_MEDIA: bucket }, {
      pageId: "pg_ast_slides",
      ownerUserId: "owner_1",
      markdown: "# Slide 1",
      title: "Slide 1",
      updatedBy: "owner_1",
      type: "slides",
    });
    expect(store.has(docAstKey("pg_ast_slides"))).toBe(false);

    await writeDocToR2({ COMMUNITY_MEDIA: bucket }, {
      pageId: "pg_ast_dash",
      ownerUserId: "owner_1",
      markdown: JSON.stringify({
        datasets: { d: { columns: [{ key: "v", label: "V", type: "number" }], rows: [[1]] } },
        widgets: [{ id: "w1", type: "metric", dataset: "d", value: "v" }],
      }),
      title: "Dash",
      updatedBy: "owner_1",
      type: "dashboard",
    });
    expect(store.has(docAstKey("pg_ast_dash"))).toBe(false);

    // Invalid / missing / bad-version / empty-etag reads fail closed to null
    expect(await readDocAstFromR2({}, "pg_ast_doc")).toBeNull();
    expect(await readDocAstFromR2({ COMMUNITY_MEDIA: bucket }, "pg_missing")).toBeNull();
    await bucket.put(docAstKey("pg_corrupt"), new TextEncoder().encode("{bad-json"));
    expect(await readDocAstFromR2({ COMMUNITY_MEDIA: bucket }, "pg_corrupt")).toBeNull();
    await bucket.put(docAstKey("pg_bad_ver"), new TextEncoder().encode(JSON.stringify({
      version: 99, sourceEtag: "e1", doc: { type: "doc", content: [] },
    })));
    expect(await readDocAstFromR2({ COMMUNITY_MEDIA: bucket }, "pg_bad_ver")).toBeNull();
    await bucket.put(docAstKey("pg_empty_etag"), new TextEncoder().encode(JSON.stringify({
      version: 1, sourceEtag: '""', doc: { type: "doc", content: [] },
    })));
    expect(await readDocAstFromR2({ COMMUNITY_MEDIA: bucket }, "pg_empty_etag")).toBeNull();

    // deleteDocFromR2 removes both content.md and ast.json
    await deleteDocFromR2({ COMMUNITY_MEDIA: bucket }, "pg_ast_doc");
    expect(store.has("docs/pg_ast_doc/content.md")).toBe(false);
    expect(store.has(docAstKey("pg_ast_doc"))).toBe(false);
  });
});
