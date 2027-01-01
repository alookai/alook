import { execFile } from "node:child_process";
import { isIP, isIPv4, isIPv6 } from "node:net";
import { promisify } from "node:util";
import { sanitizeChildEnv } from "@alook/shared/child-env";

const execFileAsync = promisify(execFile);
const WINDOWS_INET_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const ALLOWED_PROXY_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);
const SOCKS_SCHEMES = ["socks", "socks5", "socks5h", "socks4"] as const;
const CTRL_OR_WS_RE = /[\s\x00-\x1f\x7f]/;
const SYSTEM_PROXY_CACHE_TTL_MS = 10_000;
const proxyCache = new Map<NodeJS.Platform, { value: Record<string, string>; expiresAt: number }>();
const inFlightDetects = new Map<NodeJS.Platform, Promise<Record<string, string>>>();

type ExecCommandFn = (file: string, args: readonly string[], options: {
  encoding: "utf8"; timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; windowsHide?: boolean; signal?: AbortSignal;
}) => Promise<{ stdout: string }>;

function formatHostPort(hostRaw: string | undefined, portRaw: string | undefined): string | null {
  const host = hostRaw?.trim() ?? "";
  const port = /^\d+$/.test(portRaw?.trim() ?? "") ? Number(portRaw!.trim()) : 0;
  if (!host || port < 1 || port > 65_535 || CTRL_OR_WS_RE.test(host)) return null;
  if (host.startsWith("[") && host.endsWith("]")) return isIPv6(host.slice(1, -1)) ? `${host}:${port}` : null;
  if (host.includes(":")) return isIPv6(host) ? `[${host}]:${port}` : null;
  return /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(host) && !host.includes("..") ? `${host}:${port}` : null;
}

function parseEndpoint(raw: string, allowed: readonly string[]): { scheme: string | null; hostPort: string } | null {
  const value = raw.trim().replace(/\/$/, "");
  if (!value || CTRL_OR_WS_RE.test(value)) return null;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.+)$/.exec(value);
  const scheme = m ? m[1]!.toLowerCase() : null;
  if (scheme && !allowed.includes(scheme)) return null;
  const addr = m ? m[2]! : value;
  const split = addr.startsWith("[") ? /^(\[[^\]]+\]):(\d+)$/.exec(addr) : /^([^:]+):(\d+)$/.exec(addr);
  const hostPort = split ? formatHostPort(split[1], split[2]) : null;
  return hostPort ? { scheme, hostPort } : null;
}

function buildNoProxy(rawEntries: readonly string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...rawEntries, "127.0.0.1", "localhost", "::1"]) {
    const entry = raw.trim();
    const key = entry.toLowerCase();
    if (!entry || key === "<local>" || entry.includes(",") || CTRL_OR_WS_RE.test(entry) || seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out.join(",");
}

export function mergeNoProxyEnv(...rawLists: readonly (string | undefined)[]): string {
  return buildNoProxy(rawLists.flatMap((raw) => (raw ? raw.split(",") : [])));
}

const stripHostBrackets = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

const stripTrailingDot = (value: string): string =>
  isIP(value) === 0 && value.endsWith(".") ? value.slice(0, -1) : value;

export function matchesNoProxy(hostname: string, port: number, noProxyRaw?: string): boolean {
  const host = stripTrailingDot(stripHostBrackets(hostname.trim().toLowerCase()));
  if (host === "localhost" || host === "::1" || (isIPv4(host) && host.startsWith("127."))) return true;
  if (!noProxyRaw) return false;
  return noProxyRaw.split(",").some((rawEntry) => {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry || entry === "<local>") return false;
    if (entry === "*") return true;
    if (isIPv6(entry)) return host === entry;
    const m = entry.startsWith("[")
      ? /^(\[[^\]]+\])(?::(\d+))?$/.exec(entry)
      : /^([^:]+)(?::(\d+))?$/.exec(entry);
    if (!m || (m[2] && Number(m[2]) !== port)) return false;
    const norm = stripTrailingDot(stripHostBrackets(m[1]!).replace(/^\*\./, "").replace(/^\./, ""));
    return Boolean(norm && (host === norm || (isIP(host) === 0 && host.endsWith(`.${norm}`))));
  });
}

export function parseMacScutilProxy(output: string): Record<string, string> {
  const fields = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  let skipDepth = 0;
  let sawRoot = false;
  for (const line of output.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (skipDepth > 0) { skipDepth += t.endsWith("{") ? 1 : t === "}" ? -1 : 0; continue; }
    if (inExceptions) {
      if (t === "}") inExceptions = false;
      else { const item = /^\d+\s*:\s*(.+)$/.exec(t); if (item) exceptions.push(item[1]!); }
      continue;
    }
    if (!sawRoot && /^<dictionary>\s*\{$/.test(t)) sawRoot = true;
    else if (/^ExceptionsList\s*:\s*<array>\s*\{$/.test(t)) inExceptions = true;
    else if (t.endsWith("{")) skipDepth += 1;
    else if (t !== "}") { const kv = /^([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(t); if (kv) fields.set(kv[1]!, kv[2]!.trim()); }
  }
  const pick = (en: string, h: string, p: string) => (fields.get(en) === "1" ? formatHostPort(fields.get(h), fields.get(p)) : null);
  const http = pick("HTTPEnable", "HTTPProxy", "HTTPPort");
  const https = pick("HTTPSEnable", "HTTPSProxy", "HTTPSPort");
  const socks = !http && !https ? pick("SOCKSEnable", "SOCKSProxy", "SOCKSPort") : null;
  const out: Record<string, string> = {};
  if (http) out.HTTP_PROXY = `http://${http}`;
  if (https) out.HTTPS_PROXY = `http://${https}`;
  if (socks) out.ALL_PROXY = `socks5h://${socks}`;
  return Object.keys(out).length ? { ...out, NO_PROXY: buildNoProxy(exceptions) } : {};
}

const socksUrl = (ep: { scheme: string | null; hostPort: string }) =>
  `${ep.scheme === "socks4" ? "socks4" : "socks5h"}://${ep.hostPort}`;

export function parseWindowsRegProxy(output: string): Record<string, string> {
  const fields = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_.-]+)\s+REG_[A-Z0-9_]+\s*(.*?)\s*$/.exec(line);
    if (m) fields.set(m[1]!.toLowerCase(), m[2]!);
  }
  const en = fields.get("proxyenable")?.trim() ?? "";
  const srv = fields.get("proxyserver")?.trim() ?? "";
  if (!(en === "1" || (/^0x[0-9a-f]+$/i.test(en) && Number.parseInt(en, 16) === 1)) || !srv) return {};

  const out: Record<string, string> = {};
  if (srv.includes("=")) {
    let socks: string | null = null;
    for (const seg of srv.split(";")) {
      const eq = seg.indexOf("=");
      if (eq <= 0) continue;
      const proto = seg.slice(0, eq).trim().toLowerCase();
      const allowed = proto === "http" ? ["http"] : proto === "https" ? ["http", "https"] : proto === "socks" ? SOCKS_SCHEMES : null;
      const ep = allowed ? parseEndpoint(seg.slice(eq + 1), allowed) : null;
      if (!ep) continue;
      if (proto === "http") out.HTTP_PROXY = `http://${ep.hostPort}`;
      else if (proto === "https") out.HTTPS_PROXY = `${ep.scheme === "https" ? "https" : "http"}://${ep.hostPort}`;
      else socks = socksUrl(ep);
    }
    if (!out.HTTP_PROXY && !out.HTTPS_PROXY && socks) out.ALL_PROXY = socks;
  } else {
    const ep = parseEndpoint(srv, ["http", "https", ...SOCKS_SCHEMES]);
    if (ep?.scheme?.startsWith("socks")) out.ALL_PROXY = socksUrl(ep);
    else if (ep) out.HTTP_PROXY = out.HTTPS_PROXY = `${ep.scheme ?? "http"}://${ep.hostPort}`;
  }
  return Object.keys(out).length ? { ...out, NO_PROXY: buildNoProxy((fields.get("proxyoverride") ?? "").split(/[;,]/)) } : {};
}

export async function detectSystemProxy(
  platform: NodeJS.Platform = process.platform,
  options: { signal?: AbortSignal; execCommand?: ExecCommandFn; useCache?: boolean; now?: () => number } = {},
): Promise<Record<string, string>> {
  if (options.signal?.aborted || (platform !== "darwin" && platform !== "win32")) return {};
  const cacheable = !options.signal && (options.useCache ?? !options.execCommand);
  const now = options.now ?? (() => Date.now());
  if (cacheable) {
    const cached = proxyCache.get(platform);
    if (cached && cached.expiresAt > now()) return { ...cached.value };
    const inFlight = inFlightDetects.get(platform);
    if (inFlight) return { ...(await inFlight) };
  }
  const [file, args, parse] = platform === "darwin"
    ? (["/usr/sbin/scutil", ["--proxy"], parseMacScutilProxy] as const)
    : (["reg", ["query", WINDOWS_INET_KEY], parseWindowsRegProxy] as const);
  const opts = {
    encoding: "utf8" as const, timeout: 2_000, maxBuffer: 64 * 1024,
    windowsHide: platform === "win32",
    ...(options.signal ? { signal: options.signal } : {}),
    env: sanitizeChildEnv(process.env),
  };
  const run = (async (): Promise<Record<string, string>> => {
    try {
      const { stdout } = await (options.execCommand ? options.execCommand(file, args, opts) : execFileAsync(file, args, opts));
      return parse(stdout);
    } catch { return {}; }
  })();
  if (!cacheable) return run;
  inFlightDetects.set(platform, run);
  try {
    const value = await run;
    proxyCache.set(platform, { value, expiresAt: now() + SYSTEM_PROXY_CACHE_TTL_MS });
    return { ...value };
  } finally {
    if (inFlightDetects.get(platform) === run) inFlightDetects.delete(platform);
  }
}

const readEnv = (env: NodeJS.ProcessEnv, upper: string): string | undefined => {
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v?.trim()) return v.trim();
  }
  return undefined;
};
const hasEnv = (env: NodeJS.ProcessEnv, upper: string) => Boolean(readEnv(env, upper));

export const hasExplicitProxyEnv = (env: NodeJS.ProcessEnv): boolean =>
  ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].some((k) => hasEnv(env, k));

function setProxyVar(env: NodeJS.ProcessEnv, upper: string, value: string, platform: NodeJS.Platform): void {
  for (const k of Object.keys(env)) if (k.toUpperCase() === upper) delete env[k];
  env[upper] = value;
  if (platform !== "win32") env[upper.toLowerCase()] = value;
}

function mirrorSocksFallback(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, injected: string[]): void {
  if (hasEnv(env, "HTTP_PROXY") || hasEnv(env, "HTTPS_PROXY")) return;
  const allProxy = readEnv(env, "ALL_PROXY");
  if (!allProxy) return;
  for (const upper of ["HTTP_PROXY", "HTTPS_PROXY"] as const) {
    setProxyVar(env, upper, allProxy, platform);
    injected.push(upper);
  }
}

export function applySystemProxyEnv(
  env: NodeJS.ProcessEnv,
  proxyEnv: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
  options: { mirrorSocksToHttp?: boolean } = {},
): string[] {
  const injected: string[] = [];
  for (const [key, raw] of Object.entries(proxyEnv)) {
    const upper = key.toUpperCase();
    const value = raw.trim();
    if (!ALLOWED_PROXY_KEYS.has(upper) || !value || hasEnv(env, upper)) continue;
    setProxyVar(env, upper, value, platform);
    injected.push(upper);
  }
  if (options.mirrorSocksToHttp) mirrorSocksFallback(env, platform, injected);
  return injected;
}

export async function injectSystemProxyEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  options: { signal?: AbortSignal; detect?: () => Promise<Record<string, string>>; mirrorSocksToHttp?: boolean } = {},
): Promise<string[]> {
  if (hasExplicitProxyEnv(env)) {
    const injected: string[] = [];
    if (options.mirrorSocksToHttp) mirrorSocksFallback(env, platform, injected);
    return injected;
  }
  const canProbeHost = options.detect !== undefined
    || (process.env.NODE_ENV !== "test" && (platform === "darwin" || platform === "win32"));
  if (!canProbeHost) return [];
  try {
    const proxyEnv = options.detect
      ? await options.detect()
      : await detectSystemProxy(platform, { signal: options.signal });
    return applySystemProxyEnv(env, proxyEnv, platform, { mirrorSocksToHttp: options.mirrorSocksToHttp });
  } catch {
    return [];
  }
}

const SUPPORTED_TUNNEL_SCHEMES = new Set(["http:", "https:", "socks:", "socks5:", "socks5h:"]);

function readAllEnv(env: NodeJS.ProcessEnv, upper: string): string[] {
  return Object.entries(env).flatMap(([k, v]) => (k.toUpperCase() === upper && v?.trim() ? [v.trim()] : []));
}

function parseTunnelProxyUrl(raw: string | undefined): URL | null {
  if (!raw?.trim()) return null;
  try {
    const url = new URL(raw.trim());
    return SUPPORTED_TUNNEL_SCHEMES.has(url.protocol) && url.hostname && url.port !== "0" ? url : null;
  } catch {
    return null;
  }
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new Error("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function resolveSystemProxyUrl(
  target: { host: string; port: number },
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    signal?: AbortSignal;
    detect?: () => Promise<Record<string, string>>;
  } = {},
): Promise<URL | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  let detected: Record<string, string> = {};
  const canProbe = options.detect !== undefined
    || (process.env.NODE_ENV !== "test" && (platform === "darwin" || platform === "win32"));
  if (!hasExplicitProxyEnv(env) && !options.signal?.aborted && canProbe) {
    try {
      // Omit signal on detectSystemProxy so 10s TTL caching and in-flight coalescing stay active.
      const probe = options.detect ? options.detect() : detectSystemProxy(platform);
      detected = await awaitWithSignal(probe, options.signal);
    } catch {
      detected = {};
    }
  }
  if (options.signal?.aborted) return null;
  const noProxy = mergeNoProxyEnv(...readAllEnv(env, "NO_PROXY"), detected.NO_PROXY);
  if (matchesNoProxy(target.host, target.port, noProxy)) return null;
  const candidates = hasExplicitProxyEnv(env)
    ? [readEnv(env, "HTTPS_PROXY"), readEnv(env, "ALL_PROXY"), readEnv(env, "HTTP_PROXY")]
    : [detected.HTTPS_PROXY, detected.ALL_PROXY, detected.HTTP_PROXY];
  return candidates.map(parseTunnelProxyUrl).find((u): u is URL => u !== null) ?? null;
}
