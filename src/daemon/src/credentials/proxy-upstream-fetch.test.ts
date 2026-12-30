import * as http from "http";
import * as https from "https";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { URL } from "url";
import { afterEach, describe, expect, it } from "vitest";
import { PiiError } from "../pii/evaluator.js";
import type { PiiProxy } from "../pii/proxy.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import {
  createUpstreamFetch,
  resolveAndScanReferencedAttachments,
} from "./proxy-attachment-transport.js";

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
      { encoding: "gzip, identity", wire: gzipSync(buf) },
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

  it("rejects gzip, deflate, and br zip-bombs exceeding maxBytes with 413 payload_too_large", async () => {
    const expanded = Buffer.alloc(64 * 1024, "a");
    const cases: Array<{ encoding: string; wire: Buffer }> = [
      { encoding: "gzip", wire: gzipSync(expanded) },
      { encoding: "deflate", wire: deflateSync(expanded) },
      { encoding: "br", wire: brotliCompressSync(expanded) },
    ];
    for (const c of cases) {
      expect(c.wire.byteLength, c.encoding).toBeLessThan(1024);
    }

    let idx = 0;
    const base = await startServer((_req, res) => {
      const current = cases[idx++]!;
      res.writeHead(200, { "content-encoding": current.encoding });
      res.end(current.wire);
    });
    const fetchUpstream = createUpstreamFetch(base, http, new http.Agent({ keepAlive: false }));

    for (const c of cases) {
      await expect(
        fetchUpstream("/api/bomb", { method: "GET", maxBytes: 4096 }),
        c.encoding,
      ).rejects.toMatchObject({ status: 413, code: "payload_too_large" });
    }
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

  describe("resolveAndScanReferencedAttachments via unified fetchUpstream", () => {
    const broker = {
      headerNames: {
        agentId: "X-Alook-Agent-Id",
        client: "X-Alook-Client",
        capabilities: "X-Alook-Capabilities",
      },
      clientLabel: "test-daemon",
    } as unknown as CredentialBroker;

    const reg = {
      agentId: "bot_1",
      runnerKey: "rk_secret",
      capabilities: new Set(["messages"]),
    } as unknown as InternalRegistration;

    const makeSecretPiiProxy = (secret: string): PiiProxy => ({
      hasEnabledFilters: () => true,
      filterWithResult: async (_subjectId, text) => ({
        text,
        triggeredFilters: text.includes(secret)
          ? [{ id: "f_secret", name: "Secret token", kind: "regex", action: "block" }]
          : [],
      }),
      local: async () => {
        throw new Error("unused");
      },
    });

    it("decompresses gzip and br attachments and enforces local PII scanning", async () => {
      const seenAccept: Array<string | undefined> = [];
      const seenUrls: string[] = [];
      const base = await startServer((req, res) => {
        seenAccept.push(req.headers["accept-encoding"]);
        seenUrls.push(req.url ?? "");
        if (req.url?.includes("att_gzip_clean")) {
          res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-encoding": "gzip",
            "x-alook-filename": encodeURIComponent("notes.txt"),
          });
          res.end(gzipSync(Buffer.from("clean self-hosted note", "utf8")));
          return;
        }
        if (req.url?.includes("att_br_pii")) {
          res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-encoding": "br",
            "x-alook-filename": "secret.txt",
          });
          res.end(brotliCompressSync(Buffer.from("token=TOP_SECRET_123", "utf8")));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found", code: "not_found", hint: "missing" }));
      });
      const fetchUpstream = createUpstreamFetch(base, http, new http.Agent({ keepAlive: false }));
      const piiProxy = makeSecretPiiProxy("TOP_SECRET_123");

      const okRes = await resolveAndScanReferencedAttachments({
        attachmentIds: ["att_gzip_clean"],
        needBytes: true,
        fetchUpstream,
        broker,
        reg,
        timeoutMs: 5_000,
        purpose: "external_send",
        piiProxy,
      });
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.attachments).toHaveLength(1);
        expect(okRes.attachments[0]!.filename).toBe("notes.txt");
        expect(okRes.attachments[0]!.contentType).toBe("text/plain");
        expect(Buffer.from(okRes.attachments[0]!.bytes).toString("utf8")).toBe(
          "clean self-hosted note",
        );
        expect(okRes.attachments[0]!.size).toBe("clean self-hosted note".length);
      }

      const piiRes = await resolveAndScanReferencedAttachments({
        attachmentIds: ["att_br_pii"],
        needBytes: true,
        fetchUpstream,
        broker,
        reg,
        timeoutMs: 5_000,
        piiProxy,
      });
      expect(piiRes.ok).toBe(false);
      if (!piiRes.ok) {
        expect(piiRes.kind).toBe("pii");
        expect(piiRes.error).toBeInstanceOf(PiiError);
      }

      const errRes = await resolveAndScanReferencedAttachments({
        attachmentIds: ["att_missing"],
        needBytes: true,
        fetchUpstream,
        broker,
        reg,
        timeoutMs: 5_000,
      });
      expect(errRes).toEqual({
        ok: false,
        kind: "fetch",
        status: 404,
        error: "not found",
        code: "not_found",
        hint: "missing",
      });
      expect(seenAccept).toEqual(["identity", "identity", "identity"]);
      expect(seenUrls[0]).toContain("?purpose=external_send");
    });

    it("maps 413 oversized, timeout, non-JSON error, and transport errors cleanly", async () => {
      const base = await startServer((req, res) => {
        if (req.url?.includes("att_413")) {
          res.writeHead(200, { "content-length": String(30 * 1024 * 1024) });
          res.end();
          return;
        }
        if (req.url?.includes("att_stream_413")) {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(Buffer.alloc(8192, "x"));
          return;
        }
        if (req.url?.includes("att_500_text")) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end("upstream proxy error");
          return;
        }
        if (req.url?.includes("att_slow")) {
          setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(200);
              res.end("late");
            }
          }, 500);
          return;
        }
        res.destroy();
      });
      const fetchUpstream = createUpstreamFetch(base, http, new http.Agent({ keepAlive: false }));

      const tooBig = await resolveAndScanReferencedAttachments({
        attachmentIds: ["att_413"],
        needBytes: true,
        fetchUpstream,
        broker,
        reg,
        timeoutMs: 5_000,
      });
      expect(tooBig).toMatchObject({
        ok: false,
        kind: "fetch",
        status: 413,
        error: "Attachment exceeds max size (att_413)",
      });

      await expect(
        fetchUpstream("/api/att_stream_413", { method: "GET", maxBytes: 1024 }),
      ).rejects.toMatchObject({ status: 413, code: "payload_too_large" });

      const textErr = await resolveAndScanReferencedAttachments({
        attachmentIds: ["att_500_text"],
        needBytes: true,
        fetchUpstream,
        broker,
        reg,
        timeoutMs: 5_000,
      });
      expect(textErr).toEqual({
        ok: false,
        kind: "fetch",
        status: 502,
        error: "Attachment unavailable (att_500_text: HTTP 500)",
      });

      const timedOut = await resolveAndScanReferencedAttachments({
        attachmentIds: ["att_slow"],
        needBytes: true,
        fetchUpstream,
        broker,
        reg,
        timeoutMs: 40,
      });
      expect(timedOut).toMatchObject({
        ok: false,
        kind: "fetch",
        status: 502,
        error: "Attachment download timed out (att_slow)",
      });

      const dropped = await resolveAndScanReferencedAttachments({
        attachmentIds: ["att_drop"],
        needBytes: true,
        fetchUpstream,
        broker,
        reg,
        timeoutMs: 5_000,
      });
      expect(dropped).toMatchObject({ ok: false, kind: "fetch", status: 502 });
    });
  });
});
