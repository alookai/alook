import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import { detectSystemProxy, hasExplicitProxyEnv } from "../daemon/system-proxy.js";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
export const DEFAULT_MANAGED_TOTAL_TIMEOUT_MS = 120_000;
export const DEFAULT_MANAGED_IDLE_TIMEOUT_MS = 30_000;
const MAX_REDIRECT_HOPS = 2;

export function validateReleaseUrl(rawUrl: string, allowLocal: boolean, isRedirect = false): URL {
  const u = new URL(rawUrl);
  const host = u.hostname.toLowerCase();
  if (u.username || u.password) throw new Error("release URL must not embed credentials");
  if (allowLocal && u.protocol === "http:" && LOCAL_HOSTS.has(host)) return u;
  if (u.protocol !== "https:") throw new Error(`release URL must use HTTPS: ${rawUrl}`);
  if (
    (host === "releases.alook.ai" && u.pathname.startsWith("/daemon/"))
    || (host === "github.com" && u.pathname.startsWith("/alookai/alook/releases/download/daemon-v"))
  ) return u;
  if (isRedirect && (host === "release-assets.githubusercontent.com" || host === "objects.githubusercontent.com")) return u;
  throw new Error(`release URL not allowlisted: ${rawUrl}`);
}

const timeoutErr = (msg: string): Error => Object.assign(new Error(msg), { name: "TimeoutError", code: "ETIMEDOUT" });
const abortErr = (reason?: unknown): Error => {
  if (reason instanceof Error && (reason.name === "AbortError" || reason.name === "TimeoutError")) return reason;
  const msg = reason instanceof Error ? reason.message : typeof reason === "string" && reason ? reason : "request aborted";
  return Object.assign(new Error(msg), { name: "AbortError", code: "ABORT_ERR" });
};
const stripBrackets = (h: string): string => (h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h);
const effectivePort = (u: URL): number => (u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80);
const readEnvCI = (env: NodeJS.ProcessEnv, upper: string): string | undefined =>
  Object.entries(env).find(([k, v]) => k.toUpperCase() === upper && v?.trim())?.[1]?.trim();

export function shouldBypassProxy(url: URL, noProxyRaw?: string): boolean {
  const host = stripBrackets(url.hostname.toLowerCase());
  if (host === "localhost" || host === "::1" || (net.isIPv4(host) && host.startsWith("127."))) return true;
  if (!noProxyRaw) return false;
  const port = effectivePort(url);
  return noProxyRaw.split(",").some((rawEntry) => {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry || entry === "<local>") return false;
    if (entry === "*") return true;
    const m = entry.startsWith("[") ? /^(\[[^\]]+\])(?::(\d+))?$/.exec(entry) : /^([^:]+)(?::(\d+))?$/.exec(entry);
    if (!m || (m[2] && Number(m[2]) !== port)) return false;
    const norm = stripBrackets(m[1]!).replace(/^\*\./, "").replace(/^\./, "");
    return Boolean(norm && (host === norm || (net.isIP(host) === 0 && host.endsWith(`.${norm}`))));
  });
}

function parseHttpProxyUrl(raw: string | undefined): URL | null {
  if (!raw?.trim()) return null;
  try {
    const u = new URL(raw.trim());
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname ? u : null;
  } catch {
    return null;
  }
}

export interface ManagedProxyConfig { httpProxy?: string; httpsProxy?: string; noProxy?: string }
type DetectProxyFn = (platform: NodeJS.Platform, opts: { signal?: AbortSignal }) => Record<string, string> | Promise<Record<string, string>>;
type TlsTestOptions = Pick<tls.ConnectionOptions, "ca" | "rejectUnauthorized">;
interface SingleHopResult { status: number; location: string | null; body: Buffer }

export async function resolveManagedProxyConfig(options: {
  env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; signal?: AbortSignal; detectProxy?: DetectProxyFn;
}): Promise<ManagedProxyConfig> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  let detected: Record<string, string> = {};
  const canProbe = options.detectProxy !== undefined
    || (process.env.NODE_ENV !== "test" && (platform === "darwin" || platform === "win32"));
  if (!hasExplicitProxyEnv(env) && !options.signal?.aborted && canProbe) {
    try {
      detected = await (options.detectProxy
        ? options.detectProxy(platform, { signal: options.signal })
        : detectSystemProxy(platform, { signal: options.signal }));
    } catch {
      detected = {};
    }
  }
  const httpProxy = readEnvCI(env, "HTTP_PROXY") ?? detected.HTTP_PROXY;
  const httpsProxy = readEnvCI(env, "HTTPS_PROXY") ?? detected.HTTPS_PROXY ?? httpProxy;
  const noProxy = [readEnvCI(env, "NO_PROXY"), detected.NO_PROXY].filter(Boolean).join(",") || undefined;
  return { httpProxy, httpsProxy, noProxy };
}

function proxyAuthHeader(u: URL): string | undefined {
  if (!u.username && !u.password) return undefined;
  let pair = `${u.username}:${u.password}`;
  try {
    pair = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
  } catch { /* raw credentials fallback */ }
  return `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
}

function withAbortAndTimer(signal: AbortSignal, timeoutMs: number, onAbort: () => void, onTimeout: () => void) {
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(onTimeout, Math.max(1, timeoutMs));
    timer.unref?.();
  };
  const clear = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); };
  if (signal.aborted) {
    queueMicrotask(onAbort);
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
    arm();
  }
  return { arm, clear };
}

function openConnectTunnel(proxyUrl: URL, target: URL, signal: AbortSignal, idleTimeoutMs: number, tlsOptions?: TlsTestOptions): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortErr(signal.reason));
    const authority = `${target.hostname}:${effectivePort(target)}`;
    const auth = proxyAuthHeader(proxyUrl);
    const req = (proxyUrl.protocol === "https:" ? https : http).request({
      protocol: proxyUrl.protocol, hostname: stripBrackets(proxyUrl.hostname), port: effectivePort(proxyUrl),
      method: "CONNECT", path: authority, agent: false,
      headers: { Host: authority, ...(auth ? { "Proxy-Authorization": auth } : {}) },
      ...(proxyUrl.protocol === "https:" ? { rejectUnauthorized: true } : {}),
    });
    let settled = false;
    let tlsSocket: tls.TLSSocket | undefined;
    const finish = (err?: Error, sock?: tls.TLSSocket) => {
      if (settled) return;
      settled = true;
      guard.clear();
      if (err) { req.destroy(); tlsSocket?.destroy(); reject(err); } else resolve(sock!);
    };
    const guard = withAbortAndTimer(signal, idleTimeoutMs, () => finish(abortErr(signal.reason)), () => finish(timeoutErr(`proxy CONNECT timed out after ${idleTimeoutMs}ms`)));
    req.once("connect", (res, socket, head) => {
      if (settled) { socket.destroy(); return; }
      if (res.statusCode !== 200) { socket.destroy(); return finish(new Error(`HTTP ${res.statusCode ?? 0} from proxy CONNECT`)); }
      if (head.length > 0) socket.unshift(head);
      const servername = stripBrackets(target.hostname);
      tlsSocket = tls.connect({
        socket,
        servername: net.isIP(servername) ? undefined : servername,
        rejectUnauthorized: tlsOptions?.rejectUnauthorized ?? true,
        ...(tlsOptions?.ca ? { ca: tlsOptions.ca } : {}),
      });
      tlsSocket.once("close", () => finish(new Error("proxy TLS socket closed before handshake")));
      tlsSocket.once("secureConnect", () => finish(undefined, tlsSocket));
      tlsSocket.once("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    });
    req.once("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    req.end();
  });
}

function executeNodeRequest(req: http.ClientRequest, maxBytes: number, idleTimeoutMs: number, signal: AbortSignal, extraSocket?: tls.TLSSocket): Promise<SingleHopResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes: http.IncomingMessage | undefined;
    const dropRes = (res?: http.IncomingMessage) => { res?.on("error", () => {}); res?.destroy(); };
    const finish = (err?: Error, value?: SingleHopResult) => {
      if (settled) return;
      settled = true;
      guard.clear();
      extraSocket?.destroy();
      if (err) { dropRes(activeRes); req.destroy(); reject(err); } else resolve(value!);
    };
    const guard = withAbortAndTimer(signal, idleTimeoutMs, () => finish(abortErr(signal.reason)), () => finish(timeoutErr(`download stalled for ${idleTimeoutMs}ms`)));
    if (signal.aborted) { finish(abortErr(signal.reason)); return; }
    req.once("response", (res) => {
      if (settled) { dropRes(res); extraSocket?.destroy(); return; }
      activeRes = res;
      const status = res.statusCode ?? 0;
      const loc = typeof res.headers.location === "string" ? res.headers.location : (res.headers.location?.[0] ?? null);
      if (status < 200 || status >= 300) {
        dropRes(res);
        req.destroy();
        return finish(undefined, { status, location: status >= 300 && status < 400 ? loc : null, body: Buffer.alloc(0) });
      }
      const contentLen = Number(res.headers["content-length"] ?? "0");
      if (Number.isFinite(contentLen) && contentLen > maxBytes) return finish(new Error("download exceeds byte cap"));
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer | Uint8Array) => {
        if (settled) return;
        guard.arm();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if ((total += buf.length) > maxBytes) return finish(new Error("download exceeds byte cap"));
        chunks.push(buf);
      });
      res.once("end", () => finish(undefined, { status, location: null, body: Buffer.concat(chunks, total) }));
      res.once("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
      res.once("aborted", () => finish(abortErr(signal.reason ?? "response aborted")));
    });
    req.once("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    req.end();
  });
}

async function fetchHopNative(target: URL, proxyUrl: URL | null, maxBytes: number, idleTimeoutMs: number, signal: AbortSignal, tlsOptions?: TlsTestOptions): Promise<SingleHopResult> {
  if (proxyUrl && target.protocol === "https:") {
    const tlsSocket = await openConnectTunnel(proxyUrl, target, signal, idleTimeoutMs, tlsOptions);
    // Omit `agent` when passing `createConnection`: Node 22 ignores `createConnection` if `agent: false` is set.
    return executeNodeRequest(https.request({
      hostname: stripBrackets(target.hostname), port: effectivePort(target), method: "GET",
      path: `${target.pathname}${target.search}`, headers: { Host: target.host, "User-Agent": "alook-daemon" },
      createConnection: () => tlsSocket,
    }), maxBytes, idleTimeoutMs, signal, tlsSocket);
  }
  const reqProto = proxyUrl ? proxyUrl.protocol : target.protocol;
  const auth = proxyUrl ? proxyAuthHeader(proxyUrl) : undefined;
  return executeNodeRequest((reqProto === "https:" ? https : http).request({
    protocol: reqProto, hostname: stripBrackets(proxyUrl ? proxyUrl.hostname : target.hostname),
    port: effectivePort(proxyUrl ?? target), method: "GET", agent: false,
    path: proxyUrl ? target.toString() : `${target.pathname}${target.search}`,
    headers: { Host: target.host, "User-Agent": "alook-daemon", ...(auth ? { "Proxy-Authorization": auth } : {}) },
    ...(reqProto === "https:" ? { rejectUnauthorized: tlsOptions?.rejectUnauthorized ?? true, ...(tlsOptions?.ca ? { ca: tlsOptions.ca } : {}) } : {}),
  }), maxBytes, idleTimeoutMs, signal);
}

async function fetchHopInjected(target: URL, maxBytes: number, fetchFn: typeof fetch, signal: AbortSignal, idleTimeoutMs: number): Promise<SingleHopResult> {
  const r = await fetchFn(target.toString(), { redirect: "manual", signal });
  if (r.status < 200 || r.status >= 300) {
    await r.body?.cancel().catch(() => {});
    return { status: r.status, location: r.status >= 300 && r.status < 400 ? r.headers.get("location") : null, body: Buffer.alloc(0) };
  }
  if (Number(r.headers.get("content-length") ?? "0") > maxBytes) { await r.body?.cancel().catch(() => {}); throw new Error("download exceeds byte cap"); }
  if (!r.body) {
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > maxBytes) throw new Error("download exceeds byte cap");
    return { status: r.status, location: null, body: buf };
  }
  const reader = r.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) throw abortErr(signal.reason);
      let guard: ReturnType<typeof withAbortAndTimer> | undefined;
      const readResult = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          guard = withAbortAndTimer(signal, idleTimeoutMs, () => reject(abortErr(signal.reason)), () => reject(timeoutErr(`download stalled for ${idleTimeoutMs}ms`)));
        }),
      ]).finally(() => guard?.clear());
      if (readResult.done) break;
      const buf = Buffer.from(readResult.value);
      if ((total += buf.length) > maxBytes) throw new Error("download exceeds byte cap");
      chunks.push(buf);
    }
    return { status: r.status, location: null, body: Buffer.concat(chunks, total) };
  } catch (err) {
    await reader.cancel().catch(() => {});
    await r.body.cancel().catch(() => {});
    throw err;
  }
}

export async function fetchManagedSlotBytes(options: {
  initialUrl: string; maxBytes: number; allowLocal: boolean; fetchFn?: typeof fetch; proxyConfig?: ManagedProxyConfig;
  env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; signal?: AbortSignal; timeoutMs?: number; idleTimeoutMs?: number;
  detectProxy?: DetectProxyFn; tlsOptions?: TlsTestOptions;
}): Promise<Buffer> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MANAGED_TOTAL_TIMEOUT_MS;
  const idleTimeoutMs = Math.min(options.idleTimeoutMs ?? DEFAULT_MANAGED_IDLE_TIMEOUT_MS, timeoutMs);
  const controller = new AbortController();
  const guard = withAbortAndTimer(
    options.signal ?? new AbortController().signal,
    timeoutMs,
    () => controller.abort(abortErr(options.signal?.reason)),
    () => controller.abort(timeoutErr(`download timed out after ${timeoutMs}ms`)),
  );
  try {
    const proxyConfig = options.fetchFn ? undefined : (options.proxyConfig ?? await resolveManagedProxyConfig({
      env: options.env, platform: options.platform, signal: controller.signal, detectProxy: options.detectProxy,
    }));
    let current = validateReleaseUrl(options.initialUrl, options.allowLocal);
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      if (controller.signal.aborted) throw abortErr(controller.signal.reason);
      const res = options.fetchFn
        ? await fetchHopInjected(current, options.maxBytes, options.fetchFn, controller.signal, idleTimeoutMs)
        : await fetchHopNative(
            current,
            shouldBypassProxy(current, proxyConfig!.noProxy) ? null : parseHttpProxyUrl(current.protocol === "https:" ? (proxyConfig!.httpsProxy ?? proxyConfig!.httpProxy) : proxyConfig!.httpProxy),
            options.maxBytes, idleTimeoutMs, controller.signal, options.tlsOptions,
          );
      if (res.status >= 300 && res.status < 400) {
        const loc = hop < MAX_REDIRECT_HOPS ? res.location : null;
        if (!loc) throw new Error(`invalid redirect fetching ${options.initialUrl}`);
        current = validateReleaseUrl(new URL(loc, current).toString(), options.allowLocal, true);
        continue;
      }
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status} fetching ${current.toString()}`);
      return res.body;
    }
    throw new Error("redirect loop exhausted");
  } finally {
    guard.clear();
  }
}
