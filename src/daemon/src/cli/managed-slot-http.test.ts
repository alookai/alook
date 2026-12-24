import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchManagedSlotBytes,
  resolveManagedProxyConfig,
  shouldBypassProxy,
  validateReleaseUrl,
} from "./managed-slot-http.js";

const servers: http.Server[] = [];
const openSockets = new Set<import("node:stream").Duplex>();

async function startServer(
  handler: http.RequestListener,
  onConnect?: (req: http.IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => void,
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  if (onConnect) server.on("connect", onConnect);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, port };
}

afterEach(async () => {
  for (const sock of openSockets) sock.destroy();
  openSockets.clear();
  while (servers.length > 0) {
    const srv = servers.pop()!;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe("managed-slot-http", () => {
  it("bypasses proxy for loopback hosts and matches NO_PROXY suffixes/ports", () => {
    expect(shouldBypassProxy(new URL("http://127.0.0.1:8080/a"), "")).toBe(true);
    expect(shouldBypassProxy(new URL("http://localhost:3000/a"), "")).toBe(true);
    expect(shouldBypassProxy(new URL("http://[::1]:3000/a"), "")).toBe(true);
    expect(shouldBypassProxy(new URL("https://releases.alook.ai/daemon/manifest.json"), "")).toBe(false);
    expect(shouldBypassProxy(new URL("https://releases.alook.ai/daemon/manifest.json"), ".alook.ai")).toBe(true);
    expect(shouldBypassProxy(new URL("https://releases.alook.ai/daemon/manifest.json"), "alook.ai:443")).toBe(true);
    expect(shouldBypassProxy(new URL("https://releases.alook.ai/daemon/manifest.json"), "alook.ai:8443")).toBe(false);
    expect(shouldBypassProxy(new URL("https://github.com/alookai/alook/releases/download/daemon-v0.1.1/a"), "*")).toBe(true);
  });

  it("resolves explicit proxy env first, falls back to detectProxy, and filters out socks*:// URLs", async () => {
    const detectProxy = vi.fn(async () => ({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "internal.corp",
    }));
    const fromDetect = await resolveManagedProxyConfig({
      env: {},
      platform: "darwin",
      detectProxy,
    });
    expect(detectProxy).toHaveBeenCalledOnce();
    expect(fromDetect).toEqual({
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
      noProxy: "internal.corp",
    });

    // Explicit env skips system proxy probe.
    detectProxy.mockClear();
    const fromEnv = await resolveManagedProxyConfig({
      env: { HTTPS_PROXY: "http://proxy.corp:8080", NO_PROXY: "example.com" },
      platform: "darwin",
      detectProxy,
    });
    expect(detectProxy).not.toHaveBeenCalled();
    expect(fromEnv.httpsProxy).toBe("http://proxy.corp:8080");

    // Pure SOCKS ALL_PROXY must NOT be mirrored into HTTP/HTTPS proxy.
    const socksOnly = await resolveManagedProxyConfig({
      env: { ALL_PROXY: "socks5h://127.0.0.1:1080" },
      platform: "darwin",
      detectProxy,
    });
    expect(socksOnly.httpProxy).toBeUndefined();
    expect(socksOnly.httpsProxy).toBeUndefined();
  });

  it("fetches direct loopback URLs without routing through an HTTP proxy and honors redirects", async () => {
    const proxyHits = vi.fn();
    const proxy = await startServer((_req, res) => {
      proxyHits();
      res.writeHead(500).end("proxy should not be called for loopback");
    });
    const target = await startServer((req, res) => {
      if (req.url === "/daemon/start") {
        res.writeHead(302, { location: "/daemon/final" }).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" }).end("ok-loopback");
    });

    const data = await fetchManagedSlotBytes({
      initialUrl: `http://127.0.0.1:${target.port}/daemon/start`,
      maxBytes: 1024,
      allowLocal: true,
      env: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` },
    });
    expect(data.toString("utf8")).toBe("ok-loopback");
    expect(proxyHits).not.toHaveBeenCalled();
  });

  it("opens HTTP CONNECT tunnel with Basic Proxy-Authorization for HTTPS targets via proxy", async () => {
    const connectRequests: Array<{ url?: string; auth?: string }> = [];
    const proxy = await startServer(
      (_req, res) => res.writeHead(400).end(),
      (req, socket) => {
        connectRequests.push({
          url: req.url,
          auth: typeof req.headers["proxy-authorization"] === "string" ? req.headers["proxy-authorization"] : undefined,
        });
        socket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        socket.end();
      },
    );

    await expect(fetchManagedSlotBytes({
      initialUrl: "https://releases.alook.ai/daemon/manifest.json",
      maxBytes: 1024,
      allowLocal: false,
      env: { HTTPS_PROXY: `http://alice:s3cr3t@127.0.0.1:${proxy.port}` },
      timeoutMs: 2_000,
    })).rejects.toThrow(/HTTP 407 from proxy CONNECT/);

    expect(connectRequests).toEqual([{
      url: "releases.alook.ai:443",
      auth: `Basic ${Buffer.from("alice:s3cr3t").toString("base64")}`,
    }]);

    // Real 200 Connection Established HTTPS CONNECT tunnel: proves Node 22 https.request uses createConnection (no agent:false bypass).
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-connect-tls-"));
    try {
      const keyPath = path.join(certDir, "key.pem");
      const certPath = path.join(certDir, "cert.pem");
      execFileSync("openssl", [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", keyPath, "-out", certPath, "-days", "1",
        "-subj", "/CN=releases.alook.ai",
        "-addext", "subjectAltName=DNS:releases.alook.ai",
      ], { stdio: "ignore" });
      const key = fs.readFileSync(keyPath);
      const cert = fs.readFileSync(certPath);
      const upstream = https.createServer({ key, cert }, (req, res) => {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tunneled: req.url }));
      });
      servers.push(upstream as unknown as http.Server);
      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      const upstreamPort = (upstream.address() as AddressInfo).port;

      let tunnelEstablished = false;
      const tunnelProxy = await startServer(
        (_req, res) => res.writeHead(400).end(),
        (_req, clientSocket, head) => {
          openSockets.add(clientSocket);
          const upstreamSocket = net.connect(upstreamPort, "127.0.0.1", () => {
            tunnelEstablished = true;
            clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length > 0) upstreamSocket.write(head);
            upstreamSocket.pipe(clientSocket);
            clientSocket.pipe(upstreamSocket);
          });
          openSockets.add(upstreamSocket);
          upstreamSocket.on("close", () => clientSocket.destroy());
          clientSocket.on("close", () => upstreamSocket.destroy());
          upstreamSocket.on("error", () => clientSocket.destroy());
          clientSocket.on("error", () => upstreamSocket.destroy());
        },
      );

      const tunneledBody = await fetchManagedSlotBytes({
        initialUrl: "https://releases.alook.ai/daemon/manifest.json",
        maxBytes: 4096,
        allowLocal: false,
        env: { HTTPS_PROXY: `http://127.0.0.1:${tunnelProxy.port}` },
        tlsOptions: { ca: cert, rejectUnauthorized: true },
        timeoutMs: 5_000,
      });
      expect(tunnelEstablished).toBe(true);
      expect(JSON.parse(tunneledBody.toString("utf8"))).toEqual({ tunneled: "/daemon/manifest.json" });
    } finally {
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it("enforces idle-chunk stall timeout, total timeout, byte cap, and body.cancel() on injected fetchFn", async () => {
    const cancelOversize = vi.fn(async () => {});
    const oversizeFetch = vi.fn(async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ "content-length": "99999" }),
      body: { cancel: cancelOversize },
    })) as unknown as typeof fetch;

    await expect(fetchManagedSlotBytes({
      initialUrl: "http://127.0.0.1:45555/daemon/manifest.json",
      maxBytes: 100,
      allowLocal: true,
      fetchFn: oversizeFetch,
    })).rejects.toThrow(/byte cap/);
    expect(cancelOversize).toHaveBeenCalledOnce();

    // Trickling stream stalls past idleTimeoutMs -> TimeoutError & reader cancelled.
    const cancelStall = vi.fn(async () => {});
    const stallFetch = vi.fn(async () => ({
      status: 200,
      ok: true,
      headers: new Headers(),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        cancel: cancelStall,
      }),
    })) as unknown as typeof fetch;

    await expect(fetchManagedSlotBytes({
      initialUrl: "http://127.0.0.1:45555/daemon/stall.tar.gz",
      maxBytes: 1024,
      allowLocal: true,
      fetchFn: stallFetch,
      timeoutMs: 5_000,
      idleTimeoutMs: 60,
    })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(cancelStall).toHaveBeenCalled();

    // External stopSignal abort -> AbortError.
    const ac = new AbortController();
    const hangFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
    })) as unknown as typeof fetch;
    setTimeout(() => ac.abort(new Error("stopping")), 30);
    await expect(fetchManagedSlotBytes({
      initialUrl: "http://127.0.0.1:45555/daemon/hang",
      maxBytes: 1024,
      allowLocal: true,
      fetchFn: hangFetch,
      signal: ac.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("enforces release URL allowlist strictly", () => {
    expect(() => validateReleaseUrl("https://evil.example/daemon/manifest.json", false)).toThrow(/not allowlisted/);
    expect(() => validateReleaseUrl("https://user:pass@releases.alook.ai/daemon/manifest.json", false)).toThrow(/credentials/);
    expect(validateReleaseUrl("https://releases.alook.ai/daemon/manifest.json", false).hostname).toBe("releases.alook.ai");
    expect(validateReleaseUrl("https://objects.githubusercontent.com/x", false, true).hostname).toBe("objects.githubusercontent.com");
  });
});
