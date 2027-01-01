import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BoundedSocketReader, connectHardcodedTls } from "./email-protocol.js";

interface LocalCert {
  key: string;
  cert: string;
}

function generateCert(cn: string, san: string): LocalCert {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-proxy-cert-"));
  try {
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-keyout", keyPath, "-out", certPath, "-days", "1", "-nodes",
        "-subj", `/CN=${cn}`, "-addext", `subjectAltName=${san}`,
      ],
      { stdio: "ignore" },
    );
    return { key: fs.readFileSync(keyPath, "utf8"), cert: fs.readFileSync(certPath, "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function startTlsEchoServer(cert: LocalCert) {
  const seenServernames: string[] = [];
  const server = tls.createServer({ key: cert.key, cert: cert.cert }, (sock) => {
    seenServernames.push(typeof sock.servername === "string" ? sock.servername : "");
    sock.write("* OK Mock Gmail TLS\r\n");
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return { port, seenServernames, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function startHttpProxy(
  targetTlsPort: number,
  handler: (reqText: string, client: net.Socket, bridge: () => void) => void,
  tlsCert?: LocalCert,
) {
  const onSocket = (client: net.Socket) => {
    client.on("error", () => {});
    let raw = "";
    const onData = (chunk: Buffer) => {
      raw += chunk.toString("latin1");
      if (!raw.includes("\r\n\r\n")) return;
      client.removeListener("data", onData);
      const bridge = () => {
        const upstream = net.connect(targetTlsPort, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("error", () => client.destroy());
        client.on("close", () => upstream.destroy());
      };
      handler(raw, client, bridge);
    };
    client.on("data", onData);
  };
  const server = tlsCert
    ? tls.createServer({ key: tlsCert.key, cert: tlsCert.cert }, onSocket)
    : net.createServer(onSocket);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

interface Socks5ServerOpts {
  requireAuth?: { user: string; pass: string };
  replyAtyp?: 0x01 | 0x03 | 0x04;
  fragmentReplyOneByte?: boolean;
  overrideGreeting?: Buffer;
  overrideAuthReply?: Buffer;
  overrideConnectReply?: Buffer;
  hang?: boolean;
  closeEarly?: boolean;
}

async function startSocks5Proxy(targetTlsPort: number, opts: Socks5ServerOpts = {}) {
  const capturedHosts: string[] = [];
  const capturedPorts: number[] = [];
  const capturedCreds: Array<{ user: string; pass: string }> = [];

  const server = net.createServer((client) => {
    client.on("error", () => {});
    let buf = Buffer.alloc(0);
    let stage: "greet" | "auth" | "connect" | "done" = "greet";

    const pump = () => {
      if (opts.hang) return;
      if (opts.closeEarly) {
        client.end();
        return;
      }
      if (stage === "greet") {
        if (buf.length < 2) return;
        const nmethods = buf[1]!;
        if (buf.length < 2 + nmethods) return;
        const methods = [...buf.subarray(2, 2 + nmethods)];
        buf = buf.subarray(2 + nmethods);
        if (opts.overrideGreeting) {
          client.write(opts.overrideGreeting);
          return;
        }
        if (opts.requireAuth) {
          if (!methods.includes(0x02)) {
            client.write(Buffer.from([0x05, 0xff]));
            client.end();
            return;
          }
          client.write(Buffer.from([0x05, 0x02]));
          stage = "auth";
        } else {
          client.write(Buffer.from([0x05, 0x00]));
          stage = "connect";
        }
      }
      if (stage === "auth") {
        if (buf.length < 2) return;
        const ulen = buf[1]!;
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen]!;
        if (buf.length < 3 + ulen + plen) return;
        const user = buf.subarray(2, 2 + ulen).toString("utf8");
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
        buf = buf.subarray(3 + ulen + plen);
        capturedCreds.push({ user, pass });
        if (opts.overrideAuthReply) {
          client.write(opts.overrideAuthReply);
          return;
        }
        const ok = user === opts.requireAuth!.user && pass === opts.requireAuth!.pass;
        client.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
        if (!ok) {
          client.end();
          return;
        }
        stage = "connect";
      }
      if (stage === "connect") {
        if (buf.length < 5) return;
        const atyp = buf[3]!;
        if (atyp !== 0x03) {
          client.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const dlen = buf[4]!;
        if (buf.length < 5 + dlen + 2) return;
        const host = buf.subarray(5, 5 + dlen).toString("ascii");
        const port = buf.readUInt16BE(5 + dlen);
        buf = buf.subarray(5 + dlen + 2);
        capturedHosts.push(host);
        capturedPorts.push(port);
        stage = "done";
        client.pause();
        client.removeListener("data", onData);
        if (opts.overrideConnectReply) {
          client.write(opts.overrideConnectReply);
          client.resume();
          return;
        }
        const upstream = net.connect(targetTlsPort, "127.0.0.1", () => {
          const replyAtyp = opts.replyAtyp ?? 0x01;
          const bnd = replyAtyp === 0x03
            ? Buffer.concat([Buffer.from([0x03, 9]), Buffer.from("proxy.lan"), Buffer.from([0x1f, 0x90])])
            : replyAtyp === 0x04
              ? Buffer.concat([Buffer.from([0x04]), Buffer.alloc(16), Buffer.from([0x1f, 0x90])])
              : Buffer.from([0x01, 127, 0, 0, 1, 0x1f, 0x90]);
          const replyBuf = Buffer.concat([Buffer.from([0x05, 0x00, 0x00]), bnd]);
          const finishPipe = () => {
            if (buf.length > 0) upstream.write(buf);
            client.pipe(upstream);
            upstream.pipe(client);
          };
          if (opts.fragmentReplyOneByte) {
            let idx = 0;
            const writeNext = () => {
              if (client.destroyed) return;
              client.write(replyBuf.subarray(idx, idx + 1));
              idx += 1;
              if (idx < replyBuf.length) setTimeout(writeNext, 2);
              else finishPipe();
            };
            writeNext();
          } else {
            client.write(replyBuf);
            finishPipe();
          }
        });
        upstream.on("error", () => client.destroy());
        client.on("close", () => upstream.destroy());
      }
    };
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      pump();
    };
    client.on("data", onData);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port, capturedHosts, capturedPorts, capturedCreds,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe("Gmail IMAP/SMTP system proxy tunnel (HTTP CONNECT & SOCKS5)", () => {
  let gmailCert: LocalCert;
  let proxyCert: LocalCert;
  let tlsServer: Awaited<ReturnType<typeof startTlsEchoServer>>;

  beforeAll(async () => {
    gmailCert = generateCert("imap.gmail.com", "DNS:imap.gmail.com,DNS:smtp.gmail.com,IP:127.0.0.1");
    proxyCert = generateCert("127.0.0.1", "IP:127.0.0.1,DNS:localhost");
    tlsServer = await startTlsEchoServer(gmailCert);
  }, 30_000);

  afterAll(async () => {
    await tlsServer.close();
  });

  const IMAP_EP = { host: "imap.gmail.com", port: 993, rejectUnauthorized: true } as const;

  it("tunnels TLS over HTTP/HTTPS CONNECT proxies with Basic auth, SNI verification, and error handling", async () => {
    const seenRequests: string[] = [];
    const plainProxy = await startHttpProxy(tlsServer.port, (req, _client, bridge) => {
      seenRequests.push(req);
      bridge();
    });
    const httpsProxy = await startHttpProxy(tlsServer.port, (_req, _client, bridge) => bridge(), proxyCert);
    const errProxy = await startHttpProxy(tlsServer.port, (req, client) => {
      if (req.includes("Basic ")) client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      else client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
    const hugeHeaderProxy = await startHttpProxy(tlsServer.port, (_req, client) => {
      client.write(`HTTP/1.1 200 OK\r\nX-Pad: ${"A".repeat(17 * 1024)}\r\n\r\n`);
    });
    const floodProxy = await startHttpProxy(tlsServer.port, (_req, client) => {
      client.write("A".repeat(40 * 1024));
    });
    const coalescedProxy = await startHttpProxy(tlsServer.port, (_req, client) => {
      // Send HTTP 200 coalesced with non-TLS bytes to exercise leftover unshift before TLS upgrade
      client.write("HTTP/1.1 200 Connection Established\r\n\r\nNOT_TLS_BYTES");
    });
    const coalescedFinProxy = await startHttpProxy(tlsServer.port, (_req, client) => {
      // Coalesced trailer + immediate FIN must reject cleanly without ERR_STREAM_UNSHIFT_AFTER_END_EVENT
      client.write("HTTP/1.1 200 Connection Established\r\n\r\nTRAILER");
      client.end();
    });
    const http10Proxy = await startHttpProxy(tlsServer.port, (_req, client) => {
      const upstream = net.connect(tlsServer.port, "127.0.0.1", () => {
        client.write("HTTP/1.0 200 Connection established\r\n\r\n");
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
    });
    let abortOnHandshakeAc: AbortController | null = null;
    let abortHandshakeClosed = false;
    let resolveAbortHandshakeClosed!: () => void;
    const abortHandshakeClosedP = new Promise<void>((r) => {
      resolveAbortHandshakeClosed = r;
    });
    const abortOnHandshakeProxy = await startHttpProxy(tlsServer.port, (_req, client) => {
      client.once("close", () => {
        abortHandshakeClosed = true;
        resolveAbortHandshakeClosed();
      });
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n", () => {
        abortOnHandshakeAc?.abort();
      });
    });
    const badStatusProxy = await startHttpProxy(tlsServer.port, (_req, client) => {
      client.end("GARBAGE\r\n\r\n");
    });
    const closeProxy = await startHttpProxy(tlsServer.port, (_req, client) => client.destroy());
    const hangProxy = await startHttpProxy(tlsServer.port, () => { /* intentionally hang */ });

    try {
      // 1. Plain HTTP CONNECT + Basic Auth + strict rejectUnauthorized:true + SNI=imap.gmail.com
      const sock = await connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://alice%40corp:s3%3Acr3t@127.0.0.1:${plainProxy.port}` },
        ca: gmailCert.cert,
      });
      const reader = new BoundedSocketReader(sock, { label: "TEST", maxBufferBytes: 4096, maxLineBytes: 1024 });
      expect(await reader.readLine(2_000)).toBe("* OK Mock Gmail TLS");
      sock.destroy();
      expect(seenRequests[0]).toContain("CONNECT imap.gmail.com:993 HTTP/1.1\r\nHost: imap.gmail.com:993\r\n");
      const expectedAuth = Buffer.from("alice@corp:s3:cr3t", "utf8").toString("base64");
      expect(seenRequests[0]).toContain(`Proxy-Authorization: Basic ${expectedAuth}\r\n`);
      expect(tlsServer.seenServernames.at(-1)).toBe("imap.gmail.com");

      // 2. HTTPS proxy (TLS-over-TLS)
      const httpsSock = await connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `https://127.0.0.1:${httpsProxy.port}` },
        ca: gmailCert.cert,
        proxyCa: proxyCert.cert,
      });
      const httpsReader = new BoundedSocketReader(httpsSock, {
        label: "TEST", maxBufferBytes: 4096, maxLineBytes: 1024,
      });
      expect(await httpsReader.readLine(2_000)).toBe("* OK Mock Gmail TLS");
      httpsSock.destroy();

      // 2b. HTTP/1.0 200 Connection established proxy response
      const http10Sock = await connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${http10Proxy.port}` },
        ca: gmailCert.cert,
      });
      const http10Reader = new BoundedSocketReader(http10Sock, {
        label: "TEST", maxBufferBytes: 4096, maxLineBytes: 1024,
      });
      expect(await http10Reader.readLine(2_000)).toBe("* OK Mock Gmail TLS");
      http10Sock.destroy();

      // 3. Strict TLS verification is never bypassed through proxy (untrusted CA rejects)
      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${plainProxy.port}` },
      })).rejects.toThrow();

      // 4. Non-200 HTTP CONNECT rejects with proxy_error and NEVER leaks credentials or proxy host
      const err407 = await connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://secretuser:topsecretpw@127.0.0.1:${errProxy.port}` },
        ca: gmailCert.cert,
      }).catch((e) => e);
      expect(err407).toMatchObject({ code: "proxy_error" });
      expect(String(err407.message)).toContain("HTTP 407");
      expect(String(err407.message)).not.toContain("secretuser");
      expect(String(err407.message)).not.toContain("topsecretpw");
      expect(String(err407.message)).not.toContain("127.0.0.1");

      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${errProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error", message: expect.stringContaining("HTTP 403") });

      // 5. Oversized >16KiB header, flood >32KiB, coalesced leftover unshift, malformed status, close, timeout
      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${hugeHeaderProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error", message: expect.stringContaining("exceeded limit") });

      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${floodProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error", message: expect.stringContaining("exceeded limit") });

      const coalescedErr = await connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${coalescedProxy.port}` },
      }).catch((e) => e);
      // Must fail during TLS parsing of the unshifted bytes, NOT during proxy CONNECT or timeout
      expect((coalescedErr as { code?: string })?.code).not.toBe("proxy_error");
      expect((coalescedErr as { code?: string })?.code).not.toBe("timeout");

      const coalescedFinErr = await connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${coalescedFinProxy.port}` },
      }).catch((e) => e);
      expect(coalescedFinErr).toBeInstanceOf(Error);
      expect((coalescedFinErr as { code?: string })?.code).not.toBe("ERR_STREAM_UNSHIFT_AFTER_END_EVENT");

      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${badStatusProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error" });

      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${closeProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error" });

      await expect(connectHardcodedTls(IMAP_EP, 120, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${hangProxy.port}` },
      })).rejects.toMatchObject({ code: "timeout", message: expect.stringContaining("Proxy tunnel timeout") });

      // 6. AbortSignal cancels immediately (pre-aborted and in-flight)
      const preAc = new AbortController();
      preAc.abort();
      await expect(connectHardcodedTls(IMAP_EP, 5_000, { signal: preAc.signal }))
        .rejects.toMatchObject({ code: "ABORT_ERR" });

      const midAc = new AbortController();
      const midP = connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${hangProxy.port}` },
        signal: midAc.signal,
      });
      setTimeout(() => midAc.abort(), 30);
      await expect(midP).rejects.toMatchObject({ code: "ABORT_ERR" });

      abortOnHandshakeAc = new AbortController();
      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { HTTPS_PROXY: `http://127.0.0.1:${abortOnHandshakeProxy.port}` },
        signal: abortOnHandshakeAc.signal,
      })).rejects.toMatchObject({ code: "ABORT_ERR" });
      await abortHandshakeClosedP;
      expect(abortHandshakeClosed).toBe(true);
    } finally {
      await Promise.all([
        plainProxy.close(), httpsProxy.close(), errProxy.close(), hugeHeaderProxy.close(),
        floodProxy.close(), coalescedProxy.close(), coalescedFinProxy.close(), http10Proxy.close(),
        abortOnHandshakeProxy.close(), badStatusProxy.close(), closeProxy.close(), hangProxy.close(),
      ]);
    }
  });

  it("tunnels TLS over SOCKS5/SOCKS5H (no-auth, RFC 1929 auth, reply ATYPs) and handles failures", async () => {
    const noAuthV4 = await startSocks5Proxy(tlsServer.port, { replyAtyp: 0x01 });
    const noAuthDomain = await startSocks5Proxy(tlsServer.port, { replyAtyp: 0x03 });
    const noAuthV6 = await startSocks5Proxy(tlsServer.port, { replyAtyp: 0x04 });
    const fragmentedSocks = await startSocks5Proxy(tlsServer.port, { replyAtyp: 0x01, fragmentReplyOneByte: true });
    const authProxy = await startSocks5Proxy(tlsServer.port, { requireAuth: { user: "alice", pass: "s3cr3t" } });
    const badVerProxy = await startSocks5Proxy(tlsServer.port, { overrideGreeting: Buffer.from([0x04, 0x00]) });
    const forceAuthProxy = await startSocks5Proxy(tlsServer.port, { overrideGreeting: Buffer.from([0x05, 0x02]) });
    const rejectMethodProxy = await startSocks5Proxy(tlsServer.port, { overrideGreeting: Buffer.from([0x05, 0xff]) });
    const refusedConnectProxy = await startSocks5Proxy(tlsServer.port, {
      overrideConnectReply: Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
    });
    const badAtypProxy = await startSocks5Proxy(tlsServer.port, {
      overrideConnectReply: Buffer.from([0x05, 0x00, 0x00, 0x09, 0, 0, 0, 0, 0, 0]),
    });
    const coalescedSocksProxy = await startSocks5Proxy(tlsServer.port, {
      overrideConnectReply: Buffer.concat([
        Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x1f, 0x90]),
        Buffer.from("NOT_TLS_BYTES"),
      ]),
    });
    const hangSocks = await startSocks5Proxy(tlsServer.port, { hang: true });
    const closeSocks = await startSocks5Proxy(tlsServer.port, { closeEarly: true });

    try {
      // 1. No-auth SOCKS5 + ATYP 0x03 domain name resolution + IPv4/domain/IPv6 + 1-byte fragmented reply
      for (const proxy of [noAuthV4, noAuthDomain, noAuthV6, fragmentedSocks]) {
        const sock = await connectHardcodedTls(IMAP_EP, 5_000, {
          env: { ALL_PROXY: `socks5h://127.0.0.1:${proxy.port}` },
          ca: gmailCert.cert,
        });
        const r = new BoundedSocketReader(sock, { label: "S5", maxBufferBytes: 4096, maxLineBytes: 1024 });
        expect(await r.readLine(2_000)).toBe("* OK Mock Gmail TLS");
        sock.destroy();
        expect(proxy.capturedHosts).toEqual(["imap.gmail.com"]);
        expect(proxy.capturedPorts).toEqual([993]);
      }

      // 1b. socks:// scheme routes via SOCKS5h tunnel cleanly
      const bareSocksSock = await connectHardcodedTls(IMAP_EP, 5_000, {
        env: { ALL_PROXY: `socks://127.0.0.1:${noAuthV4.port}` },
        ca: gmailCert.cert,
      });
      const bsr = new BoundedSocketReader(bareSocksSock, { label: "S5B", maxBufferBytes: 4096, maxLineBytes: 1024 });
      expect(await bsr.readLine(2_000)).toBe("* OK Mock Gmail TLS");
      bareSocksSock.destroy();

      // 1c. SOCKS5 coalesced trailing bytes unshift cleanly into TLS parser (neither proxy_error nor timeout)
      const socksCoalescedErr = await connectHardcodedTls(IMAP_EP, 5_000, {
        env: { ALL_PROXY: `socks5h://127.0.0.1:${coalescedSocksProxy.port}` },
      }).catch((e) => e);
      expect((socksCoalescedErr as { code?: string })?.code).not.toBe("proxy_error");
      expect((socksCoalescedErr as { code?: string })?.code).not.toBe("timeout");

      // 2. RFC 1929 username/password auth success + wrong password failure without leaking credentials
      const authSock = await connectHardcodedTls(IMAP_EP, 5_000, {
        env: { ALL_PROXY: `socks5://alice:s3cr3t@127.0.0.1:${authProxy.port}` },
        ca: gmailCert.cert,
      });
      const ar = new BoundedSocketReader(authSock, { label: "S5A", maxBufferBytes: 4096, maxLineBytes: 1024 });
      expect(await ar.readLine(2_000)).toBe("* OK Mock Gmail TLS");
      authSock.destroy();
      expect(authProxy.capturedCreds).toEqual([{ user: "alice", pass: "s3cr3t" }]);

      const badPwErr = await connectHardcodedTls(IMAP_EP, 5_000, {
        env: { ALL_PROXY: `socks5h://alice:wrongpass@127.0.0.1:${authProxy.port}` },
      }).catch((e) => e);
      expect(badPwErr).toMatchObject({
        code: "proxy_error",
        message: expect.stringContaining("authentication failed"),
      });
      expect(String(badPwErr.message)).not.toContain("wrongpass");
      expect(String(badPwErr.message)).not.toContain("alice");

      // 3. Protocol error paths + oversized ASCII & UTF-8 creds + timeout + premature close
      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { ALL_PROXY: `socks5h://${"u".repeat(256)}:pw@127.0.0.1:${authProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error" });
      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        // cjk-fixture: 86 * 3 = 258 UTF-8 bytes exceeds RFC 1929 255-byte username limit
        env: { ALL_PROXY: `socks5h://${encodeURIComponent("中".repeat(86))}:pw@127.0.0.1:${authProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error", message: expect.stringContaining("protocol limit") });
      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { ALL_PROXY: `socks5h://127.0.0.1:${badVerProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error" });
      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { ALL_PROXY: `socks5h://127.0.0.1:${forceAuthProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error", message: expect.stringContaining("requires authentication") });
      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { ALL_PROXY: `socks5h://127.0.0.1:${rejectMethodProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error" });
      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { ALL_PROXY: `socks5h://127.0.0.1:${refusedConnectProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error", message: expect.stringContaining("0x05") });
      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { ALL_PROXY: `socks5h://127.0.0.1:${badAtypProxy.port}` },
      })).rejects.toMatchObject({ code: "proxy_error" });
      await expect(connectHardcodedTls(IMAP_EP, 120, {
        env: { ALL_PROXY: `socks5h://127.0.0.1:${hangSocks.port}` },
      })).rejects.toMatchObject({ code: "timeout", message: expect.stringContaining("Proxy tunnel timeout") });
      await expect(connectHardcodedTls(IMAP_EP, 5_000, {
        env: { ALL_PROXY: `socks5h://127.0.0.1:${closeSocks.port}` },
      })).rejects.toMatchObject({ code: "proxy_error" });
    } finally {
      await Promise.all([
        noAuthV4.close(), noAuthDomain.close(), noAuthV6.close(), fragmentedSocks.close(), authProxy.close(),
        badVerProxy.close(), forceAuthProxy.close(), rejectMethodProxy.close(),
        refusedConnectProxy.close(), badAtypProxy.close(), coalescedSocksProxy.close(),
        hangSocks.close(), closeSocks.close(),
      ]);
    }
  });

  it("bypasses proxy on NO_PROXY, fails on unreachable proxy, and enforces direct TLS timeout", async () => {
    // 1. NO_PROXY bypass connects directly to local TLS server without touching dead proxy
    let dialedDeadProxy = false;
    const canaryProxy = net.createServer((s) => {
      dialedDeadProxy = true;
      s.destroy();
    });
    await new Promise<void>((r) => canaryProxy.listen(0, "127.0.0.1", () => r()));
    const canaryPort = (canaryProxy.address() as net.AddressInfo).port;

    // 2. Direct TLS hang server for timeout verification
    const hangSockets = new Set<net.Socket>();
    const hangTls = net.createServer((s) => {
      hangSockets.add(s);
      s.on("close", () => hangSockets.delete(s));
      s.on("error", () => {});
      s.resume();
    });
    await new Promise<void>((r) => hangTls.listen(0, "127.0.0.1", () => r()));
    const hangPort = (hangTls.address() as net.AddressInfo).port;

    try {
      const directSock = await connectHardcodedTls(
        { host: "127.0.0.1", port: tlsServer.port, rejectUnauthorized: true },
        5_000,
        { env: { HTTPS_PROXY: `http://127.0.0.1:${canaryPort}` }, ca: gmailCert.cert },
      );
      directSock.destroy();
      expect(dialedDeadProxy).toBe(false);

      // Explicit NO_PROXY for a non-loopback domain bypasses canaryProxy completely (fails DNS, not proxy_error)
      const bypassedErr = await connectHardcodedTls(
        { host: "gmail.invalid", port: 993, rejectUnauthorized: true },
        2_000,
        { env: { HTTPS_PROXY: `http://127.0.0.1:${canaryPort}`, NO_PROXY: "*.invalid" } },
      ).catch((e) => e);
      expect((bypassedErr as { code?: string })?.code).not.toBe("proxy_error");
      expect(dialedDeadProxy).toBe(false);

      // Configured unreachable proxy fails with proxy_error (does not silently bypass)
      await expect(connectHardcodedTls(IMAP_EP, 2_000, {
        env: { HTTPS_PROXY: "http://127.0.0.1:1" },
      })).rejects.toMatchObject({ code: "proxy_error" });

      // Direct TLS timeout
      await expect(connectHardcodedTls(
        { host: "127.0.0.1", port: hangPort, rejectUnauthorized: false },
        120,
        { env: {} },
      )).rejects.toMatchObject({ code: "timeout", message: expect.stringContaining("TLS connect timeout") });

      // Endpoint validation guard
      await expect(connectHardcodedTls(
        { host: "bad\r\nhost", port: 993, rejectUnauthorized: true },
        500,
      )).rejects.toThrow(/Invalid TLS endpoint/);
    } finally {
      for (const s of hangSockets) s.destroy();
      await Promise.all([
        new Promise<void>((r) => canaryProxy.close(() => r())),
        new Promise<void>((r) => hangTls.close(() => r())),
      ]);
    }
  });
});
