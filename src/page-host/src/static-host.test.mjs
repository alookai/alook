import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it, beforeEach } from "vitest";
import { handleStaticPageHostRequest, resetStaticHostMemoForTests } from "./static-host.mjs";
import { StaticZipError, unpackStaticPageZip } from "./zip.mjs";

const SERVICE_KEY = "test-page-host-service-key-32bytes-minimum-ok";

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(entries, options = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const deflate = entry.deflate ?? options.deflate ?? false;
    const packed = deflate ? deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;
    const crc = crc32(raw);
    const flags = 1 << 11;
    const madeBy = entry.symlink ? (3 << 8) : 0;
    const extAttr = entry.symlink ? ((0o120777 << 16) >>> 0) : 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, packed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(madeBy, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(extAttr, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + packed.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function createMemoryR2() {
  const store = new Map();
  return {
    store,
    async put(key, value, opts = {}) {
      const bytes = value instanceof Uint8Array
        ? new Uint8Array(value)
        : Buffer.from(typeof value === "string" ? value : await new Response(value).arrayBuffer());
      store.set(key, { bytes, httpMetadata: opts.httpMetadata ?? {} });
    },
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        httpMetadata: entry.httpMetadata,
        body: new Uint8Array(entry.bytes),
        async arrayBuffer() {
          return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength);
        },
        async json() {
          return JSON.parse(Buffer.from(entry.bytes).toString("utf8"));
        },
      };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
    },
    async list({ prefix = "", limit = 500 } = {}) {
      const matched = [...store.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit);
      return { objects: matched.map((key) => ({ key })), truncated: false };
    },
  };
}

function makeEnv(bucket, overrides = {}) {
  return {
    PAGES_BUCKET: bucket,
    ALOOK_PAGE_SERVICE_KEY: SERVICE_KEY,
    ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
    ALOOK_CONTENT_ORIGIN: "https://{id}.alook.page",
    ALOOK_WEB_ORIGIN: "https://alook.ai",
    ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
    ALOOK_EMBED_ORIGINS: "[\"https://alook.ai\",\"https://alook.page\"]",
    ...overrides,
  };
}

describe("zip validator & unpacker", () => {
  it("strips a single enclosing directory and inflates deflated entries", () => {
    const zip = makeZip([
      { name: "my-site/index.html", data: "<h1>Hello</h1>", deflate: true },
      { name: "my-site/assets/app.js", data: "console.log(1)", deflate: true },
    ]);
    const { files } = unpackStaticPageZip(zip);
    expect([...files.keys()].sort()).toEqual(["assets/app.js", "index.html"]);
    expect(Buffer.from(files.get("index.html")).toString("utf8")).toBe("<h1>Hello</h1>");
  });

  it("rejects symlinks, traversal, hidden files, and duplicate folded names", () => {
    expect(() => unpackStaticPageZip(makeZip([{ name: "link", data: "/etc/passwd", symlink: true }]))).toThrow(StaticZipError);
    expect(() => unpackStaticPageZip(makeZip([{ name: "../escape.html", data: "x" }]))).toThrow(StaticZipError);
    expect(() => unpackStaticPageZip(makeZip([{ name: ".env", data: "SECRET=1" }]))).toThrow(StaticZipError);
    expect(() => unpackStaticPageZip(makeZip([
      { name: "Index.html", data: "a" },
      { name: "index.html", data: "b" },
    ]))).toThrow(StaticZipError);
  });
});

describe("static HTML page host", () => {
  beforeEach(() => {
    resetStaticHostMemoForTests();
  });

  it("imports a static HTML bundle without .artifact.json, serves private direct URL, and cleans up on delete", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_abc123456789";
    const zip = makeZip([
      { name: "site/index.html", data: "<!doctype html><title>Quarterly Report</title><h1>Hi</h1>", deflate: true },
      { name: "site/app.js", data: "window.__ok = true;", deflate: true },
    ]);

    const imp = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
        body: zip,
      }),
      env,
    );
    expect(imp.status).toBe(200);
    const imported = await imp.json();
    expect(imported).toMatchObject({ artifactId, type: "page", title: "Quarterly Report" });

    const opened = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ subject: "user_1", name: "Gus", role: "editor" }),
      }),
      env,
    );
    expect(opened.status).toBe(200);
    const openData = await opened.json();
    expect(openData.staticDirect).toBe(true);
    expect(openData.contentOrigin).toBe("https://art-abc123456789.alook.page");
    expect(openData.directUrl).toMatch(/^https:\/\/art-abc123456789\.alook\.page\/_p\/[a-f0-9]{12}\/[^/]+\/index\.html$/);

    const htmlRes = await handleStaticPageHostRequest(
      new Request(openData.directUrl, {
        headers: { referer: "https://alook.ai/", "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
      }),
      env,
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(htmlRes.headers.get("content-security-policy")).toBe("frame-ancestors https://alook.ai https://alook.page");
    expect(await htmlRes.text()).toContain("<h1>Hi</h1>");

    const jsUrl = openData.directUrl.replace(/index\.html$/, "app.js");
    const jsRes = await handleStaticPageHostRequest(
      new Request(jsUrl, { headers: { "sec-fetch-site": "same-origin" } }),
      env,
    );
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(jsRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");

    const evilRes = await handleStaticPageHostRequest(
      new Request(openData.directUrl, {
        headers: { referer: "https://evil.example/", "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
      }),
      env,
    );
    expect(evilRes.status).toBe(403);

    const del = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/resources/${artifactId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${SERVICE_KEY}` },
      }),
      env,
    );
    expect(del.status).toBe(200);
    expect(bucket.store.size).toBe(0);
  });

  it("rejects non-static .artifact.json types and missing index.html", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_badtype12345";

    const nonStaticZip = makeZip([
      { name: ".artifact.json", data: JSON.stringify({ type: "docs", title: "Old Doc" }) },
      { name: "index.html", data: "<h1>Fake</h1>" },
    ]);
    const res1 = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
        body: nonStaticZip,
      }),
      env,
    );
    expect(res1.status).toBe(400);

    const noIndexZip = makeZip([{ name: "README.md", data: "hi" }]);
    const res2 = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
        body: noIndexZip,
      }),
      env,
    );
    expect(res2.status).toBe(400);
  });

  it("decodes percent-encoded non-ASCII and emoji x-alook-title headers safely", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_unicode12345";
    const zip = makeZip([{ name: "index.html", data: "<h1>Hi</h1>" }]);
    const title = "项目进度看板 🚀"; // cjk-fixture

    const imported = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${SERVICE_KEY}`,
          "content-type": "application/zip",
          "x-alook-title": encodeURIComponent(title),
        },
        body: zip,
      }),
      env,
    );
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({ artifactId, type: "page", title });

    const malformed = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${SERVICE_KEY}`,
          "content-type": "application/zip",
          "x-alook-title": "100% Raw Title",
        },
        body: zip,
      }),
      env,
    );
    expect(malformed.status).toBe(200);
    expect(await malformed.json()).toMatchObject({ artifactId, type: "page", title: "100% Raw Title" });
  });

  it("serves public share shell on alook.page and revokes immediately on invalidate", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_pub123456789";
    const token = "A".repeat(43);
    const tokenHash = createHash("sha256").update(token).digest("hex").slice(0, 24);

    await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip", "x-alook-title": "Launch Demo" },
        body: makeZip([{ name: "index.html", data: "<h1>Public</h1>" }]),
      }),
      env,
    );

    const syncRes = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/public-share/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ tokenHash, title: "Launch Demo" }),
      }),
      env,
    );
    expect(syncRes.status).toBe(200);

    const shellRes = await handleStaticPageHostRequest(new Request(`https://alook.page/${token}`), env);
    expect(shellRes.status).toBe(200);
    const shellHtml = await shellRes.text();
    expect(shellHtml).toContain("Launch Demo");
    expect(shellHtml).toContain("Made with");
    const srcMatch = /src="(https:\/\/art-pub123456789\.alook\.page\/_pub\/[^"]+)"/.exec(shellHtml);
    expect(srcMatch).not.toBeNull();

    const frameRes = await handleStaticPageHostRequest(
      new Request(srcMatch[1], {
        headers: { referer: "https://alook.page/", "sec-fetch-dest": "iframe", "sec-fetch-site": "same-site" },
      }),
      env,
    );
    expect(frameRes.status).toBe(200);
    expect(await frameRes.text()).toContain("<h1>Public</h1>");

    const logoRes = await handleStaticPageHostRequest(new Request("https://alook.page/alook.svg"), env);
    expect(logoRes.status).toBe(200);
    expect(logoRes.headers.get("content-type")).toContain("image/svg+xml");

    await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/invalidate/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}` },
      }),
      env,
    );

    const afterRevoke = await handleStaticPageHostRequest(
      new Request(srcMatch[1], {
        headers: { referer: "https://alook.page/", "sec-fetch-dest": "iframe", "sec-fetch-site": "same-site" },
      }),
      env,
    );
    expect(afterRevoke.status).toBe(404);
  });

  it("stages, commits in-place updates, purges public shell cache, cleans old versions, and rolls back failed stages", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_upd123456789";
    const token = "B".repeat(43);
    const tokenHash = createHash("sha256").update(token).digest("hex").slice(0, 24);
    const edgeStore = new Map();
    const prevCaches = globalThis.caches;
    globalThis.caches = {
      default: {
        async match(url) {
          const entry = edgeStore.get(String(url));
          return entry ? entry.clone() : undefined;
        },
        async put(url, res) {
          edgeStore.set(String(url), res.clone());
        },
        async delete(url) {
          return edgeStore.delete(String(url));
        },
      },
    };
    try {
      const zipV1 = makeZip([
        { name: "index.html", data: "<h1>Version 1</h1><script src='app.js'></script>" },
        { name: "app.js", data: "console.log('v1')" },
      ]);
      const initRes = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
          method: "POST",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip", "x-alook-title": "Initial Title" },
          body: zipV1,
        }),
        env,
      );
      expect(initRes.status).toBe(200);
      const v1 = await initRes.json();

      await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/public-share/${artifactId}`, {
          method: "POST",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ tokenHash, title: "Initial Title" }),
        }),
        env,
      );

      // Warm public shell edge cache for v1.
      const shellV1Miss = await handleStaticPageHostRequest(new Request(`https://alook.page/${token}`), env);
      expect(shellV1Miss.headers.get("x-alook-cache")).toBe("MISS");
      const shellV1Hit = await handleStaticPageHostRequest(new Request(`https://alook.page/${token}`), env);
      expect(shellV1Hit.headers.get("x-alook-cache")).toBe("HIT");
      expect(await shellV1Hit.text()).toContain(v1.ver);

      // Stage v2 without mutating live manifest.json yet.
      const zipV2 = makeZip([
        { name: "index.html", data: "<h1>Version 2</h1><script src='app.js'></script>" },
        { name: "app.js", data: "console.log('v2')" },
      ]);
      const stageRes = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${SERVICE_KEY}`,
            "content-type": "application/zip",
            "x-alook-title": "Updated Title",
            "x-alook-stage": "1",
          },
          body: zipV2,
        }),
        env,
      );
      expect(stageRes.status).toBe(200);
      const staged = await stageRes.json();
      expect(staged).toMatchObject({ artifactId, type: "page", title: "Updated Title", fileCount: 2, previousVer: v1.ver });
      expect(staged.ver).not.toBe(v1.ver);

      // Active version cannot be deleted via rollback endpoint (409).
      const denyActiveDelete = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/resources/${artifactId}/versions/${v1.ver}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${SERVICE_KEY}` },
        }),
        env,
      );
      expect(denyActiveDelete.status).toBe(409);

      // Live manifest still points to v1 until commit.
      expect((await (await bucket.get(`pages/${artifactId}/manifest.json`)).json()).ver).toBe(v1.ver);

      // Commit staged v2 -> swaps manifest, updates public.json, purges shell cache, deletes v1 files.
      const commitRes = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, {
          method: "PUT",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ ver: staged.ver, title: "Updated Title", fileCount: 2 }),
        }),
        env,
      );
      expect(commitRes.status).toBe(200);
      expect(bucket.store.has(`pages/${artifactId}/${v1.ver}/index.html`)).toBe(false);
      expect(bucket.store.has(`pages/${artifactId}/${v1.ver}/app.js`)).toBe(false);
      expect(bucket.store.has(`pages/${artifactId}/${staged.ver}/index.html`)).toBe(true);
      expect(await (await bucket.get(`pages/${artifactId}/public.json`)).json()).toMatchObject({ title: "Updated Title" });
      expect(await (await bucket.get(`pages/_public/${tokenHash}.json`)).json()).toMatchObject({ title: "Updated Title" });

      // Next public share request is a fresh MISS serving updated title + v2 content.
      const shellV2 = await handleStaticPageHostRequest(new Request(`https://alook.page/${token}`), env);
      expect(shellV2.headers.get("x-alook-cache")).toBe("MISS");
      const shellV2Html = await shellV2.text();
      expect(shellV2Html).toContain("Updated Title");
      expect(shellV2Html).toContain(staged.ver);
      expect(shellV2Html).not.toContain(v1.ver);
      const srcV2 = /src="(https:\/\/art-upd123456789\.alook\.page\/_pub\/[^"]+)"/.exec(shellV2Html);
      expect(srcV2).not.toBeNull();
      const frameV2 = await handleStaticPageHostRequest(
        new Request(srcV2[1], { headers: { referer: "https://alook.page/", "sec-fetch-dest": "iframe", "sec-fetch-site": "same-site" } }),
        env,
      );
      expect(frameV2.status).toBe(200);
      expect(await frameV2.text()).toContain("<h1>Version 2</h1>");

      // Re-uploading identical ZIP bytes with a new title preserves live v2 files.
      const sameZipCommit = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, {
          method: "PUT",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ ver: staged.ver, title: "Title Only Update", fileCount: 2 }),
        }),
        env,
      );
      expect(sameZipCommit.status).toBe(200);
      expect(bucket.store.has(`pages/${artifactId}/${staged.ver}/index.html`)).toBe(true);

      // Staging v3 and rolling back deletes v3 files while keeping v2 live.
      const zipV3 = makeZip([{ name: "index.html", data: "<h1>Version 3</h1>" }]);
      const stageV3Res = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
          method: "POST",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip", "x-alook-stage": "1" },
          body: zipV3,
        }),
        env,
      );
      const stagedV3 = await stageV3Res.json();
      expect(bucket.store.has(`pages/${artifactId}/${stagedV3.ver}/index.html`)).toBe(true);
      const rollbackRes = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/resources/${artifactId}/versions/${stagedV3.ver}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${SERVICE_KEY}` },
        }),
        env,
      );
      expect(rollbackRes.status).toBe(200);
      expect(bucket.store.has(`pages/${artifactId}/${stagedV3.ver}/index.html`)).toBe(false);
      expect(bucket.store.has(`pages/${artifactId}/${staged.ver}/index.html`)).toBe(true);

      // Mid-upload R2 write failure cleans up partial staged files without harming live v2.
      const origPut = bucket.put.bind(bucket);
      bucket.put = async (key, value, opts) => {
        if (key.endsWith("/fail.js")) throw new Error("Simulated R2 write error");
        return origPut(key, value, opts);
      };
      const zipFail = makeZip([
        { name: "index.html", data: "<h1>Partial</h1>" },
        { name: "fail.js", data: "throw 1" },
      ]);
      const failVer = createHash("sha256").update(zipFail).digest("hex").slice(0, 12);
      const failRes = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
          method: "POST",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip", "x-alook-stage": "1" },
          body: zipFail,
        }),
        env,
      );
      expect(failRes.status).toBe(500);
      expect(bucket.store.has(`pages/${artifactId}/${failVer}/index.html`)).toBe(false);
      expect(bucket.store.has(`pages/${artifactId}/${staged.ver}/index.html`)).toBe(true);

      // Auth & validation guards on manifest commit and version delete endpoints + private page commit.
      bucket.put = origPut;
      expect((await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, { method: "PUT", body: "{}" }), env)).status).toBe(401);
      expect((await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/resources/${artifactId}/versions/${staged.ver}`, { method: "DELETE" }), env)).status).toBe(401);
      expect((await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, {
        method: "PUT",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ ver: "bad", title: "", fileCount: 0 }),
      }), env)).status).toBe(400);
      expect((await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, {
        method: "PUT",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ ver: "deadbeef1234", title: "Missing", fileCount: 1 }),
      }), env)).status).toBe(404);

      const privId = "art_priv123456789";
      const privStage = await (await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/import/${privId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip", "x-alook-stage": "1" },
        body: makeZip([{ name: "index.html", data: "<h1>Private</h1>" }]),
      }), env)).json();
      expect((await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/resources/${privId}/manifest`, {
        method: "PUT",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ ver: privStage.ver, title: "Private Page", fileCount: 1 }),
      }), env)).status).toBe(200);
    } finally {
      globalThis.caches = prevCaches;
    }
  });

  it("routes worker.mjs default.fetch through the static page host", async () => {
    const { default: worker } = await import("./worker.mjs");
    const response = await worker.fetch(new Request("https://page.alook.ai/__health"), makeEnv(createMemoryR2()));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });
});
