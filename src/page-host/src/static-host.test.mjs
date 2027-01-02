import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import vm from "node:vm";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it, beforeEach, vi } from "vitest";
import pageHostPkg from "../package.json" with { type: "json" };
import { renderPublicSharePageResponse, renderPublicShareUnavailableResponse } from "./public-shell.mjs";
import { handleStaticPageHostRequest, resetStaticHostMemoForTests } from "./static-host.mjs";
import { crc32, createMemoryR2, makeZip, SERVICE_KEY } from "./test-utils/live.harness.mjs";
import { StaticZipError, unpackStaticPageZip } from "./zip.mjs";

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

  it("loads cleanly and falls back to JS CRC32 when node:zlib omits crc32", async () => {
    const zip = makeZip([
      { name: "site/index.html", data: "<h1>Fallback</h1>", deflate: true },
      { name: "site/raw.txt", data: "stored-payload", deflate: false },
    ]);
    const realZlib = await import("node:zlib");
    vi.resetModules();
    vi.doMock("node:zlib", () => ({
      deflateRawSync: realZlib.deflateRawSync,
      inflateRawSync: realZlib.inflateRawSync,
    }));
    try {
      const mod = await import("./zip.mjs");
      const { files } = mod.unpackStaticPageZip(zip);
      expect(Buffer.from(files.get("index.html")).toString("utf8")).toBe("<h1>Fallback</h1>");
      expect(Buffer.from(files.get("raw.txt")).toString("utf8")).toBe("stored-payload");
    } finally {
      vi.doUnmock("node:zlib");
      vi.resetModules();
    }
  });

  it("rejects dual-EOCD, gaps, overlaps, and trailing bytes while allowing DD and nested stored ZIPs", () => {
    const makeLocal = (name, payload, opts = {}) => {
      const method = opts.method ?? 0;
      const flags = opts.flags ?? (1 << 11);
      const nameBuf = Buffer.from(name, "utf8");
      const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
      const packed = method === 8 ? deflateRawSync(raw) : raw;
      const crc = crc32(raw);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt32LE(opts.zeroLocalSizes ? 0 : crc, 14);
      local.writeUInt32LE(opts.zeroLocalSizes ? 0 : packed.length, 18);
      local.writeUInt32LE(opts.zeroLocalSizes ? 0 : raw.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      return {
        record: Buffer.concat([local, nameBuf, packed]),
        nameBuf,
        method,
        flags,
        crc,
        packedLen: packed.length,
        size: raw.length,
      };
    };
    const makeCd = (entry, localOffset) => {
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(entry.flags, 8);
      cd.writeUInt16LE(entry.method, 10);
      cd.writeUInt32LE(entry.crc, 16);
      cd.writeUInt32LE(entry.packedLen, 20);
      cd.writeUInt32LE(entry.size, 24);
      cd.writeUInt16LE(entry.nameBuf.length, 28);
      cd.writeUInt32LE(localOffset, 42);
      return Buffer.concat([cd, entry.nameBuf]);
    };
    const makeEocd = (count, cdSize, cdOffset, comment = Buffer.alloc(0)) => {
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(count, 8);
      eocd.writeUInt16LE(count, 10);
      eocd.writeUInt32LE(cdSize, 12);
      eocd.writeUInt32LE(cdOffset, 16);
      eocd.writeUInt16LE(comment.length, 20);
      return Buffer.concat([eocd, comment]);
    };

    // Exact dual-EOCD differential ZIP
    const clean = makeLocal("page/index.html", "<h1>Clean</h1>", { method: 0 });
    const secret = makeLocal("page/index.html", `${"x".repeat(64)}ceo@dual-eocd.example`, { method: 8 });
    const offsetA = clean.record.length;
    const offsetB = offsetA + secret.record.length;
    const secretCd = makeCd(secret, offsetA);
    const offsetC = offsetB + secretCd.length;
    const cleanCd = makeCd(clean, 0);
    const eocd2 = makeEocd(1, secretCd.length, offsetB);
    const eocd1 = makeEocd(1, cleanCd.length, offsetC, Buffer.concat([eocd2, Buffer.from([0x20])]));
    const dualEocd = Buffer.concat([clean.record, secret.record, secretCd, cleanCd, eocd1]);
    expect(() => unpackStaticPageZip(dualEocd)).toThrow(StaticZipError);

    // Secondary EOCD signature inside archive comment
    const commentSig = Buffer.concat([
      clean.record,
      cleanCd,
      makeEocd(1, cleanCd.length, clean.record.length, Buffer.from([0x50, 0x4b, 0x05, 0x06])),
    ]);
    expect(() => unpackStaticPageZip(commentSig)).toThrow(StaticZipError);

    // Trailing byte after EOCD
    const trailing = Buffer.concat([makeZip([{ name: "index.html", data: "<h1>Hi</h1>" }]), Buffer.from([0x20])]);
    expect(() => unpackStaticPageZip(trailing)).toThrow(StaticZipError);

    // Unreferenced gap before CD, unreferenced gap after CD, unreferenced prefix, and overlapping records
    const gapBeforeCd = Buffer.concat([clean.record, secret.record, cleanCd, makeEocd(1, cleanCd.length, offsetB)]);
    expect(() => unpackStaticPageZip(gapBeforeCd)).toThrow(StaticZipError);
    const gapAfterCd = Buffer.concat([
      clean.record,
      cleanCd,
      Buffer.from("GAP!"),
      makeEocd(1, cleanCd.length, clean.record.length),
    ]);
    expect(() => unpackStaticPageZip(gapAfterCd)).toThrow(StaticZipError);
    const prefixZip = Buffer.concat([
      Buffer.from("PREF"),
      clean.record,
      makeCd(clean, 4),
      makeEocd(1, cleanCd.length, 4 + clean.record.length),
    ]);
    expect(() => unpackStaticPageZip(prefixZip)).toThrow(StaticZipError);
    const overlapSecond = makeLocal("page/a.txt", "a");
    const overlapCd = Buffer.concat([makeCd(clean, 0), makeCd(overlapSecond, 0)]);
    const overlapZip = Buffer.concat([clean.record, overlapCd, makeEocd(2, overlapCd.length, clean.record.length)]);
    expect(() => unpackStaticPageZip(overlapZip)).toThrow(StaticZipError);

    // ZIP64 locator/sentinels, multi-disk, corrupt local header, method mismatch, and bounds errors rejected
    const zip64Locator = Buffer.alloc(20);
    zip64Locator.writeUInt32LE(0x07064b50, 0);
    expect(() => unpackStaticPageZip(
      Buffer.concat([clean.record, cleanCd, zip64Locator, makeEocd(1, cleanCd.length, clean.record.length)]),
    )).toThrow(StaticZipError);
    const multiDisk = Buffer.from(makeZip([{ name: "index.html", data: "<h1>Hi</h1>" }]));
    multiDisk.writeUInt16LE(1, multiDisk.length - 18);
    expect(() => unpackStaticPageZip(multiDisk)).toThrow(StaticZipError);
    const zip64Entry = Buffer.from(makeZip([{ name: "index.html", data: "<h1>Hi</h1>" }]));
    const cdPos = zip64Entry.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip64Entry.writeUInt32LE(0xffffffff, cdPos + 20);
    expect(() => unpackStaticPageZip(zip64Entry)).toThrow(StaticZipError);
    const badLocalSig = Buffer.from(makeZip([{ name: "index.html", data: "<h1>Hi</h1>" }]));
    badLocalSig.writeUInt32LE(0xdeadbeef, 0);
    expect(() => unpackStaticPageZip(badLocalSig)).toThrow(StaticZipError);
    const methodMismatch = Buffer.from(makeZip([{ name: "index.html", data: "<h1>Hi</h1>" }]));
    methodMismatch.writeUInt16LE(8, 8);
    expect(() => unpackStaticPageZip(methodMismatch)).toThrow(StaticZipError);
    const badBounds = Buffer.from(makeZip([{ name: "index.html", data: "<h1>Hi</h1>" }]));
    badBounds.writeUInt16LE(999, 28);
    expect(() => unpackStaticPageZip(badBounds)).toThrow(StaticZipError);

    // Legitimate bit-3 data-descriptor ZIPs (16B signed, 12B unsigned, 24B/20B ZIP64) pass, while bogus DD fails
    const dir = makeLocal("site/", Buffer.alloc(0), { method: 0 });
    const streamed = makeLocal("site/index.html", "<h1>Streamed</h1>", {
      method: 8,
      flags: 0x0808,
      zeroLocalSizes: true,
    });
    const makeDd = (kind) => {
      if (kind === "bogus") return Buffer.from("BOGUS_DATA_DESC!");
      const signed = kind === "sig16" || kind === "sig24";
      const is64 = kind === "sig24" || kind === "raw20";
      const b = Buffer.alloc((signed ? 4 : 0) + (is64 ? 20 : 12));
      const o = signed ? 4 : 0;
      if (signed) b.writeUInt32LE(0x08074b50, 0);
      b.writeUInt32LE(streamed.crc, o);
      if (is64) {
        b.writeBigUInt64LE(BigInt(streamed.packedLen), o + 4);
        b.writeBigUInt64LE(BigInt(streamed.size), o + 12);
      } else {
        b.writeUInt32LE(streamed.packedLen, o + 4);
        b.writeUInt32LE(streamed.size, o + 8);
      }
      return b;
    };
    for (const kind of ["sig16", "raw12", "sig24", "raw20"]) {
      const dd = makeDd(kind);
      const streamCd = Buffer.concat([makeCd(dir, 0), makeCd(streamed, dir.record.length)]);
      const streamZip = Buffer.concat([
        dir.record,
        streamed.record,
        dd,
        streamCd,
        makeEocd(2, streamCd.length, dir.record.length + streamed.record.length + dd.length),
      ]);
      const unpackedStream = unpackStaticPageZip(streamZip);
      expect(Buffer.from(unpackedStream.files.get("index.html")).toString("utf8")).toBe("<h1>Streamed</h1>");
    }
    const bogusDd = makeDd("bogus");
    const bogusStreamCd = Buffer.concat([makeCd(dir, 0), makeCd(streamed, dir.record.length)]);
    expect(() => unpackStaticPageZip(Buffer.concat([
      dir.record,
      streamed.record,
      bogusDd,
      bogusStreamCd,
      makeEocd(2, bogusStreamCd.length, dir.record.length + streamed.record.length + bogusDd.length),
    ]))).toThrow(StaticZipError);

    // Legitimate nested stored .zip inside a ZIP passes cleanly
    const innerZip = makeZip([{ name: "inner.txt", data: "hello" }]);
    const nestedOuter = makeZip([
      { name: "site/index.html", data: "<h1>Host</h1>", deflate: true },
      { name: "site/bundle.zip", data: innerZip, deflate: false },
    ]);
    const unpackedNested = unpackStaticPageZip(nestedOuter);
    expect(Buffer.from(unpackedNested.files.get("bundle.zip")).equals(innerZip)).toBe(true);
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
      { name: "site/worker.mjs", data: "self.onmessage = () => {};", deflate: true },
      { name: "site/diagram.svg", data: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>', deflate: true },
      { name: "site/feed.xml", data: '<?xml version="1.0"?><root/>', deflate: true },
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
    expect(htmlRes.headers.get("content-security-policy")).toBe(
      "connect-src 'self'; worker-src 'none'; child-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors https://alook.ai https://alook.page",
    );
    expect(await htmlRes.text()).toContain("<h1>Hi</h1>");

    const jsUrl = openData.directUrl.replace(/index\.html$/, "app.js");
    const jsRes = await handleStaticPageHostRequest(
      new Request(jsUrl, { headers: { "sec-fetch-site": "same-origin" } }),
      env,
    );
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(jsRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(jsRes.headers.get("content-security-policy")).toBe("default-src 'none'; connect-src 'self'");

    const mjsUrl = openData.directUrl.replace(/index\.html$/, "worker.mjs");
    const mjsRes = await handleStaticPageHostRequest(
      new Request(mjsUrl, { headers: { "sec-fetch-site": "same-origin" } }),
      env,
    );
    expect(mjsRes.status).toBe(200);
    expect(mjsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(mjsRes.headers.get("content-security-policy")).toBe("default-src 'none'; connect-src 'self'");

    const svgUrl = openData.directUrl.replace(/index\.html$/, "diagram.svg");
    const svgRes = await handleStaticPageHostRequest(
      new Request(svgUrl, { headers: { "sec-fetch-site": "same-origin" } }),
      env,
    );
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");
    expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgRes.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors https://alook.ai https://alook.page",
    );

    const xmlUrl = openData.directUrl.replace(/index\.html$/, "feed.xml");
    const xmlRes = await handleStaticPageHostRequest(
      new Request(xmlUrl, { headers: { "sec-fetch-site": "same-origin" } }),
      env,
    );
    expect(xmlRes.status).toBe(200);
    expect(xmlRes.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(xmlRes.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'; frame-ancestors https://alook.ai https://alook.page",
    );

    const directDocRes = await handleStaticPageHostRequest(
      new Request(openData.directUrl, {
        headers: { referer: "https://alook.ai/", "sec-fetch-dest": "document", "sec-fetch-site": "cross-site" },
      }),
      env,
    );
    expect(directDocRes.status).toBe(403);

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
    expect(shellHtml).toContain('<link rel="icon" type="image/svg+xml" href="/alook.svg">');
    expect(shellHtml).toContain('<link rel="icon" href="/favicon.ico">');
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

    const faviconRes = await handleStaticPageHostRequest(new Request("https://alook.page/favicon.ico"), env);
    expect(faviconRes.status).toBe(200);
    expect(faviconRes.headers.get("content-type")).toBe("image/x-icon");
    expect(faviconRes.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(faviconRes.headers.get("x-content-type-options")).toBe("nosniff");
    const faviconBytes = new Uint8Array(await faviconRes.arrayBuffer());
    expect(faviconBytes.length).toBeGreaterThan(64);
    expect([...faviconBytes.subarray(0, 4)]).toEqual([0, 0, 1, 0]);

    const faviconHead = await handleStaticPageHostRequest(
      new Request("https://alook.page/favicon.ico", { method: "HEAD" }),
      env,
    );
    expect(faviconHead.status).toBe(200);
    expect(faviconHead.headers.get("content-type")).toBe("image/x-icon");
    expect((await faviconHead.arrayBuffer()).byteLength).toBe(0);

    const unavailableRes = await handleStaticPageHostRequest(new Request("https://alook.page/not-a-valid-token"), env);
    expect(unavailableRes.status).toBe(404);
    const unavailableHtml = await unavailableRes.text();
    expect(unavailableHtml).toContain('<link rel="icon" type="image/svg+xml" href="/alook.svg">');
    expect(unavailableHtml).toContain('<link rel="icon" href="/favicon.ico">');

    // Trailing-dot FQDN (alook.page.) routes to public share host rather than falling into content host.
    const trailingDotRes = await handleStaticPageHostRequest(new Request(`https://alook.page./${token}`), env);
    expect(trailingDotRes.status).toBe(200);
    expect(await trailingDotRes.text()).toContain("Launch Demo");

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

      // Stale expectedPreviousVer is rejected with 409 before mutating manifest or deleting anything.
      const staleCommitRes = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, {
          method: "PUT",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ ver: staged.ver, title: "Stale", fileCount: 2, expectedPreviousVer: "deadbeef1234" }),
        }),
        env,
      );
      expect(staleCommitRes.status).toBe(409);
      expect((await (await bucket.get(`pages/${artifactId}/manifest.json`)).json()).ver).toBe(v1.ver);

      // Commit staged v2 -> swaps manifest, retains v1 (N-1) for in-flight viewers/cross-POP cache, updates public.json, purges shell cache.
      const commitRes = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, {
          method: "PUT",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ ver: staged.ver, title: "Updated Title", fileCount: 2, expectedPreviousVer: v1.ver }),
        }),
        env,
      );
      expect(commitRes.status).toBe(200);
      expect(await (await bucket.get(`pages/${artifactId}/manifest.json`)).json()).toMatchObject({ ver: staged.ver, previousVer: v1.ver });
      expect(bucket.store.has(`pages/${artifactId}/${v1.ver}/index.html`)).toBe(true);
      expect(bucket.store.has(`pages/${artifactId}/${staged.ver}/index.html`)).toBe(true);
      expect(await (await bucket.get(`pages/${artifactId}/public.json`)).json()).toMatchObject({ title: "Updated Title" });
      expect(await (await bucket.get(`pages/_public/${tokenHash}.json`)).json()).toMatchObject({ title: "Updated Title" });

      // Retained N-1 (v1) cannot be deleted via rollback endpoint (409).
      expect((await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/resources/${artifactId}/versions/${v1.ver}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${SERVICE_KEY}` },
        }),
        env,
      )).status).toBe(409);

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

      // Staging identical ZIP bytes yields a distinct ver so concurrent uploads never collide on R2 prefix.
      const identicalStage = await (await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
          method: "POST",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip", "x-alook-stage": "1" },
          body: zipV2,
        }),
        env,
      )).json();
      expect(identicalStage.ver).not.toBe(staged.ver);

      // Committing v3 retains v2 (N-1) and evicts v1 (N-2).
      const commitV3 = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, {
          method: "PUT",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ ver: identicalStage.ver, title: "Title Only Update", fileCount: 2, expectedPreviousVer: staged.ver }),
        }),
        env,
      );
      expect(commitV3.status).toBe(200);
      expect(bucket.store.has(`pages/${artifactId}/${v1.ver}/index.html`)).toBe(false);
      expect(bucket.store.has(`pages/${artifactId}/${v1.ver}/app.js`)).toBe(false);
      expect(bucket.store.has(`pages/${artifactId}/${staged.ver}/index.html`)).toBe(true);
      expect(bucket.store.has(`pages/${artifactId}/${identicalStage.ver}/index.html`)).toBe(true);

      // Staging v4 and rolling back deletes v4 files while keeping v3 (live) and v2 (N-1) intact.
      const zipV4 = makeZip([{ name: "index.html", data: "<h1>Version 4</h1>" }]);
      const stageV4Res = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
          method: "POST",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip", "x-alook-stage": "1" },
          body: zipV4,
        }),
        env,
      );
      const stagedV4 = await stageV4Res.json();
      expect(bucket.store.has(`pages/${artifactId}/${stagedV4.ver}/index.html`)).toBe(true);
      const rollbackRes = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/resources/${artifactId}/versions/${stagedV4.ver}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${SERVICE_KEY}` },
        }),
        env,
      );
      expect(rollbackRes.status).toBe(200);
      expect(bucket.store.has(`pages/${artifactId}/${stagedV4.ver}/index.html`)).toBe(false);
      expect(bucket.store.has(`pages/${artifactId}/${identicalStage.ver}/index.html`)).toBe(true);

      // Mid-upload R2 write failure cleans up partial staged files without harming live v3 or retained v2.
      const keysBeforeFail = new Set(bucket.store.keys());
      const origPut = bucket.put.bind(bucket);
      bucket.put = async (key, value, opts) => {
        if (key.endsWith("/fail.js")) throw new Error("Simulated R2 write error");
        return origPut(key, value, opts);
      };
      const zipFail = makeZip([
        { name: "index.html", data: "<h1>Partial</h1>" },
        { name: "fail.js", data: "throw 1" },
      ]);
      const failRes = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
          method: "POST",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip", "x-alook-stage": "1" },
          body: zipFail,
        }),
        env,
      );
      expect(failRes.status).toBe(500);
      expect([...bucket.store.keys()].sort()).toEqual([...keysBeforeFail].sort());

      // Auth & validation guards on manifest commit and version delete endpoints + full delete cleans both live & N-1.
      bucket.put = origPut;
      expect((await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, { method: "PUT", body: "{}" }), env)).status).toBe(401);
      expect((await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/resources/${artifactId}/versions/${identicalStage.ver}`, { method: "DELETE" }), env)).status).toBe(401);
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

      expect((await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/resources/${artifactId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${SERVICE_KEY}` },
      }), env)).status).toBe(200);
      expect([...bucket.store.keys()].filter((k) => k.startsWith(`pages/${artifactId}/`))).toEqual([]);

      const privId = "art_priv123456789";
      const privStage = await (await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/import/${privId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip", "x-alook-stage": "1" },
        body: makeZip([{ name: "index.html", data: "<h1>Private</h1>" }]),
      }), env)).json();
      expect((await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/resources/${privId}/manifest`, {
        method: "PUT",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ ver: privStage.ver, title: "Private Page", fileCount: 1, expectedPreviousVer: null }),
      }), env)).status).toBe(200);
    } finally {
      globalThis.caches = prevCaches;
    }
  });

  it("serves Alook fallback /favicon.ico on content origins while preserving bundle-provided favicons", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_fav123456789";
    const customFavicon = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]);

    await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
        body: makeZip([
          { name: "index.html", data: "<!doctype html><h1>Raw Page</h1>" },
          { name: "favicon.ico", data: customFavicon },
        ]),
      }),
      env,
    );

    const openData = await (await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ subject: "user_1", name: "Gus", role: "editor" }),
      }),
      env,
    )).json();

    const fallbackFavicon = await handleStaticPageHostRequest(
      new Request(`${openData.contentOrigin}/favicon.ico`, {
        headers: { "sec-fetch-dest": "image", "sec-fetch-site": "none" },
      }),
      env,
    );
    expect(fallbackFavicon.status).toBe(200);
    expect(fallbackFavicon.headers.get("content-type")).toBe("image/x-icon");
    expect(fallbackFavicon.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(fallbackFavicon.headers.get("x-content-type-options")).toBe("nosniff");
    const fallbackBytes = new Uint8Array(await fallbackFavicon.arrayBuffer());
    expect(fallbackBytes.length).toBeGreaterThan(64);
    expect([...fallbackBytes.subarray(0, 4)]).toEqual([0, 0, 1, 0]);

    const bundleFaviconUrl = openData.directUrl.replace(/index\.html$/, "favicon.ico");
    const bundleFavicon = await handleStaticPageHostRequest(
      new Request(bundleFaviconUrl, { headers: { "sec-fetch-site": "same-origin" } }),
      env,
    );
    expect(bundleFavicon.status).toBe(200);
    expect(bundleFavicon.headers.get("content-type")).toBe("image/x-icon");
    expect(Buffer.from(await bundleFavicon.arrayBuffer())).toEqual(customFavicon);
  });

  it("propagates R2 delete failure as 503 on /alook/invalidate and omits clipboard-read in public shell allow", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_revfail12345";
    const token = "C".repeat(43);
    const tokenHash = createHash("sha256").update(token).digest("hex").slice(0, 24);

    await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
        body: makeZip([{ name: "index.html", data: "<!doctype html><h1>Public</h1>" }]),
      }),
      env,
    );
    await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/public-share/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ tokenHash, title: "Demo" }),
      }),
      env,
    );

    const shellHtml = await (await handleStaticPageHostRequest(new Request(`https://alook.page/${token}`), env)).text();
    expect(shellHtml).toContain('sandbox="allow-scripts allow-same-origin allow-downloads allow-popups allow-popups-to-escape-sandbox"');
    expect(shellHtml).not.toContain("allow-forms");
    expect(shellHtml).toContain('allow="fullscreen"');
    expect(shellHtml).not.toContain("clipboard-write");
    expect(shellHtml).not.toContain("clipboard-read");

    const deleteLog = [];
    const origDelete = bucket.delete.bind(bucket);
    bucket.delete = async (key) => {
      deleteLog.push(key);
      if (key === `pages/_public/${tokenHash}.json`) {
        throw new Error("R2 transient failure");
      }
      return origDelete(key);
    };
    const failRes = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/invalidate/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ tokenHash }),
      }),
      env,
    );
    expect(failRes.status).toBe(503);
    // _public/<hash> attempted first; public.json NOT deleted while _public delete failed
    expect(deleteLog).toEqual([`pages/_public/${tokenHash}.json`]);

    deleteLog.length = 0;
    bucket.delete = async (key) => {
      deleteLog.push(key);
      return origDelete(key);
    };
    const okRes = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/invalidate/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ tokenHash }),
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    expect(deleteLog).toEqual([
      `pages/_public/${tokenHash}.json`,
      `pages/${artifactId}/public.json`,
    ]);

    // Rotation: R2 delete failure on old _public/<prevHash>.json propagates 503
    const token2Hash = createHash("sha256").update("D".repeat(43)).digest("hex").slice(0, 24);
    const token3Hash = createHash("sha256").update("E".repeat(43)).digest("hex").slice(0, 24);
    await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/public-share/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ tokenHash: token2Hash, title: "Demo" }),
      }),
      env,
    );
    bucket.delete = async () => {
      throw new Error("R2 rotate delete fail");
    };
    const rotateFail = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/public-share/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ tokenHash: token3Hash, title: "Demo" }),
      }),
      env,
    );
    expect(rotateFail.status).toBe(503);
  });

  it("enforces 4 KiB JSON body cap and allowEmpty on /alook/invalidate", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const url = "https://page.alook.ai/alook/invalidate/art_cap123456789";
    const headers = { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" };

    const tooBig = await handleStaticPageHostRequest(
      new Request(url, { method: "POST", headers, body: JSON.stringify({ pad: "x".repeat(4097) }) }),
      env,
    );
    expect(tooBig.status).toBe(413);

    const malformed = await handleStaticPageHostRequest(
      new Request(url, { method: "POST", headers, body: "{not-json" }),
      env,
    );
    expect(malformed.status).toBe(400);

    const empty = await handleStaticPageHostRequest(
      new Request(url, { method: "POST", headers, body: "   " }),
      env,
    );
    expect(empty.status).toBe(200);
  });

  it("routes worker.mjs default.fetch through the static page host", async () => {
    const { default: worker } = await import("./worker.mjs");
    const writeDataPoint = vi.fn();
    const env = makeEnv(createMemoryR2(), { ANALYTICS: { writeDataPoint } });

    const response = await worker.fetch(new Request("https://page.alook.ai/__health"), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    expect(body).toEqual({ ok: true });
    expect(Object.keys(body)).toEqual(["ok"]);

    const headResponse = await worker.fetch(new Request("https://page.alook.ai/__health", { method: "HEAD" }), env);
    expect(headResponse.status).toBe(200);
    expect(headResponse.headers.get("cache-control")).toContain("no-store");
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("negatively caches 404 public-resolve misses in caches.default so repeated random probes hit webFetch once", async () => {
    const bucket = createMemoryR2();
    const cacheStore = new Map();
    const fakeCache = {
      async match(key) {
        const entry = cacheStore.get(String(key));
        if (!entry) return undefined;
        return new Response(entry.body, { status: entry.status, headers: entry.headers });
      },
      async put(key, response) {
        cacheStore.set(String(key), {
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
          body: await response.arrayBuffer(),
        });
      },
      async delete(key) {
        return cacheStore.delete(String(key));
      },
    };
    const origCaches = globalThis.caches;
    Object.defineProperty(globalThis, "caches", { value: { default: fakeCache }, configurable: true });
    try {
      const webFetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "Page not found" }), { status: 404 }));
      const env = makeEnv(bucket, { ALOOK_WEB: { fetch: webFetchMock } });
      const randomToken = "R".repeat(43);

      for (let i = 0; i < 5; i += 1) {
        const res = await handleStaticPageHostRequest(new Request(`https://alook.page/${randomToken}`), env);
        expect(res.status).toBe(404);
      }
      expect(webFetchMock).toHaveBeenCalledTimes(1);
      const tokenHash = createHash("sha256").update(randomToken).digest("hex").slice(0, 24);
      const negKey = `https://alook.page/__alook_edge/neg-resolve/${tokenHash}`;
      const negEntry = cacheStore.get(negKey);
      expect(negEntry).toBeDefined();
      expect(negEntry.status).toBe(404);
      expect(negEntry.headers["cache-control"]).toBe("public, max-age=30");

      // Syncing a public share with that tokenHash immediately purges the negative cache entry
      const artifactId = "art_negpurge1234";
      await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
          method: "POST",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
          body: makeZip([{ name: "index.html", data: "<!doctype html><h1>Now Live</h1>" }]),
        }),
        env,
      );
      const syncRes = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/public-share/${artifactId}`, {
          method: "POST",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ tokenHash, title: "Now Live" }),
        }),
        env,
      );
      expect(syncRes.status).toBe(200);
      expect(cacheStore.has(negKey)).toBe(false);
      const liveRes = await handleStaticPageHostRequest(new Request(`https://alook.page/${randomToken}`), env);
      expect(liveRes.status).toBe(200);
    } finally {
      Object.defineProperty(globalThis, "caches", { value: origCaches, configurable: true });
    }
  });

  it("parses and executes all inline public-shell scripts cleanly in node:vm without ReferenceError", async () => {
    const extractScripts = (html) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    const makeEl = (hidden = false) => {
      const listeners = new Map();
      const classes = new Set();
      return {
        hidden, disabled: false, src: "", dataset: {}, style: {},
        classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), has: (c) => classes.has(c) },
        setAttribute: () => {}, removeAttribute: () => {},
        addEventListener: (t, fn) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
        emit: (t, e = {}) => { for (const fn of listeners.get(t) ?? []) fn(e); },
      };
    };

    const unavailableRes = renderPublicShareUnavailableResponse(404);
    expect(unavailableRes.status).toBe(404);
    const unavailableHtml = await unavailableRes.text();
    expect(unavailableHtml).toContain("@media (max-width: 639px), (pointer: coarse) { .btn { min-height: 2.75rem; } }");
    const unavailableScripts = extractScripts(unavailableHtml);
    expect(unavailableScripts).toHaveLength(1);
    expect(() => new vm.Script(unavailableScripts[0])).not.toThrow();

    const token = "V".repeat(43);
    const shellRes = renderPublicSharePageResponse({
      token, title: "VM Check",
      contentOrigin: "https://art-vmcheck12345.alook.page",
      directUrl: "https://art-vmcheck12345.alook.page/_pub/v1/sig/index.html",
    });
    expect(shellRes.status).toBe(200);
    const shellHtml = await shellRes.text();
    expect(shellHtml).toContain('<div><p class="loading-title">VM Check</p><p class="loading-label">Opening page…</p></div>');
    const shellScripts = extractScripts(shellHtml);
    expect(shellScripts).toHaveLength(2);

    const els = {
      "alook-badge-anchor": makeEl(), "alook-badge": makeEl(), "alook-badge-dismiss": makeEl(),
      "alook-public-frame": makeEl(), "alook-public-loading": makeEl(),
      "alook-public-error": makeEl(true), "alook-public-retry": makeEl(),
    };
    const postedToFrame = [];
    const frameWindow = { postMessage: (msg, origin) => postedToFrame.push({ msg, origin }) };
    els["alook-public-frame"].contentWindow = frameWindow;
    const windowListeners = new Map();
    const fetchCalls = [];
    let wsOpened = 0;
    const ctx = {
      Math, String, Error, encodeURIComponent, performance: { now: () => 100 },
      setTimeout: () => 1, clearTimeout: () => {},
      document: { getElementById: (id) => els[id] ?? null },
      window: {
        addEventListener: (t, fn) => windowListeners.set(t, [...(windowListeners.get(t) ?? []), fn]),
      },
      WebSocket: function FakeWebSocket() { wsOpened += 1; throw new Error("Public page must never open WebSocket"); },
      fetch: async (url, init) => {
        fetchCalls.push({ url, credentials: init?.credentials, method: init?.method });
        return { ok: true, status: 200, json: async () => ({ contentOrigin: "https://art-vmcheck12345.alook.page", directUrl: "https://art-vmcheck12345.alook.page/_pub/v2/refreshed/index.html" }) };
      },
    };
    vm.runInNewContext(shellScripts[0], ctx);
    els["alook-badge"].emit("pointerenter", { pointerType: "mouse" });
    expect(els["alook-badge"].dataset.dismissVisible).toBe("true");
    els["alook-badge-dismiss"].emit("click", { stopPropagation: () => {} });
    expect(els["alook-badge-anchor"].hidden).toBe(true);

    vm.runInNewContext(shellScripts[1], ctx);
    els["alook-public-frame"].emit("load");
    expect(els["alook-public-frame"].dataset.visible).toBe("true");
    expect(els["alook-public-loading"].classList.has("fade-out")).toBe(true);

    const dispatchMsg = (event) => {
      for (const fn of windowListeners.get("message") ?? []) fn(event);
    };
    // Spoofed origin or source must be ignored completely
    dispatchMsg({ source: frameWindow, origin: "https://evil.example", data: { channel: "alook-page-v1", id: "bad1", method: "init" } });
    dispatchMsg({ source: {}, origin: "https://art-vmcheck12345.alook.page", data: { channel: "alook-page-v1", id: "bad2", method: "init" } });
    expect(postedToFrame).toHaveLength(0);

    // Valid init succeeds; send and unknown methods are rejected with READ_ONLY; 0 WS opened
    dispatchMsg({ source: frameWindow, origin: "https://art-vmcheck12345.alook.page", data: { channel: "alook-page-v1", id: "r1", method: "init" } });
    dispatchMsg({
      source: frameWindow,
      origin: "https://art-vmcheck12345.alook.page",
      data: { channel: "alook-page-v1", id: "r3", method: "state.get" },
    });
    dispatchMsg({ source: frameWindow, origin: "https://art-vmcheck12345.alook.page", data: { channel: "alook-page-v1", id: "r4", method: "send", params: { text: "hello" } } });
    await new Promise((r) => setTimeout(r, 0));

    expect(postedToFrame).toEqual([
      {
        origin: "https://art-vmcheck12345.alook.page",
        msg: {
          channel: "alook-page-v1",
          id: "r1",
          ok: true,
          result: {
            mode: "public",
            canWrite: false,
            canSend: false,
            botName: null,
            isLive: false,
            liveTicket: null,
          },
        },
      },
      { origin: "https://art-vmcheck12345.alook.page", msg: { channel: "alook-page-v1", id: "r3", ok: false, error: { code: "READ_ONLY", message: "This shared link is view only" } } },
      { origin: "https://art-vmcheck12345.alook.page", msg: { channel: "alook-page-v1", id: "r4", ok: false, error: { code: "READ_ONLY", message: "This shared link is view only" } } },
    ]);
    expect(wsOpened).toBe(0);

    els["alook-public-retry"].emit("click");
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchCalls).toEqual([
      { url: `/api/public/pages/${token}/viewer-token`, credentials: "omit", method: "POST" },
    ]);
    expect(els["alook-public-frame"].src).toBe("https://art-vmcheck12345.alook.page/_pub/v2/refreshed/index.html");
    expect(els["alook-public-retry"].disabled).toBe(false);
  });

  it("serves /_alook/sdk.js (no legacy alook.state, no 15s send timeout) and rejects retired /state", async () => {
    const bucket = createMemoryR2();
    const token = "S".repeat(43);
    const env = makeEnv(bucket);

    const sdkRes = await handleStaticPageHostRequest(new Request("https://art-sdkcheck1234.alook.page/_alook/sdk.js"), env);
    expect(sdkRes.status).toBe(200);
    expect(sdkRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(sdkRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(sdkRes.headers.get("content-security-policy")).toBe("default-src 'none'");
    const sdkSource = await sdkRes.text();
    const timers = [];
    let onMsg;
    const sentToParent = [];
    const sdkWin = {
      parent: { postMessage: (msg) => sentToParent.push(msg) },
      addEventListener: (_type, fn) => { onMsg = fn; },
    };
    vm.runInNewContext(sdkSource, {
      window: sdkWin, Map, Set, Promise, Error, Object,
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout: () => {},
    });
    expect(sdkWin.alook.__v).toBe(1);
    expect(typeof sdkWin.alook.ready).toBe("function");
    expect(sdkWin.alook.state).toBeUndefined();
    expect(typeof sdkWin.alook.send).toBe("function");
    expect(typeof sdkWin.alook.kv.get).toBe("function");
    expect(typeof sdkWin.alook.kv.set).toBe("function");
    expect(typeof sdkWin.alook.kv.inc).toBe("function");
    expect(typeof sdkWin.alook.kv.delete).toBe("function");
    expect(typeof sdkWin.alook.kv.subscribe).toBe("function");

    // ready() arms a 15s timeout and clears cached promise on failure so subsequent calls can retry
    const failedReady = sdkWin.alook.ready();
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(15000);
    onMsg({ source: sdkWin.parent, data: { channel: "alook-page-v1", id: sentToParent[0].id, ok: false, error: { code: "TIMEOUT", message: "Host timed out" } } });
    await expect(failedReady).rejects.toThrow("Host timed out");
    const retriedReady = sdkWin.alook.ready();
    expect(sentToParent).toHaveLength(2);
    onMsg({ source: sdkWin.parent, data: { channel: "alook-page-v1", id: sentToParent[1].id, ok: true, result: { mode: "collaborate" } } });
    await expect(retriedReady).resolves.toEqual({ mode: "collaborate" });

    // send omits the timeout so human confirmation >15s never spuriously rejects
    const timersBeforeSend = timers.length;
    const sendPromise = sdkWin.alook.send({ text: "Ship it" });
    expect(timers).toHaveLength(timersBeforeSend);
    onMsg({
      source: sdkWin.parent,
      data: {
        channel: "alook-page-v1",
        id: sentToParent[2].id,
        ok: true,
        result: { sent: true, cancelled: false },
      },
    });
    await expect(sendPromise).resolves.toEqual({ sent: true, cancelled: false });

    const headRes = await handleStaticPageHostRequest(new Request("https://art-sdkcheck1234.alook.page/_alook/sdk.js", { method: "HEAD" }), env);
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    const retiredStateRes = await handleStaticPageHostRequest(
      new Request(`https://alook.page/api/public/pages/${token}/state`),
      env,
    );
    expect(retiredStateRes.status).toBe(404);
  });

  it("reads public.json and asset concurrently, cancels asset stream on revoked public.json, streams >2 MiB assets without arrayBuffer/cache.put, and unpacks Uint8Array ZIP zero-copy", async () => {
    const rawZip = makeZip([{ name: "site/raw.txt", data: "zero-copy-stored", deflate: false }]);
    const padded = new Uint8Array(rawZip.byteLength + 16);
    padded.set(rawZip, 7);
    const sliceView = padded.subarray(7, 7 + rawZip.byteLength);
    const { files } = unpackStaticPageZip(sliceView);
    const stored = files.get("raw.txt");
    expect(stored.buffer).toBe(padded.buffer);
    expect(Buffer.from(stored).toString("utf8")).toBe("zero-copy-stored");

    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_stream123456";
    const token = "S".repeat(43);
    const tokenHash = createHash("sha256").update(token).digest("hex").slice(0, 24);
    const imp = await (await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
        body: makeZip([
          { name: "index.html", data: "<h1>Small</h1>" },
          { name: "small.bin", data: "tiny-payload" },
        ]),
      }),
      env,
    )).json();
    await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/public-share/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ tokenHash, title: "Stream Test" }),
      }),
      env,
    );
    const openData = await (await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ subject: `public:${tokenHash}` }),
      }),
      env,
    )).json();

    // 1. Parallel R2 fetch + stream cancel on revoked/mismatched public.json
    const requestedKeys = [];
    let releasePub;
    const pubGate = new Promise((resolve) => { releasePub = resolve; });
    const cancelSpy = vi.fn(async () => {});
    const origGet = bucket.get.bind(bucket);
    bucket.get = async (key) => {
      requestedKeys.push(key);
      if (key === `pages/${artifactId}/public.json`) {
        await pubGate;
        return {
          httpMetadata: {},
          size: 2,
          body: new Uint8Array(),
          async json() { return { artifactId, tokenHash: "0".repeat(24) }; },
        };
      }
      return {
        httpMetadata: { contentType: "application/octet-stream" },
        size: 12,
        body: { cancel: cancelSpy },
        async arrayBuffer() { return new ArrayBuffer(12); },
      };
    };

    const revokedReq = handleStaticPageHostRequest(
      new Request(openData.directUrl.replace(/index\.html$/, "small.bin"), {
        headers: { "sec-fetch-site": "same-origin" },
      }),
      env,
    );
    await vi.waitFor(() => {
      expect(requestedKeys).toEqual([
        `pages/${artifactId}/public.json`,
        `pages/${artifactId}/${imp.ver}/small.bin`,
      ]);
    });
    releasePub();
    const revokedRes = await revokedReq;
    expect(revokedRes.status).toBe(404);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    // 2. Oversized (> 2 MiB) public asset streams directly without arrayBuffer() or caches.default.put; <= 2 MiB caches
    const fakeStore = new Map();
    const cachePut = vi.fn(async (key, res) => {
      fakeStore.set(key, { body: new Uint8Array(await res.arrayBuffer()), headers: [...res.headers.entries()] });
    });
    const fakeCache = {
      async match(key) {
        const item = fakeStore.get(key);
        return item ? new Response(item.body.slice(), { status: 200, headers: item.headers }) : undefined;
      },
      put: cachePut,
      async delete(key) { return fakeStore.delete(key); },
    };
    const prevCaches = globalThis.caches;
    globalThis.caches = { default: fakeCache };
    const largeBytes = new Uint8Array(2 * 1024 * 1024 + 1);
    const largeArrayBufferSpy = vi.fn(async () => { throw new Error("must not call arrayBuffer for >2 MiB asset"); });
    bucket.get = async (key) => {
      if (key === `pages/${artifactId}/${imp.ver}/large.bin`) {
        return {
          httpMetadata: { contentType: "application/octet-stream" },
          size: largeBytes.byteLength,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(largeBytes);
              controller.close();
            },
          }),
          arrayBuffer: largeArrayBufferSpy,
        };
      }
      return origGet(key);
    };

    try {
      const largeUrl = openData.directUrl.replace(/index\.html$/, "large.bin");
      const largeRes = await handleStaticPageHostRequest(
        new Request(largeUrl, { headers: { "sec-fetch-site": "same-origin" } }),
        env,
      );
      expect(largeRes.status).toBe(200);
      expect((await largeRes.arrayBuffer()).byteLength).toBe(largeBytes.byteLength);
      expect(largeArrayBufferSpy).not.toHaveBeenCalled();
      expect(cachePut).not.toHaveBeenCalled();

      const smallUrl = openData.directUrl.replace(/index\.html$/, "small.bin");
      const smallMiss = await handleStaticPageHostRequest(
        new Request(smallUrl, { headers: { "sec-fetch-site": "same-origin" } }),
        env,
      );
      expect(smallMiss.status).toBe(200);
      expect(smallMiss.headers.get("x-alook-cache")).toBe("MISS");
      expect(await smallMiss.text()).toBe("tiny-payload");
      expect(cachePut).toHaveBeenCalledTimes(1);

      const smallHit = await handleStaticPageHostRequest(
        new Request(smallUrl, { headers: { "sec-fetch-site": "same-origin" } }),
        env,
      );
      expect(smallHit.status).toBe(200);
      expect(smallHit.headers.get("x-alook-cache")).toBe("HIT");
      expect(await smallHit.text()).toBe("tiny-payload");

      // P2-2: Rejecting public.json still cancels fulfilled asset stream, and HEAD cancels hit/object bodies
      const rejectCancelSpy = vi.fn(async () => {});
      bucket.get = async (key) => {
        if (key === `pages/${artifactId}/public.json`) throw new Error("R2 transient error");
        return {
          httpMetadata: { contentType: "application/octet-stream" },
          size: 10,
          body: { cancel: rejectCancelSpy },
        };
      };
      const errRes = await handleStaticPageHostRequest(
        new Request(openData.directUrl.replace(/index\.html$/, "err.bin"), {
          headers: { "sec-fetch-site": "same-origin" },
        }),
        env,
      );
      expect(errRes.status).toBe(500);
      expect(rejectCancelSpy).toHaveBeenCalledTimes(1);

      const headHitCancel = vi.fn(async () => {});
      const headObjCancel = vi.fn(async () => {});
      globalThis.caches = {
        default: {
          async match(key) {
            if (key.endsWith("/small.bin")) {
              return { status: 200, headers: new Headers({ "content-type": "application/octet-stream" }), body: { cancel: headHitCancel } };
            }
            return undefined;
          },
          put: cachePut,
          delete: async () => false,
        },
      };
      const headHit = await handleStaticPageHostRequest(
        new Request(smallUrl, { method: "HEAD", headers: { "sec-fetch-site": "same-origin" } }),
        env,
      );
      expect(headHit.status).toBe(200);
      expect(headHitCancel).toHaveBeenCalledTimes(1);

      bucket.get = async (key) => {
        if (key === `pages/${artifactId}/public.json`) return origGet(key);
        return {
          httpMetadata: { contentType: "application/octet-stream" },
          size: 10,
          body: { cancel: headObjCancel },
        };
      };
      const headMiss = await handleStaticPageHostRequest(
        new Request(openData.directUrl.replace(/index\.html$/, "miss-head.bin"), {
          method: "HEAD",
          headers: { "sec-fetch-site": "same-origin" },
        }),
        env,
      );
      expect(headMiss.status).toBe(200);
      expect(headObjCancel).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.caches = prevCaches;
    }
  });

  it("records WAE datapoints with exact 11-blob/2-double parity across import, public share, content, and 5xx paths", async () => {
    const { recordPageHostAnalytics } = await import("./analytics.mjs");
    const writeDataPoint = vi.fn();
    expect(recordPageHostAnalytics(undefined, { name: "page_host.import" })).toBe(false);
    expect(recordPageHostAnalytics({ ANALYTICS: { writeDataPoint: () => { throw new Error("boom"); } } }, { name: "page_host.import" })).toBe(false);
    expect(recordPageHostAnalytics({ ANALYTICS: { writeDataPoint } }, {
      name: "page_host.public_share",
      surface: "public_share",
      target: "hit",
      outcome: "ok",
      durationMs: 12,
    })).toBe(true);
    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: ["operation:page_host.public_share:api"],
      blobs: ["operation", "page_host.public_share", "", "api", "server", pageHostPkg.version, "public_share", "hit", "ok", "", ""],
      doubles: [12, 1],
    });

    writeDataPoint.mockClear();
    const bucket = createMemoryR2();
    const env = makeEnv(bucket, { ANALYTICS: { writeDataPoint } });
    const artifactId = "art_wae0123456789";
    const zipBytes = makeZip([{ name: "index.html", data: "<h1>WAE</h1>" }]);

    const impRes = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.ALOOK_PAGE_SERVICE_KEY}`,
          "x-alook-title": "WAE",
        },
        body: zipBytes,
      }),
      env,
    );
    expect(impRes.status).toBe(200);

    const token = "B".repeat(43);
    const tokenHash = createHash("sha256").update(token).digest("hex").slice(0, 24);
    await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/public-share/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.ALOOK_PAGE_SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ tokenHash, title: "WAE" }),
      }),
      env,
    );
    const pubRes = await handleStaticPageHostRequest(new Request(`https://alook.page/p/${token}`), env);
    expect(pubRes.status).toBe(200);

    bucket.get = async () => { throw new Error("R2 down"); };
    const errRes = await handleStaticPageHostRequest(new Request(`https://alook.page/p/${token}`), env);
    expect(errRes.status).toBe(500);

    expect(writeDataPoint.mock.calls.map((c) => [c[0].blobs[1], c[0].blobs[5], c[0].blobs[6], c[0].blobs[7], c[0].blobs[8], c[0].blobs[9]])).toEqual([
      ["page_host.import", pageHostPkg.version, "import", "", "ok", ""],
      ["page_host.public_share", pageHostPkg.version, "public_share", "miss", "ok", ""],
      ["page_host.public_share", pageHostPkg.version, "public_share", "", "error", "http_500"],
    ]);
    expect(writeDataPoint.mock.calls[0][0].doubles).toEqual([
      expect.any(Number),
      1,
      1,
      zipBytes.byteLength,
    ]);
    expect(writeDataPoint.mock.calls[1][0].doubles).toEqual([expect.any(Number), 1]);
  });

  it(
    "uses bucket.head, overlaps manifest read with puts, offloads eviction via waitUntil, and logs import size",
    async () => {
    const bucket = createMemoryR2();
    const writeDataPoint = vi.fn();
    const env = makeEnv(bucket, { ANALYTICS: { writeDataPoint } });
    const artifactId = "art_optcommit1234";
    const serviceHeaders = { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" };

    // 1. Multi-file import emits random 12-hex ver and logs fileCount (double3) + compressedBytes (double4)
    const zipV1 = makeZip([
      { name: "index.html", data: "<h1>v1</h1>" },
      { name: "app.js", data: "console.log(1)" },
    ]);
    const origGet = bucket.get.bind(bucket);
    const origPut = bucket.put.bind(bucket);
    let manifestGetStarted = false;
    let putStartedWhileManifestPending = false;
    let resolveManifestRead;
    const manifestGate = new Promise((r) => { resolveManifestRead = r; });
    bucket.get = async (key) => {
      if (key === `pages/${artifactId}/manifest.json` && !manifestGetStarted) {
        manifestGetStarted = true;
        await manifestGate;
      }
      return origGet(key);
    };
    bucket.put = async (key, value, opts) => {
      if (manifestGetStarted && key.startsWith(`pages/${artifactId}/`) && !key.endsWith("manifest.json")) {
        putStartedWhileManifestPending = true;
        resolveManifestRead();
      }
      return origPut(key, value, opts);
    };
    const impV1 = await (await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}` },
        body: zipV1,
      }),
      env,
    )).json();
    expect(impV1.ver).toMatch(/^[a-f0-9]{12}$/);
    expect(putStartedWhileManifestPending).toBe(true);
    expect(writeDataPoint.mock.calls[0][0].doubles).toEqual([
      expect.any(Number),
      1,
      2,
      zipV1.byteLength,
    ]);
    bucket.get = origGet;
    bucket.put = origPut;

    // 2. Stage & commit v2, then v3 (evicting v1): commit uses bucket.head (never bucket.get on index.html)
    // and schedules evicted-version cleanup via ctx.waitUntil without blocking the 200 response
    const stageZip = async (label) => (await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "x-alook-stage": "1" },
        body: makeZip([{ name: "index.html", data: `<h1>${label}</h1>` }]),
      }),
      env,
    )).json();
    const v2 = await stageZip("v2");
    await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, {
        method: "PUT",
        headers: serviceHeaders,
        body: JSON.stringify({ ver: v2.ver, title: "v2", fileCount: 1, expectedPreviousVer: impV1.ver }),
      }),
      env,
    );
    const v3 = await stageZip("v3");

    const headSpy = vi.spyOn(bucket, "head");
    const getSpy = vi.spyOn(bucket, "get");
    const origDelete = bucket.delete.bind(bucket);
    let releaseEvictDelete;
    const evictGate = new Promise((r) => { releaseEvictDelete = r; });
    bucket.delete = async (keys) => {
      await evictGate;
      return origDelete(keys);
    };
    const waitTasks = [];
    const ctx = { waitUntil: vi.fn((p) => { waitTasks.push(p); }) };

    const commitRes = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, {
        method: "PUT",
        headers: serviceHeaders,
        body: JSON.stringify({ ver: v3.ver, title: "v3", fileCount: 1, expectedPreviousVer: v2.ver }),
      }),
      env,
      ctx,
    );
    expect(commitRes.status).toBe(200);
    expect(headSpy).toHaveBeenCalledWith(`pages/${artifactId}/${v3.ver}/index.html`);
    expect(getSpy).not.toHaveBeenCalledWith(`pages/${artifactId}/${v3.ver}/index.html`);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    expect(bucket.store.has(`pages/${artifactId}/${impV1.ver}/index.html`)).toBe(true);

    releaseEvictDelete();
    await Promise.all(waitTasks);
    expect(bucket.store.has(`pages/${artifactId}/${impV1.ver}/index.html`)).toBe(false);
    expect(bucket.store.has(`pages/${artifactId}/${v2.ver}/index.html`)).toBe(true);
    expect(bucket.store.has(`pages/${artifactId}/${v3.ver}/index.html`)).toBe(true);

    // 3. Cleanup still cleans staged files if manifest read rejects concurrently with R2 puts
    bucket.get = async (key) => {
      if (key === `pages/${artifactId}/manifest.json`) throw new Error("manifest_r2_down");
      return origGet(key);
    };
    bucket.delete = origDelete;
    const errRes = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}` },
        body: makeZip([{ name: "index.html", data: "<h1>err</h1>" }]),
      }),
      env,
    );
    expect(errRes.status).toBe(500);
    const storedVersions = new Set(
      [...bucket.store.keys()]
        .map((k) => /^pages\/art_optcommit1234\/([a-f0-9]{12})\//.exec(k)?.[1])
        .filter(Boolean),
    );
    expect([...storedVersions].sort((a, b) => a.localeCompare(b))).toEqual(
      [v2.ver, v3.ver].sort((a, b) => a.localeCompare(b)),
    );

    // 4. Peak R2 concurrency stays <= 6 across manifest+puts, and mid-upload failure aborts remaining puts
    // and settles all in-flight sibling puts BEFORE deletePrefix starts cleanup
    const manyFiles = [
      { name: "index.html", data: "<h1>Many</h1>" },
      ...Array.from({ length: 14 }, (_, i) => ({ name: `a${i}.txt`, data: `file-${i}` })),
    ];
    const manyZip = makeZip(manyFiles);
    let activeR2 = 0;
    let peakR2 = 0;
    let putCount = 0;
    let activeWhenCleanupStarted = -1;
    const origList = bucket.list.bind(bucket);
    bucket.get = async (key) => {
      activeR2 += 1;
      peakR2 = Math.max(peakR2, activeR2);
      try {
        await new Promise((r) => setTimeout(r, 4));
        return await origGet(key);
      } finally {
        activeR2 -= 1;
      }
    };
    bucket.put = async (key, value, opts) => {
      activeR2 += 1;
      peakR2 = Math.max(peakR2, activeR2);
      const seq = ++putCount;
      try {
        await new Promise((r) => setTimeout(r, seq === 2 ? 2 : 12));
        if (seq === 2) throw new Error("mid_upload_r2_failure");
        return await origPut(key, value, opts);
      } finally {
        activeR2 -= 1;
      }
    };
    bucket.list = async (opts) => {
      if (activeWhenCleanupStarted === -1) activeWhenCleanupStarted = activeR2;
      return origList(opts);
    };
    const midFailRes = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}` },
        body: manyZip,
      }),
      env,
    );
    expect(midFailRes.status).toBe(500);
    expect(peakR2).toBeGreaterThan(1);
    expect(peakR2).toBeLessThanOrEqual(6);
    expect(putCount).toBeLessThan(manyFiles.length);
    expect(activeWhenCleanupStarted).toBe(0);
    const versionsAfterMidFail = new Set(
      [...bucket.store.keys()]
        .map((k) => /^pages\/art_optcommit1234\/([a-f0-9]{12})\//.exec(k)?.[1])
        .filter(Boolean),
    );
    expect([...versionsAfterMidFail].sort((a, b) => a.localeCompare(b))).toEqual(
      [v2.ver, v3.ver].sort((a, b) => a.localeCompare(b)),
    );
  });

  it("sets default-src 'none' CSP on .pdf and non-HTML assets and rejects bare headerless private /_p/ requests", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_cspgate12345";
    const serviceHeaders = { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" };
    const call = (url, init) => handleStaticPageHostRequest(new Request(url, init), env);
    const zip = makeZip([
      { name: "index.html", data: "<!doctype html><h1>Private Doc</h1>" },
      { name: "report.pdf", data: "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF" },
      { name: "notes.txt", data: "confidential" },
    ]);

    const imp = await call(`https://page.alook.ai/alook/import/${artifactId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
      body: zip,
    });
    expect(imp.status).toBe(200);
    const openData = await (await call(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
      method: "POST",
      headers: serviceHeaders,
      body: JSON.stringify({ subject: "user_1" }),
    })).json();
    const pdfUrl = openData.directUrl.replace(/index\.html$/, "report.pdf");
    const txtUrl = openData.directUrl.replace(/index\.html$/, "notes.txt");

    // 1. Bare non-browser HTTP client (no Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Referer) fails closed 403.
    const bareHtml = await call(openData.directUrl);
    expect(bareHtml.status).toBe(403);
    expect(bareHtml.headers.get("cache-control")).toBe("no-store");
    expect((await call(pdfUrl)).status).toBe(403);

    // 2. Legitimate browser iframe requests and legacy Referer clients still pass 200.
    const iframeHeaders = {
      referer: "https://alook.ai/",
      "sec-fetch-dest": "iframe",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "cross-site",
    };
    expect((await call(openData.directUrl, { headers: iframeHeaders })).status).toBe(200);
    expect((await call(openData.directUrl, { headers: { referer: "https://alook.ai/" } })).status).toBe(200);
    const badSigUrl = openData.directUrl.replace(/\/[^/]+\/index\.html$/, "/bad.sig/index.html");
    expect((await call(badSigUrl, { headers: iframeHeaders })).status).toBe(403);
    expect((await call(openData.directUrl.replace(/index\.html$/, "%E0%A4%A"), { headers: iframeHeaders })).status).toBe(400);

    // 3. .pdf and other non-HTML content assets carry strict default-src 'none'; frame-ancestors ... CSP.
    const pdfRes = await call(pdfUrl, { headers: { "sec-fetch-site": "same-origin" } });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
    expect(pdfRes.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors https://alook.ai https://alook.page",
    );

    const txtRes = await call(txtUrl, { headers: { referer: `${openData.contentOrigin}/` } });
    expect(txtRes.status).toBe(200);
    expect(txtRes.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors https://alook.ai https://alook.page",
    );

    // 4. Public /_pub/ rejects headerless requests with Sec-Fetch-Mode present while allowing bare fetch.
    const pubHash = createHash("sha256").update("P".repeat(43)).digest("hex").slice(0, 24);
    await call(`https://page.alook.ai/alook/public-share/${artifactId}`, {
      method: "POST",
      headers: serviceHeaders,
      body: JSON.stringify({ tokenHash: pubHash, title: "Public PDF" }),
    });
    const pubOpen = await (await call(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
      method: "POST",
      headers: serviceHeaders,
      body: JSON.stringify({ subject: `public:${pubHash}` }),
    })).json();
    expect((await call(pubOpen.directUrl, { headers: { "sec-fetch-mode": "navigate" } })).status).toBe(403);
    expect((await call(pubOpen.directUrl)).status).toBe(200);
  });

  it("renders valid split .btn font declarations, rem type scale, and readability CSS in the public shell", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_cssparity123";
    const serviceHeaders = { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" };
    const call = (url, init) => handleStaticPageHostRequest(new Request(url, init), env);
    const zip = makeZip([{ name: "index.html", data: "<!doctype html><h1>Typography Parity</h1>" }]);
    expect((await call(`https://page.alook.ai/alook/import/${artifactId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
      body: zip,
    })).status).toBe(200);
    const token = "T".repeat(43);
    const tokenHash = createHash("sha256").update(token).digest("hex").slice(0, 24);
    expect((await call(`https://page.alook.ai/alook/public-share/${artifactId}`, {
      method: "POST",
      headers: serviceHeaders,
      body: JSON.stringify({ tokenHash, title: "Typography Parity" }),
    })).status).toBe(200);

    const shellRes = await call(`https://alook.page/p/${token}`);
    expect(shellRes.status).toBe(200);
    const html = await shellRes.text();
    expect(html).not.toMatch(/\bfont:\s*[^;]*\binherit\b/);
    expect(html).toContain("font-kerning: normal; font-optical-sizing: auto; text-autospace: normal;");
    expect(html).toContain(
      ".loading-title { max-width: 320px; margin: 0; font-size: 0.875rem; font-weight: 500; line-height: 1.4;",
    );
    expect(html).toContain(
      ".state h1 { margin: 0; font-size: 1rem; font-weight: 600; line-height: 1.3; text-wrap: balance; }",
    );
    expect(html).toContain(
      ".state p { margin: 6px 0 0; max-width: 34ch; font-size: 0.875rem; line-height: 1.5; color: var(--muted);"
      + " text-wrap: pretty; }",
    );
    expect(html).toContain("min-height: 2.25rem;");
    expect(html).toContain("font-family: inherit; font-size: 0.8125rem; font-weight: 500; line-height: 1.2;");
    expect(html).toContain(".badge-prefix { font-size: 0.75rem;");
    expect(html).toContain(".badge-wordmark { font-size: 0.9375rem;");
  });

  it("caches verified /_p/ assets and manifest, enforces 403, quantizes sig, and purges on update/delete", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_privcache1234";
    const serviceHeaders = { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" };
    const iframeHeaders = { referer: "https://alook.ai/", "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" };
    const call = (url, init) => handleStaticPageHostRequest(new Request(url, init), env);
    const zipV1 = makeZip([
      { name: "index.html", data: "<!doctype html><h1>V1</h1><script src='./app.js'></script>" },
      { name: "app.js", data: "console.log('v1');" },
    ]);
    const imp1 = await (await call(`https://page.alook.ai/alook/import/${artifactId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
      body: zipV1,
    })).json();

    const cacheStore = new Map();
    const cacheHeaders = new Map();
    const origCaches = globalThis.caches;
    globalThis.caches = {
      default: {
        async match(key) {
          const entry = cacheStore.get(key);
          if (!entry) return undefined;
          return new Response(entry.body.slice(0), { status: entry.status, headers: new Headers(entry.headers) });
        },
        async put(key, res) {
          const body = await res.arrayBuffer();
          const hdrs = new Headers(res.headers);
          cacheStore.set(key, { status: res.status, headers: hdrs, body });
          cacheHeaders.set(key, hdrs);
        },
        async delete(key) {
          cacheHeaders.delete(key);
          return cacheStore.delete(key);
        },
      },
    };
    const origGet = bucket.get.bind(bucket);
    const r2Gets = [];
    bucket.get = async (key) => {
      r2Gets.push(key);
      return origGet(key);
    };

    vi.useFakeTimers();
    try {
      const t0 = 1_780_000_200_000;
      vi.setSystemTime(t0);
      const waitTasks = [];
      const ctx = { waitUntil: (p) => { waitTasks.push(p); } };
      const open1 = await (await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
          method: "POST", headers: serviceHeaders, body: JSON.stringify({ subject: "u_owner" }),
        }),
        env,
        ctx,
      )).json();
      await Promise.all(waitTasks);
      expect(waitTasks).toHaveLength(1);
      expect(r2Gets.filter((k) => k.endsWith("manifest.json"))).toHaveLength(1);
      const manifestKey = `https://page.alook.ai/__alook_edge/manifest/${artifactId}`;
      expect(cacheHeaders.get(manifestKey)?.get("cache-control")).toBe("public, max-age=15");

      // Within same 5-min bucket: identical sig AND manifest cache HIT (0 extra R2 reads)
      vi.setSystemTime(t0 + 60_000);
      const open2 = await (await call(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
        method: "POST", headers: serviceHeaders, body: JSON.stringify({ subject: "u_owner" }),
      })).json();
      expect(open2.directUrl).toBe(open1.directUrl);
      expect(r2Gets.filter((k) => k.endsWith("manifest.json"))).toHaveLength(1);

      // Decode sig expiry: strictly > 10m and <= 15m from t0
      const sig1 = new URL(open1.directUrl).pathname.split("/")[3];
      const payload1 = JSON.parse(Buffer.from(sig1.split(".")[0], "base64url").toString("utf8"));
      expect(payload1.e - t0).toBeGreaterThan(10 * 60_000);
      expect(payload1.e - t0).toBeLessThanOrEqual(15 * 60_000);

      // Next 5-min bucket rotates sig
      vi.setSystemTime(t0 + 5 * 60_000);
      const open3 = await (await call(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
        method: "POST", headers: serviceHeaders, body: JSON.stringify({ subject: "u_owner" }),
      })).json();
      expect(open3.directUrl).not.toBe(open1.directUrl);

      // First /_p/ HTML + JS fetch -> MISS (populates 3600s HTML / 86400s asset edge cache); 2nd -> HIT (0 R2 reads)
      const html1 = await call(open1.directUrl, { headers: iframeHeaders });
      expect(html1.status).toBe(200);
      expect(html1.headers.get("x-alook-cache")).toBe("MISS");
      expect(html1.headers.get("cache-control")).toBe("private, max-age=60");
      expect(html1.headers.get("referrer-policy")).toBe("strict-origin");
      expect(html1.headers.get("x-content-type-options")).toBe("nosniff");
      const contentKey = `${open1.contentOrigin}/__alook_edge/content/${imp1.ver}/index.html`;
      expect(cacheHeaders.get(contentKey)?.get("cache-control")).toBe("public, max-age=3600");

      const html2 = await call(open3.directUrl, { headers: iframeHeaders });
      expect(html2.status).toBe(200);
      expect(html2.headers.get("x-alook-cache")).toBe("HIT");
      expect(html2.headers.get("cache-control")).toBe("private, max-age=60");
      expect(await html2.text()).toContain("V1");
      expect(r2Gets.filter((k) => k.endsWith("index.html"))).toHaveLength(1);

      const jsUrl = open1.directUrl.replace(/index\.html$/, "app.js");
      const jsMiss = await call(jsUrl, { headers: { "sec-fetch-site": "same-origin" } });
      expect(jsMiss.headers.get("x-alook-cache")).toBe("MISS");
      expect(jsMiss.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
      const jsKey = `${open1.contentOrigin}/__alook_edge/content/${imp1.ver}/app.js`;
      expect(cacheHeaders.get(jsKey)?.get("cache-control")).toBe("public, max-age=86400");
      const sdkRes = await call(`${open1.contentOrigin}/_alook/sdk.js`);
      expect(sdkRes.headers.get("cache-control")).toBe("public, max-age=3600, stale-while-revalidate=86400");
      const jsHit = await call(open3.directUrl.replace(/index\.html$/, "app.js"), {
        headers: { "sec-fetch-site": "same-origin" },
      });
      expect(jsHit.headers.get("x-alook-cache")).toBe("HIT");
      expect(jsHit.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
      expect(r2Gets.filter((k) => k.endsWith("app.js"))).toHaveLength(1);

      // Security: warm edge cache MUST still return 403 for tampered sig, wrong origin, or expired token
      const badSigUrl = open1.directUrl.replace(sig1, "tampered.token");
      expect((await call(badSigUrl, { headers: iframeHeaders })).status).toBe(403);
      expect((await call(open1.directUrl, { headers: { referer: "https://evil.example/" } })).status).toBe(403);
      vi.setSystemTime(payload1.e + 1_000);
      expect((await call(open1.directUrl, { headers: iframeHeaders })).status).toBe(403);
      vi.setSystemTime(t0 + 60_000);

      // Purge on update (stage + commitManifest) clears BOTH manifest & /_p/ content cache
      const zipV2 = makeZip([{ name: "index.html", data: "<!doctype html><h1>V2</h1>" }]);
      const staged = await (await call(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip", "x-alook-stage": "1" },
        body: zipV2,
      })).json();
      expect((await call(`https://page.alook.ai/alook/resources/${artifactId}/manifest`, {
        method: "PUT",
        headers: serviceHeaders,
        body: JSON.stringify({
          ver: staged.ver, title: "V2", fileCount: staged.fileCount, expectedPreviousVer: imp1.ver,
        }),
      })).status).toBe(200);
      expect(cacheStore.has(manifestKey)).toBe(false);
      expect(cacheStore.has(contentKey)).toBe(false);

      // Purge on delete clears manifest & content cache
      const openV2 = await (await call(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
        method: "POST", headers: serviceHeaders, body: JSON.stringify({ subject: "u_owner" }),
      })).json();
      expect(openV2.contentVersion).toBe(staged.ver);
      expect(cacheStore.has(manifestKey)).toBe(true);
      expect((await call(`https://page.alook.ai/alook/resources/${artifactId}`, {
        method: "DELETE", headers: { authorization: `Bearer ${SERVICE_KEY}` },
      })).status).toBe(200);
      expect(cacheStore.has(manifestKey)).toBe(false);
      const afterDel = await call(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
        method: "POST", headers: serviceHeaders, body: JSON.stringify({ subject: "u_owner" }),
      });
      expect(afterDel.status).toBe(404);
    } finally {
      vi.useRealTimers();
      globalThis.caches = origCaches;
    }
  });

  it("emits additive frame.ready postMessage from page-sdk on DOMContentLoaded and interactive state", async () => {
    const { ALOOK_PAGE_SDK_JS } = await import("./page-sdk.mjs");
    const runSdk = (readyState) => {
      const posted = [];
      let domLoadedCb = null;
      const win = {
        parent: { postMessage: (msg, origin) => posted.push({ msg, origin }) },
        addEventListener: () => {},
        location: { protocol: "https:", host: "art-1.alook.page" },
      };
      const doc = {
        readyState,
        addEventListener: (ev, cb) => { if (ev === "DOMContentLoaded") domLoadedCb = cb; },
      };
      new Function("window", "document", ALOOK_PAGE_SDK_JS)(win, doc);
      return { posted, fireDomLoaded: () => domLoadedCb?.() };
    };

    const interactive = runSdk("interactive");
    expect(interactive.posted).toEqual([{ msg: { channel: "alook-page-v1", event: "frame.ready" }, origin: "*" }]);

    const loading = runSdk("loading");
    expect(loading.posted).toEqual([]);
    loading.fireDomLoaded();
    expect(loading.posted).toEqual([{ msg: { channel: "alook-page-v1", event: "frame.ready" }, origin: "*" }]);
  });

  it("streams R2 misses via body.tee() with waitUntil and reveals public-shell on frame.ready", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    const artifactId = "art_streamtee1234";
    const serviceHeaders = { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" };
    const iframeHeaders = { referer: "https://alook.ai/", "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" };
    const imp = await (await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
        body: makeZip([{ name: "index.html", data: "<!doctype html><h1>Stream Tee</h1>" }]),
      }),
      env,
    )).json();
    const open = await (await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
        method: "POST", headers: serviceHeaders, body: JSON.stringify({ subject: "u_stream" }),
      }),
      env,
    )).json();

    const cacheStore = new Map();
    const origCaches = globalThis.caches;
    globalThis.caches = {
      default: {
        async match(key) {
          const entry = cacheStore.get(key);
          return entry
            ? new Response(entry.body.slice(0), { status: entry.status, headers: new Headers(entry.headers) })
            : undefined;
        },
        async put(key, res) {
          cacheStore.set(key, { status: res.status, headers: new Headers(res.headers), body: await res.arrayBuffer() });
        },
        async delete(key) { return cacheStore.delete(key); },
      },
    };
    const origGet = bucket.get.bind(bucket);
    let arrayBufCalled = 0;
    let teeCalled = 0;
    bucket.get = async (key) => {
      const obj = await origGet(key);
      if (!obj || !key.endsWith("index.html")) return obj;
      const stream = new Response(obj.body).body;
      const origTee = stream.tee.bind(stream);
      stream.tee = () => {
        teeCalled += 1;
        return origTee();
      };
      return {
        ...obj,
        body: stream,
        async arrayBuffer() {
          arrayBufCalled += 1;
          return obj.arrayBuffer();
        },
      };
    };
    try {
      const waitTasks = [];
      const res = await handleStaticPageHostRequest(
        new Request(open.directUrl, { headers: iframeHeaders }),
        env,
        { waitUntil: (p) => { waitTasks.push(p); } },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("x-alook-cache")).toBe("MISS");
      expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength("<!doctype html><h1>Stream Tee</h1>")));
      expect(teeCalled).toBe(1);
      expect(arrayBufCalled).toBe(0);
      expect(await res.text()).toContain("Stream Tee");
      await Promise.all(waitTasks);
      const cached = cacheStore.get(`${open.contentOrigin}/__alook_edge/content/${imp.ver}/index.html`);
      expect(new TextDecoder().decode(cached.body)).toContain("Stream Tee");

      // Failed cache.put cancels the teed cache branch cleanly without breaking the client stream
      cacheStore.clear();
      let cacheBranchCancelled = false;
      const origPut = globalThis.caches.default.put;
      const origBucketGet2 = bucket.get;
      bucket.get = async (key) => {
        const obj = await origBucketGet2(key);
        if (!obj || !key.endsWith("index.html")) return obj;
        const innerTee = obj.body.tee.bind(obj.body);
        obj.body.tee = () => {
          const [c1, c2] = innerTee();
          const origCancel = c2.cancel.bind(c2);
          c2.cancel = (...args) => {
            cacheBranchCancelled = true;
            return origCancel(...args);
          };
          return [c1, c2];
        };
        return obj;
      };
      globalThis.caches.default.put = async () => { throw new Error("cache put failed"); };
      const failWaitTasks = [];
      const failRes = await handleStaticPageHostRequest(
        new Request(open.directUrl, { headers: iframeHeaders }),
        env,
        { waitUntil: (p) => { failWaitTasks.push(p); } },
      );
      expect(await failRes.text()).toContain("Stream Tee");
      await Promise.all(failWaitTasks);
      expect(cacheBranchCancelled).toBe(true);
      globalThis.caches.default.put = origPut;
    } finally {
      globalThis.caches = origCaches;
    }

    // Public shell reveals iframe immediately on trusted frame.ready before iframe load fires
    const { renderPublicSharePageResponse } = await import("./public-shell.mjs");
    const html = await renderPublicSharePageResponse({
      token: "R".repeat(43), title: "Early Shell", contentOrigin: open.contentOrigin,
      directUrl: `${open.contentOrigin}/_pub/${imp.ver}/sig/index.html`, isLive: false,
    }).text();
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][1][1];
    const listeners = [];
    const fw = { postMessage: () => {} };
    const frameEl = {
      contentWindow: fw, dataset: { visible: "false" },
      addEventListener: () => {}, removeAttribute: () => {},
    };
    const overlayEl = { hidden: false, classList: { added: [], add(c) { this.added.push(c); }, remove() {} } };
    const vm = await import("node:vm");
    vm.runInNewContext(script, {
      Error, encodeURIComponent, setTimeout: () => 1, clearTimeout: () => {},
      document: {
        getElementById: (id) => (
          id === "alook-public-frame" ? frameEl : id === "alook-public-loading" ? overlayEl : null
        ),
      },
      window: { addEventListener: (_t, fn) => listeners.push(fn) },
    });
    listeners.forEach((fn) => fn({
      source: fw, origin: "https://evil.example", data: { channel: "alook-page-v1", event: "frame.ready" },
    }));
    expect(frameEl.dataset.visible).toBe("false");
    listeners.forEach((fn) => fn({
      source: fw, origin: open.contentOrigin, data: { channel: "alook-page-v1", event: "frame.ready" },
    }));
    expect(frameEl.dataset.visible).toBe("true");
    expect(overlayEl.classList.added).toContain("fade-out");
  });

  it("purges edge live-auth/pub/<hash> across isolates on live->static update and delete", async () => {
    const bucket = createMemoryR2();
    const env = makeEnv(bucket);
    env.PAGE_LIVE = {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => new Response("ok") }),
    };
    const artifactId = "art_pubpurge12345";
    const serviceHeaders = { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" };
    const token = "P".repeat(43);
    const tokenHash = createHash("sha256").update(token).digest("hex").slice(0, 24);
    await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
        body: makeZip([{ name: "index.html", data: "<script>window.alook.scores.list()</script>" }]),
      }),
      env,
    );
    const pubRes = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/public-share/${artifactId}`, {
        method: "POST",
        headers: serviceHeaders,
        body: JSON.stringify({ tokenHash, title: "Live Pub" }),
      }),
      env,
    );
    expect(pubRes.status).toBe(200);
    const pubLiveAuthUrl = `https://art-pubpurge12345.alook.page/__alook_edge/live-auth/pub/${tokenHash}`;
    const deletedKeys = [];
    const origCaches = globalThis.caches;
    globalThis.caches = {
      default: {
        async match() { return undefined; },
        async put() {},
        async delete(key) { deletedKeys.push(key); return true; },
      },
    };
    try {
      // Simulate another isolate whose in-memory tracked-URL map is empty
      resetStaticHostMemoForTests();
      await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
          method: "POST",
          headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/zip" },
          body: makeZip([{ name: "index.html", data: "<h1>Now Static</h1>" }]),
        }),
        env,
      );
      expect(deletedKeys).toContain(pubLiveAuthUrl);

      deletedKeys.length = 0;
      resetStaticHostMemoForTests();
      const delRes = await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/resources/${artifactId}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${SERVICE_KEY}` },
        }),
        { ...env, ALOOK_PUBLIC_SHARE_ORIGIN: "" },
      );
      expect(delRes.status).toBe(200);
      expect(deletedKeys).toContain(pubLiveAuthUrl);
    } finally {
      globalThis.caches = origCaches;
    }

    // Cover host-utils edge cases: embedOrigins validation, recordCacheUrl LRU cap, extractTitleFromHtml, deletePrefix
    const {
      deletePrefix, embedOrigins: parseOrigins, extractTitleFromHtml, recordCacheUrl,
    } = await import("./host-utils.mjs");
    expect(() => parseOrigins("not-json")).toThrow();
    expect(() => parseOrigins("[]")).toThrow();
    expect(() => parseOrigins("[123]")).toThrow();
    expect(() => parseOrigins('["http://example.com"]')).toThrow();
    expect(parseOrigins('["http://localhost:3000","https://alook.ai"]')).toEqual([
      "http://localhost:3000", "https://alook.ai",
    ]);
    expect(extractTitleFromHtml(null)).toBeNull();
    resetStaticHostMemoForTests();
    for (let i = 0; i <= 2_001; i += 1) recordCacheUrl(`art_lru${String(i).padStart(8, "0")}`, `https://x.test/${i}`);
    for (let i = 0; i <= 65; i += 1) recordCacheUrl("art_lru00002001", `https://x.test/u/${i}`);
    resetStaticHostMemoForTests();
    let listPage = 0;
    const deletedBatches = [];
    await deletePrefix({
      async list({ cursor }) {
        listPage += 1;
        return listPage === 1 && !cursor
          ? { objects: [{ key: "p/1" }], truncated: true, cursor: "c1" }
          : { objects: [{ key: "p/2" }], truncated: false };
      },
      async delete(keys) { deletedBatches.push(keys); },
    }, "p/");
    expect(deletedBatches).toEqual([["p/1"], ["p/2"]]);
  });
});
