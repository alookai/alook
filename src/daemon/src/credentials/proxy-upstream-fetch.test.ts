import * as http from "http";
import * as https from "https";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { URL } from "url";
import { afterEach, describe, expect, it } from "vitest";
import { createUpstreamFetch } from "./proxy-attachment-transport.js";

describe("createUpstreamFetch content-encoding handling (#3164)", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
  });

  async function startServer(handler: http.RequestListener): Promise<URL> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    return new URL(`http://127.0.0.1:${addr.port}`);
  }

  it("sends accept-encoding: identity by default and preserves explicit caller header", async () => {
    const seen: Array<string | undefined> = [];
    const base = await startServer((req, res) => {
      seen.push(req.headers["accept-encoding"]);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const fetchUpstream = createUpstreamFetch(base, http, new http.Agent({ keepAlive: false }));

    const r1 = await fetchUpstream("/api/test", { method: "GET" });
    expect(await r1.json()).toEqual({ ok: true });
    const r2 = await fetchUpstream("/api/test", {
      method: "GET",
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(await r2.json()).toEqual({ ok: true });
    expect(seen).toEqual(["identity", "gzip"]);
  });

  it("decompresses gzip, deflate, raw deflate, br, and stacked responses transparently", async () => {
    const payload = JSON.stringify({ messages: [{ seq: 1, text: "hello self-hosted" }] });
    const buf = Buffer.from(payload, "utf8");
    const cases: Array<{ encoding: string; wire: Buffer }> = [
      { encoding: "gzip", wire: gzipSync(buf) },
      { encoding: "x-gzip", wire: gzipSync(buf) },
      { encoding: "deflate", wire: deflateSync(buf) },
      { encoding: "deflate", wire: deflateRawSync(buf) },
      { encoding: "br", wire: brotliCompressSync(buf) },
      { encoding: "gzip, br", wire: brotliCompressSync(gzipSync(buf)) },
    ];
    let idx = 0;
    const base = await startServer((_req, res) => {
      const current = cases[idx++]!;
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": current.encoding,
      });
      res.end(current.wire);
    });
    const fetchUpstream = createUpstreamFetch(base, http, new http.Agent({ keepAlive: false }));

    for (const c of cases) {
      const res = await fetchUpstream("/api/community/users/me/inbox/pull", { method: "POST" });
      expect(res.ok, c.encoding).toBe(true);
      expect(res.headers?.get("content-encoding")).toBeNull();
      expect(res.headers?.get("content-length")).toBe(String(buf.byteLength));
      expect(await res.json()).toEqual({ messages: [{ seq: 1, text: "hello self-hosted" }] });
      expect(Buffer.from(await res.bytes!()).toString("utf8")).toBe(payload);
    }
  });

  it("rejects gzip zip-bombs exceeding maxBytes with 413 payload_too_large", async () => {
    const expanded = Buffer.alloc(64 * 1024, "a");
    const compressed = gzipSync(expanded);
    expect(compressed.byteLength).toBeLessThan(1024);

    const base = await startServer((_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip" });
      res.end(compressed);
    });
    const fetchUpstream = createUpstreamFetch(base, http, new http.Agent({ keepAlive: false }));

    await expect(
      fetchUpstream("/api/bomb", { method: "GET", maxBytes: 4096 }),
    ).rejects.toMatchObject({ status: 413, code: "payload_too_large" });
  });

  it("handles empty compressed 204 responses and rejects unsupported/corrupt encodings", async () => {
    let step = 0;
    const base = await startServer((_req, res) => {
      step += 1;
      if (step === 1) {
        res.writeHead(204, { "content-encoding": "gzip" });
        res.end();
      } else if (step === 2) {
        res.writeHead(200, { "content-encoding": "identity" });
        res.end(JSON.stringify({ plain: true }));
      } else if (step === 3) {
        res.writeHead(200, { "content-encoding": "gzip, gzip, gzip, gzip" });
        res.end(Buffer.from("raw"));
      } else if (step === 4) {
        res.writeHead(200, { "content-encoding": "zstd" });
        res.end(Buffer.from("raw"));
      } else {
        res.writeHead(200, { "content-encoding": "gzip" });
        res.end(Buffer.from("not-gzip-bytes"));
      }
    });
    const fetchUpstream = createUpstreamFetch(base, http, new http.Agent({ keepAlive: false }));

    const r1 = await fetchUpstream("/api/empty", { method: "GET" });
    expect(r1.status).toBe(204);
    expect((await r1.bytes!()).byteLength).toBe(0);

    const r2 = await fetchUpstream("/api/identity", { method: "GET" });
    expect(await r2.json()).toEqual({ plain: true });

    await expect(fetchUpstream("/api/too-many", { method: "GET" })).rejects.toThrow(
      /too many upstream content-encoding layers/,
    );
    await expect(fetchUpstream("/api/zstd", { method: "GET" })).rejects.toThrow(
      /unsupported upstream content-encoding: zstd/,
    );
    await expect(fetchUpstream("/api/corrupt", { method: "GET" })).rejects.toThrow();
  });

  it("exports compatible signature for https client", () => {
    const fn = createUpstreamFetch(new URL("https://example.com"), https, new https.Agent());
    expect(typeof fn).toBe("function");
  });
});
