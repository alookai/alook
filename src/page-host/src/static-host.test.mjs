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

  it("declares triggers.crons = [] in wrangler.jsonc when worker.mjs does not export scheduled()", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const workerModule = await import("./worker.mjs");
    const wranglerConfig = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, "../wrangler.jsonc"), "utf8"),
    );

    expect(typeof workerModule.default?.scheduled).toBe("undefined");
    // Omitting `triggers` leaves pre-existing Cloudflare Cron Triggers active on deploy
    // and crashes every tick with "Handler does not export a scheduled() function".
    expect(wranglerConfig.triggers).toEqual({ crons: [] });
  });
});
