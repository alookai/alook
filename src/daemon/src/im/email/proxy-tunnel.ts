import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { resolveSystemProxyUrl } from "../../daemon/system-proxy.js";

const MAX_PROXY_HEADER_BYTES = 16 * 1024;
const CTRL_OR_WS_RE = /[\s\x00-\x1f\x7f]/;
const HTTP_HEADER_END = Buffer.from("\r\n\r\n");

export interface HardcodedTlsEndpoint {
  host: string;
  port: number;
  rejectUnauthorized: boolean;
}

export interface ConnectTlsOptions {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  detectProxy?: () => Promise<Record<string, string>>;
  ca?: string | Buffer;
  proxyCa?: string | Buffer;
}

const stripBrackets = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
const safeDecode = (raw: string): string => {
  try { return decodeURIComponent(raw); } catch { return raw; }
};
const proxyError = (msg: string): Error & { code: "proxy_error" } =>
  Object.assign(new Error(msg), { code: "proxy_error" as const });
const timeoutError = (msg: string): Error & { code: "timeout" } =>
  Object.assign(new Error(msg), { code: "timeout" as const });
const abortError = (reason?: unknown): Error => {
  if (reason instanceof Error && (reason as { code?: unknown }).code === "timeout") return reason;
  const msg = reason instanceof Error && reason.message ? reason.message : "Connection aborted";
  return Object.assign(new Error(msg), { name: "AbortError", code: "ABORT_ERR" });
};

function safeDestroy(socket: Duplex | null | undefined): void {
  if (!socket) return;
  if (socket.listenerCount("error") === 0) socket.on("error", () => {});
  try { socket.destroy(); } catch { /* ignore */ }
}

function waitSocketReady<T extends net.Socket | tls.TLSSocket>(
  sock: T,
  readyEvent: "connect" | "secureConnect",
  signal: AbortSignal,
  mapError: (err: Error | null) => Error,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      safeDestroy(sock);
      reject(abortError(signal.reason));
      return;
    }
    let settled = false;
    const cleanup = () => {
      sock.removeListener(readyEvent, onReady);
      sock.removeListener("error", onError);
      sock.removeListener("close", onClose);
      signal.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      safeDestroy(sock);
      reject(err);
    };
    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(sock);
    };
    const onError = (err: Error) => fail(signal.aborted ? abortError(signal.reason) : mapError(err));
    const onClose = () => fail(signal.aborted ? abortError(signal.reason) : mapError(null));
    const onAbort = () => fail(abortError(signal.reason));
    sock.once(readyEvent, onReady);
    sock.once("error", onError);
    sock.once("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

class TunnelHandshakeReader {
  private buf: Buffer = Buffer.alloc(0);
  private failure: Error | null = null;
  private waiter: (() => void) | null = null;

  constructor(private readonly socket: net.Socket | tls.TLSSocket, private readonly signal: AbortSignal) {
    socket.on("data", this.onData);
    socket.once("error", this.onError);
    socket.once("close", this.onClose);
    socket.once("end", this.onClose);
    signal.addEventListener("abort", this.onAbort, { once: true });
  }

  private wake(): void {
    const fn = this.waiter;
    this.waiter = null;
    fn?.();
  }

  private failWith(err: Error): void {
    if (!this.failure) this.failure = err;
    this.wake();
  }

  private readonly onData = (chunk: Buffer | string) => {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "latin1");
    if (this.buf.length + part.length > MAX_PROXY_HEADER_BYTES * 2) {
      this.socket.pause();
      this.failWith(proxyError("Proxy response exceeded limit"));
      return;
    }
    this.buf = this.buf.length === 0 ? part : Buffer.concat([this.buf, part]);
    this.wake();
  };
  private readonly onError = () =>
    this.failWith(this.signal.aborted ? abortError(this.signal.reason) : proxyError("Proxy handshake failed"));
  private readonly onClose = () =>
    this.failWith(this.signal.aborted ? abortError(this.signal.reason) : proxyError("Proxy closed during handshake"));
  private readonly onAbort = () => this.failWith(abortError(this.signal.reason));

  private waitMore(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.signal.aborted) return Promise.reject(abortError(this.signal.reason));
    return new Promise<void>((resolve) => { this.waiter = resolve; });
  }

  async readExact(n: number): Promise<Buffer> {
    while (this.buf.length < n) await this.waitMore();
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  async readUntilHeaderEnd(): Promise<Buffer> {
    while (true) {
      const idx = this.buf.indexOf(HTTP_HEADER_END);
      if (idx !== -1) {
        if (idx + 4 > MAX_PROXY_HEADER_BYTES) throw proxyError("Proxy CONNECT response headers exceeded limit");
        const headers = this.buf.subarray(0, idx);
        this.buf = this.buf.subarray(idx + 4);
        return headers;
      }
      if (this.buf.length > MAX_PROXY_HEADER_BYTES) throw proxyError("Proxy CONNECT response headers exceeded limit");
      await this.waitMore();
    }
  }

  detach(unshiftLeftover: boolean): void {
    this.socket.removeListener("data", this.onData);
    this.socket.removeListener("error", this.onError);
    this.socket.removeListener("close", this.onClose);
    this.socket.removeListener("end", this.onClose);
    this.signal.removeEventListener("abort", this.onAbort);
    this.socket.pause();
    if (
      unshiftLeftover
      && this.buf.length > 0
      && !this.socket.readableEnded
      && !this.socket.destroyed
    ) {
      const leftover = this.buf;
      this.buf = Buffer.alloc(0);
      this.socket.unshift(leftover);
    }
  }
}

async function handshakeHttpConnect(
  socket: net.Socket | tls.TLSSocket,
  proxyUrl: URL,
  endpoint: HardcodedTlsEndpoint,
  signal: AbortSignal,
): Promise<void> {
  const reader = new TunnelHandshakeReader(socket, signal);
  let ok = false;
  try {
    const authority = net.isIPv6(endpoint.host)
      ? `[${endpoint.host}]:${endpoint.port}`
      : `${endpoint.host}:${endpoint.port}`;
    const auth = proxyUrl.username || proxyUrl.password
      ? `Basic ${Buffer.from(
          `${safeDecode(proxyUrl.username)}:${safeDecode(proxyUrl.password)}`,
          "utf8",
        ).toString("base64")}`
      : undefined;
    const req = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      ...(auth ? [`Proxy-Authorization: ${auth}`] : []),
      "",
      "",
    ];
    socket.write(req.join("\r\n"));
    const headerText = (await reader.readUntilHeaderEnd()).toString("latin1");
    const m = /^HTTP\/1\.[01]\s+(\d{3})(?:\s|$)/i.exec(headerText.split("\r\n", 1)[0] ?? "");
    const statusCode = m ? Number.parseInt(m[1]!, 10) : 0;
    if (statusCode !== 200) {
      throw proxyError(statusCode ? `Proxy CONNECT failed (HTTP ${statusCode})` : "Invalid proxy CONNECT response");
    }
    ok = true;
  } finally {
    reader.detach(ok);
  }
}

async function handshakeSocks5(
  socket: net.Socket,
  proxyUrl: URL,
  endpoint: HardcodedTlsEndpoint,
  signal: AbortSignal,
): Promise<void> {
  const reader = new TunnelHandshakeReader(socket, signal);
  let ok = false;
  try {
    const hasAuth = Boolean(proxyUrl.username || proxyUrl.password);
    const userBuf = hasAuth ? Buffer.from(safeDecode(proxyUrl.username), "utf8") : Buffer.alloc(0);
    const passBuf = hasAuth ? Buffer.from(safeDecode(proxyUrl.password), "utf8") : Buffer.alloc(0);
    if (userBuf.length > 255 || passBuf.length > 255) throw proxyError("SOCKS5 credentials exceed protocol limit");
    socket.write(Buffer.from(hasAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));

    const [ver, method] = await reader.readExact(2);
    if (ver !== 0x05) throw proxyError("Invalid SOCKS5 greeting response");
    if (method === 0x02) {
      if (!hasAuth) throw proxyError("SOCKS5 proxy requires authentication");
      socket.write(Buffer.concat([
        Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf,
      ]));
      const [authVer, authStatus] = await reader.readExact(2);
      if (authVer !== 0x01 || authStatus !== 0x00) throw proxyError("SOCKS5 proxy authentication failed");
    } else if (method !== 0x00) {
      throw proxyError("SOCKS5 proxy rejected authentication methods");
    }

    // Use ATYP 0x03 (domain name) so DNS resolves at the proxy instead of locally.
    const hostBuf = Buffer.from(endpoint.host, "ascii");
    if (hostBuf.length === 0 || hostBuf.length > 255) throw proxyError("Invalid target hostname for SOCKS5");
    socket.write(Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
      hostBuf,
      Buffer.from([(endpoint.port >> 8) & 0xff, endpoint.port & 0xff]),
    ]));

    const [rVer, rep, , atyp] = await reader.readExact(4);
    if (rVer !== 0x05) throw proxyError("Invalid SOCKS5 connect response");
    if (rep !== 0x00) throw proxyError(`SOCKS5 CONNECT failed (0x${rep!.toString(16).padStart(2, "0")})`);
    if (atyp === 0x01) {
      await reader.readExact(6);
    } else if (atyp === 0x03) {
      const [dLen] = await reader.readExact(1);
      await reader.readExact(dLen! + 2);
    } else if (atyp === 0x04) {
      await reader.readExact(18);
    } else {
      throw proxyError("Invalid SOCKS5 reply address type");
    }
    ok = true;
  } finally {
    reader.detach(ok);
  }
}

function upgradeToTls(
  underlying: net.Socket | tls.TLSSocket | null,
  endpoint: HardcodedTlsEndpoint,
  signal: AbortSignal,
  ca?: string | Buffer,
): Promise<tls.TLSSocket> {
  if (signal.aborted) return Promise.reject(abortError(signal.reason));
  const tlsSock = tls.connect({
    ...(underlying ? { socket: underlying } : { host: endpoint.host, port: endpoint.port }),
    servername: net.isIP(endpoint.host) ? undefined : endpoint.host,
    rejectUnauthorized: endpoint.rejectUnauthorized,
    minVersion: "TLSv1.2",
    ...(ca ? { ca } : {}),
  });
  return waitSocketReady(tlsSock, "secureConnect", signal, (err) =>
    err ?? new Error(`TLS connection closed (${endpoint.host}:${endpoint.port})`),
  );
}

export async function connectTlsWithSystemProxy(
  endpoint: HardcodedTlsEndpoint,
  timeoutMs: number,
  options?: ConnectTlsOptions,
): Promise<Duplex> {
  const validPort = Number.isInteger(endpoint.port) && endpoint.port >= 1 && endpoint.port <= 65_535;
  if (!endpoint.host || CTRL_OR_WS_RE.test(endpoint.host) || !validPort) throw new Error("Invalid TLS endpoint");
  if (options?.signal?.aborted) throw abortError(options.signal.reason);

  const ac = new AbortController();
  let phase: "direct" | "proxy" = "direct";
  const onParentAbort = () => ac.abort(abortError(options?.signal?.reason));
  options?.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    const label = phase === "proxy" ? "Proxy tunnel timeout" : "TLS connect timeout";
    ac.abort(timeoutError(`${label} (${endpoint.host}:${endpoint.port})`));
  }, Math.max(1, Math.floor(timeoutMs)));
  timer.unref?.();

  let proxySocket: net.Socket | tls.TLSSocket | null = null;
  try {
    const proxyUrl = await resolveSystemProxyUrl(
      { host: endpoint.host, port: endpoint.port },
      { env: options?.env, platform: options?.platform, signal: ac.signal, detect: options?.detectProxy },
    );
    if (ac.signal.aborted) throw abortError(ac.signal.reason);
    if (!proxyUrl) return await upgradeToTls(null, endpoint, ac.signal, options?.ca);

    phase = "proxy";
    const proxyHost = stripBrackets(proxyUrl.hostname);
    const isHttps = proxyUrl.protocol === "https:";
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : isHttps ? 443 : proxyUrl.protocol === "http:" ? 80 : 1080;
    const raw = isHttps
      ? tls.connect({
          host: proxyHost, port: proxyPort, servername: net.isIP(proxyHost) ? undefined : proxyHost,
          rejectUnauthorized: true, minVersion: "TLSv1.2", ...(options?.proxyCa ? { ca: options.proxyCa } : {}),
        })
      : net.connect({ host: proxyHost, port: proxyPort });
    proxySocket = await waitSocketReady(raw, isHttps ? "secureConnect" : "connect", ac.signal, (err) =>
      proxyError(err ? "Proxy connection failed" : "Proxy connection closed"),
    );
    const guardProxyError = () => {};
    proxySocket.on("error", guardProxyError);
    if (ac.signal.aborted) throw abortError(ac.signal.reason);
    if (proxyUrl.protocol === "http:" || proxyUrl.protocol === "https:") {
      await handshakeHttpConnect(proxySocket, proxyUrl, endpoint, ac.signal);
    } else {
      await handshakeSocks5(proxySocket as net.Socket, proxyUrl, endpoint, ac.signal);
    }
    const tlsSocket = await upgradeToTls(proxySocket, endpoint, ac.signal, options?.ca);
    proxySocket.removeListener("error", guardProxyError);
    proxySocket = null;
    return tlsSocket;
  } catch (err) {
    safeDestroy(proxySocket);
    throw err;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onParentAbort);
  }
}
