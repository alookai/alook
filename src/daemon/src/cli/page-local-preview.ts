import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { PAGE_COVER_MAX_BYTES, pageCoverContentType } from "@alook/shared";
import { readPathEnv, sanitizeChildEnv } from "@alook/shared/child-env";
import { renderSlideCoverHtml } from "@alook/shared/slide-html";
import { isSafeSlideAssetName } from "@alook/shared/slide-markdown";
import { isAllowedPageRelativePath, preparePageDirectory } from "./page-directory.js";
import { startLocalLivePageServer } from "./page-local-live.js";
import { clampTimeoutMs } from "../util/security.js";

export interface LocalPagePreviewResult {
  data: Uint8Array;
  contentType: "image/png" | "image/jpeg" | "image/webp";
  type: string;
  width: number;
  height: number;
}

export interface LocalPagePreviewOptions {
  browserPath?: string;
  timeoutMs?: number;
  settleMs?: number;
  width?: number;
  height?: number;
  preparedType?: "page" | "game";
  players?: 1 | 2;
}

export interface LocalSlidesCoverInput {
  markdown: string;
  themeCss?: string;
  title?: string;
  assetsDir?: string;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const DEFAULT_TIMEOUT_MS = 35_000;
const WINDOWS_DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_SETTLE_MS = 600;

export function defaultPreviewTimeoutMs(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? WINDOWS_DEFAULT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
}

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

export function browserCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    ];
  }
  if (platform === "win32") {
    const roots = [env.ProgramW6432, env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean) as string[];
    const suffixes = [
      join("Google", "Chrome", "Application", "chrome.exe"),
      join("Microsoft", "Edge", "Application", "msedge.exe"),
      join("BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      join("Chromium", "Application", "chrome.exe"),
    ];
    return [...new Set(roots.flatMap(root => suffixes.map(suffix => join(root, suffix))))];
  }
  const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"];
  const pathDirs = (readPathEnv(env) ?? "").split(delimiter).filter(Boolean);
  const fromPath = pathDirs.flatMap(dir => names.map(name => join(dir, name)));
  const standard = names.flatMap(name => [`/usr/bin/${name}`, `/usr/local/bin/${name}`, `/snap/bin/${name}`]);
  return [...new Set([...fromPath, ...standard])];
}

export function findLocalBrowser(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const configured = env.ALOOK_PAGE_BROWSER_PATH?.trim() || env.OPEN_ARTIFACT_CHROME?.trim();
  if (configured) {
    if (!exists(configured)) {
      throw new Error(`Configured Chrome/Chromium path does not exist: ${configured}`);
    }
    return configured;
  }
  for (const candidate of browserCandidates(platform, env)) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

const activePreviewChildren = new Set<ChildProcess>();

export interface PreviewChildExitKillDeps {
  platform?: NodeJS.Platform;
  killProcess?: (pid: number, signal?: NodeJS.Signals | number) => boolean;
  spawnSyncImpl?: typeof spawnSync;
  env?: NodeJS.ProcessEnv;
}

export function killPreviewChildOnExit(
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "kill">,
  deps: PreviewChildExitKillDeps = {},
): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (!Number.isSafeInteger(child.pid) || (child.pid ?? 0) <= 1) return;
  const pid = child.pid!;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    try {
      const runSync = deps.spawnSyncImpl ?? spawnSync;
      runSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        env: sanitizeChildEnv(deps.env ?? process.env),
        windowsHide: true,
        stdio: "ignore",
        timeout: 2_000,
      });
    } catch { /* best-effort synchronous cleanup */ }
    try { child.kill(); } catch { /* already exited */ }
    return;
  }
  try {
    if (deps.killProcess) deps.killProcess(-pid, "SIGKILL");
    else process.kill(-pid, "SIGKILL");
    return;
  } catch { /* fall back to direct child kill */ }
  try { child.kill("SIGKILL"); } catch { /* already exited */ }
}

export function cleanupActivePreviewChildrenOnExit(depsOrCode?: PreviewChildExitKillDeps | number): void {
  const deps = typeof depsOrCode === "object" && depsOrCode !== null ? depsOrCode : undefined;
  for (const child of [...activePreviewChildren]) {
    killPreviewChildOnExit(child, deps);
  }
  activePreviewChildren.clear();
  process.off("exit", cleanupActivePreviewChildrenOnExit);
}

export function registerActivePreviewChild(child: ChildProcess): () => void {
  const wasEmpty = activePreviewChildren.size === 0;
  activePreviewChildren.add(child);
  if (wasEmpty) process.on("exit", cleanupActivePreviewChildrenOnExit);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (activePreviewChildren.delete(child) && activePreviewChildren.size === 0) {
      process.off("exit", cleanupActivePreviewChildrenOnExit);
    }
  };
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!Number.isSafeInteger(child.pid) || (child.pid ?? 0) <= 1) return;
  const pid = child.pid!;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        env: sanitizeChildEnv(process.env),
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try { child.kill(signal); } catch { /* already exited */ }
      });
      killer.unref();
      return;
    } catch { /* fall back to direct kill */ }
  } else {
    try {
      process.kill(-pid, signal);
      return;
    } catch { /* fall back to direct kill */ }
  }
  try { child.kill(signal); } catch { /* already exited */ }
}

async function terminateProcessTree(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolveDone) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(escalate);
      clearTimeout(hardCap);
      child.off("exit", finish);
      child.off("close", finish);
      resolveDone();
    };
    child.once("exit", finish);
    child.once("close", finish);
    const escalate = setTimeout(() => signalProcessTree(child, "SIGKILL"), 1_000);
    const hardCap = setTimeout(finish, 3_000);
    escalate.unref();
    hardCap.unref();
    signalProcessTree(child, "SIGTERM");
  });
}

async function normalizeCoverBytes(pngBytes: Uint8Array, width: number, height: number): Promise<{ data: Uint8Array; contentType: "image/png" | "image/jpeg" | "image/webp" }> {
  if (pngBytes.byteLength <= PAGE_COVER_MAX_BYTES) {
    const contentType = pageCoverContentType(pngBytes);
    if (!contentType) throw new Error("Captured Page preview is not a valid raster image");
    return { data: pngBytes, contentType };
  }
  const { decodeRasterImage, encodeRasterWebp, resizeRasterImage } = await import("./raster-image.js");
  const { image } = await decodeRasterImage(pngBytes);
  for (const attempt of [
    () => encodeRasterWebp(image, 86),
    async () => encodeRasterWebp(
      await resizeRasterImage(image, {
        width: Math.min(width, 960),
        height: Math.min(height, 600),
        fit: "cover",
      }),
      76,
    ),
  ]) {
    const out = await attempt();
    const contentType = pageCoverContentType(out);
    if (contentType && out.byteLength <= PAGE_COVER_MAX_BYTES) return { data: out, contentType };
  }
  throw new Error("Captured Page preview exceeds the 2 MiB cover limit even after compression");
}

const DEVTOOLS_ACTIVE_PORT_FILENAME = "DevToolsActivePort";
const DEVTOOLS_ACTIVE_PORT_POLL_MS = 50;

export interface WaitForDevToolsPortOptions {
  userDataDir?: string;
  pollIntervalMs?: number;
  browserPath?: string;
}

type DevToolsPortChild = Pick<ChildProcess, "stderr" | "once" | "off">
  & Partial<Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "killed">>;

export function resolveDevToolsStartupTimeoutMs(timeoutMs: number, remainingMs: number = timeoutMs): number {
  const effective = Math.min(timeoutMs, remainingMs);
  if (!Number.isFinite(effective) || effective <= 0) return 1;
  return Math.floor(effective);
}

export function buildHeadlessBrowserArgs(options: {
  userDataDir: string;
  width: number;
  height: number;
  previewPort: number;
  platform?: NodeJS.Platform;
  isRootOrCi?: boolean;
}): string[] {
  const platform = options.platform ?? process.platform;
  const isRootOrCi = options.isRootOrCi ?? (process.getuid?.() === 0 || Boolean(process.env.CI));
  return [
    "--headless=new",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${options.userDataDir}`,
    ...(platform === "darwin" ? ["--use-mock-keychain"] : []),
    ...(platform === "linux" ? ["--disable-dev-shm-usage", "--password-store=basic"] : []),
    `--window-size=${options.width},${options.height}`,
    "--force-device-scale-factor=1",
    "--hide-scrollbars",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--no-service-autorun",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-breakpad",
    "--disable-crash-reporter",
    "--disable-client-side-phishing-detection",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-domain-reliability",
    "--disable-hang-monitor",
    "--disable-prompt-on-repost",
    "--disable-sync",
    "--disable-extensions",
    "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,CalculateNativeWinOcclusion",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--proxy-server=http://127.0.0.1:1",
    `--proxy-bypass-list=<-loopback>;127.0.0.1:${options.previewPort}`,
    "--metrics-recording-only",
    "--mute-audio",
    ...(platform === "linux" && isRootOrCi ? ["--no-sandbox"] : []),
    "about:blank",
  ];
}

export function parseDevToolsActivePort(content: string): number | null {
  const match = /^\s*(\d+)\r?\n(\/\S+)/.exec(content);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return port;
}

function describeChildState(child: DevToolsPortChild): string {
  const pid = typeof child.pid === "number" ? String(child.pid) : "unknown";
  const exitCode = child.exitCode ?? null;
  const signalCode = child.signalCode ?? null;
  const killed = Boolean(child.killed);
  const status = exitCode !== null || signalCode !== null
    ? "exited"
    : killed
      ? "killed"
      : "running";
  return `${status}(pid=${pid}, exitCode=${String(exitCode)}, signal=${String(signalCode)}, killed=${String(killed)})`;
}

function inspectDevToolsActivePortState(
  activePortPath: string | null,
  userDataDir: string | undefined,
  pollAttempts: number,
): { port: number | null; state: string } {
  if (!activePortPath) return { port: null, state: "not-configured" };
  try {
    const content = readFileSync(activePortPath, "utf8");
    const port = parseDevToolsActivePort(content);
    if (port !== null) {
      return { port, state: `ready(port=${port}, polls=${pollAttempts})` };
    }
    if (content.length === 0) {
      return { port: null, state: `empty(polls=${pollAttempts})` };
    }
    const bytes = Buffer.byteLength(content, "utf8");
    const preview = JSON.stringify(content.slice(0, 80));
    return { port: null, state: `unparseable(${bytes}B: ${preview}, polls=${pollAttempts})` };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      if (userDataDir) {
        try {
          const entries = readdirSync(userDataDir);
          return { port: null, state: `missing(profileEntries=${entries.length}, polls=${pollAttempts})` };
        } catch (dirErr) {
          const dirCode = (dirErr as NodeJS.ErrnoException | undefined)?.code ?? "unknown";
          return { port: null, state: `missing(userDataDir=${dirCode}, polls=${pollAttempts})` };
        }
      }
      return { port: null, state: `missing(polls=${pollAttempts})` };
    }
    return { port: null, state: `read-error(${code ?? "unknown"}, polls=${pollAttempts})` };
  }
}

export function waitForDevToolsPort(
  child: DevToolsPortChild,
  timeoutMs: number,
  options?: WaitForDevToolsPortOptions,
): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const startedAt = Date.now();
    let stderr = "";
    let settled = false;
    let pollAttempts = 0;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    const activePortPath = options?.userDataDir ? join(options.userDataDir, DEVTOOLS_ACTIVE_PORT_FILENAME) : null;
    const pollIntervalMs = clampTimeoutMs(Math.max(10, options?.pollIntervalMs ?? DEVTOOLS_ACTIVE_PORT_POLL_MS));

    const formatEarlyExitError = (code: number | null, signal: NodeJS.Signals | null): Error => {
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const browserLabel = options?.browserPath ? JSON.stringify(options.browserPath) : "<unknown>";
      const stderrTail = stderr.slice(-300).trim();
      const stderrLabel = stderrTail ? JSON.stringify(stderrTail) : "<empty>";
      return new Error(
        `Headless browser exited early (${code ?? signal}) after ${elapsedMs}ms `
        + `(browser=${browserLabel}, stderr=${stderrLabel})`,
      );
    };

    if ((child.exitCode !== null && child.exitCode !== undefined) || (child.signalCode !== null && child.signalCode !== undefined)) {
      reject(formatEarlyExitError(child.exitCode ?? null, child.signalCode ?? null));
      return;
    }

    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      child.stderr?.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
      fn();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      const inspected = inspectDevToolsActivePortState(activePortPath, options?.userDataDir, pollAttempts);
      const resolvedPort = inspected.port;
      if (resolvedPort !== null) {
        done(() => resolvePort(resolvedPort));
        return;
      }
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const browserLabel = options?.browserPath ? JSON.stringify(options.browserPath) : "<unknown>";
      const stderrTail = stderr.slice(-300).trim();
      const stderrLabel = stderrTail ? JSON.stringify(stderrTail) : "<empty>";
      done(() => reject(new Error(
        `Timed out waiting for headless browser DevTools after ${elapsedMs}ms `
        + `(budget=${timeoutMs}ms, browser=${browserLabel}, devToolsActivePort=${inspected.state}, `
        + `child=${describeChildState(child)}, stderr=${stderrLabel})`,
      )));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      stderr += String(chunk);
      if (stderr.length > 8_192) stderr = stderr.slice(-8_192);
      const match = /DevTools listening on ws:\/\/(?:127\.0\.0\.1|\[::1\]|localhost):(\d+)\//.exec(stderr);
      if (match) done(() => resolvePort(Number(match[1])));
    };
    const onError = (err: Error) => done(() => reject(new Error(`Failed to launch headless browser: ${err.message}`)));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      done(() => reject(formatEarlyExitError(code, signal)));

    const pollActivePort = async () => {
      if (settled || !activePortPath) return;
      pollAttempts += 1;
      try {
        const content = await readFile(activePortPath, "utf8");
        const port = parseDevToolsActivePort(content);
        if (port !== null) {
          done(() => resolvePort(port));
          return;
        }
      } catch {
        // DevToolsActivePort may not exist yet or may be locked while written on Windows.
      }
      if (settled) return;
      pollTimer = setTimeout(() => { void pollActivePort(); }, pollIntervalMs);
      pollTimer.unref?.();
    };

    child.stderr?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    if (activePortPath) void pollActivePort();
  });
}

export interface ResolvePageTargetOptions {
  child?: DevToolsPortChild;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
}

export async function resolvePageTargetWsUrl(
  port: number,
  deadlineMs: number,
  options?: ResolvePageTargetOptions,
): Promise<string> {
  const startedAt = Date.now();
  const pollIntervalMs = Math.max(10, options?.pollIntervalMs ?? 100);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const child = options?.child;
  let attempts = 0;
  let lastState = "not-polled";

  while (Date.now() < deadlineMs) {
    if (child && ((child.exitCode !== null && child.exitCode !== undefined) || (child.signalCode !== null && child.signalCode !== undefined))) {
      throw new Error(
        `Headless browser exited while locating page target (${child.exitCode ?? child.signalCode}) `
        + `after ${Math.max(0, Date.now() - startedAt)}ms (port=${port}, attempts=${attempts}, lastState=${lastState})`,
      );
    }
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) break;
    attempts += 1;
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(Math.min(2_000, Math.max(250, remainingMs))),
      });
      if (response.ok) {
        const targets = (await response.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const page = targets.find(target => target.type === "page" && target.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
        const types = targets.map(target => target.type ?? "unknown").slice(0, 8).join(",");
        lastState = `targets(${targets.length}: [${types}])`;
      } else {
        lastState = `http(${response.status})`;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastState = `fetch-error(${msg.slice(0, 120)})`;
    }
    const sleepMs = clampTimeoutMs(Math.min(pollIntervalMs, Math.max(0, deadlineMs - Date.now())));
    if (sleepMs > 0) await new Promise(done => setTimeout(done, sleepMs));
  }
  const childInfo = child ? `, child=${describeChildState(child)}` : "";
  throw new Error(
    `Timed out locating headless browser page target after ${Math.max(0, Date.now() - startedAt)}ms `
    + `(port=${port}, attempts=${attempts}, lastState=${lastState}${childInfo})`,
  );
}

type CdpListener = (method: string, params: Record<string, unknown>) => void;

class CdpSession {
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private listeners: CdpListener[] = [];

  constructor(private readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (typeof msg.method === "string") {
        for (const listener of this.listeners) listener(msg.method, msg.params ?? {});
        return;
      }
      if (typeof msg.id !== "number") return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP command failed"));
      else entry.resolve(msg.result);
    });
    ws.on("close", () => {
      for (const entry of this.pending.values()) entry.reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }

  static connect(wsUrl: string, timeoutMs: number): Promise<CdpSession> {
    return new Promise((resolveCdp, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => { ws.terminate(); reject(new Error("Timed out connecting to browser CDP")); }, timeoutMs);
      ws.once("open", () => { clearTimeout(timer); resolveCdp(new CdpSession(ws)); });
      ws.once("error", (err) => { clearTimeout(timer); reject(err); });
    });
  }

  onEvent(listener: CdpListener) {
    this.listeners.push(listener);
  }

  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
    if (this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP connection is not open"));
    }
    return new Promise((resolveSend, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolveSend(value as T); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close() {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

const PREVIEW_CSP_HARDENING = "worker-src 'none'; child-src 'none'; form-action 'none'; object-src 'none'; base-uri 'self'";

export function isAllowedPreviewRequestUrl(rawUrl: string, allowedOrigin: string): boolean {
  if (rawUrl === "about:blank") return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "data:" || parsed.protocol === "blob:") return true;
    return parsed.origin === allowedOrigin;
  } catch {
    return false;
  }
}

async function startLoopbackPreviewServer(
  csp: string,
  resolveResponse: (urlPath: string) => Promise<{ status: number; contentType?: string; body?: Uint8Array | string }>,
): Promise<{ server: ReturnType<typeof createServer>; port: number }> {
  let boundPort = 0;
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? "GET").toUpperCase();
        if (method !== "GET" && method !== "HEAD") {
          res.statusCode = 405;
          res.setHeader("Allow", "GET, HEAD");
          res.end("Method Not Allowed");
          return;
        }
        if (boundPort > 0 && req.headers.host !== `127.0.0.1:${boundPort}`) {
          res.statusCode = 403;
          res.end("Forbidden");
          return;
        }
        res.setHeader("Content-Security-Policy", csp);
        res.setHeader("X-Content-Type-Options", "nosniff");
        const urlPath = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
        const reply = await resolveResponse(urlPath);
        res.statusCode = reply.status;
        if (reply.contentType) res.setHeader("content-type", reply.contentType);
        res.end(method === "HEAD" ? undefined : reply.body);
      } catch {
        res.statusCode = 500;
        res.end("Internal Server Error");
      }
    })();
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  boundPort = (server.address() as { port: number }).port;
  return { server, port: boundPort };
}

function createStaticPageResolver(absDir: string) {
  const realRoot = realpathSync(resolve(absDir));
  return async (urlPath: string) => {
    const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
    // Enforce the exact same allowed-file boundary as upload packaging:
    // exclude .env, .git, _agent, .DS_Store, node_modules, and hidden machine files.
    if (!isAllowedPageRelativePath(rel) || rel === ".artifact.json") {
      return { status: 404, body: "Not Found" };
    }
    const filePath = resolve(realRoot, rel);
    if (filePath !== realRoot && !filePath.startsWith(`${realRoot}/`) && !filePath.startsWith(`${realRoot}\\`)) {
      return { status: 403, body: "Forbidden" };
    }
    // Reject any symlink segment along the path (matching preparePageDirectory's zero-symlink rule).
    let cursor = realRoot;
    for (const segment of rel.split("/")) {
      cursor = join(cursor, segment);
      const segInfo = await lstat(cursor).catch(() => null);
      if (!segInfo || segInfo.isSymbolicLink()) return { status: 404, body: "Not Found" };
    }
    const info = await lstat(filePath).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isFile()) return { status: 404, body: "Not Found" };
    const realFile = realpathSync(filePath);
    if (!realFile.startsWith(`${realRoot}/`) && !realFile.startsWith(`${realRoot}\\`)) {
      return { status: 403, body: "Forbidden" };
    }
    return {
      status: 200,
      contentType: STATIC_MIME[extname(realFile).toLowerCase()] ?? "application/octet-stream",
      body: await readFile(realFile),
    };
  };
}

export function startLocalLivePreview(absDir: string, players: 1 | 2 = 1) {
  const cspBase = `default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval';`
    + ` frame-src 'self'; ${PREVIEW_CSP_HARDENING}; connect-src 'self'`;
  return startLocalLivePageServer(createStaticPageResolver(absDir), { players, cspBase });
}

async function captureUrlWithCdp(
  targetUrl: string,
  options: {
    browserPath: string;
    width: number;
    height: number;
    timeoutMs: number;
    settleMs: number;
    readyExpression?: string;
    label?: string;
  },
): Promise<Uint8Array> {
  const { browserPath, width, height, timeoutMs, settleMs, readyExpression, label = "Local page" } = options;
  const userDataDir = await mkdtemp(join(tmpdir(), "alook-page-preview-"));
  let child: ChildProcess | null = null;
  let unregisterChild: (() => void) | null = null;
  let cdp: CdpSession | null = null;

  const parsedTarget = new URL(targetUrl);
  const previewPort = Number(parsedTarget.port);
  if (!Number.isInteger(previewPort) || previewPort < 1 || previewPort > 65_535) {
    throw new Error(`Invalid preview target port: ${targetUrl}`);
  }

  try {
    const deadline = Date.now() + timeoutMs;
    child = spawn(browserPath, buildHeadlessBrowserArgs({ userDataDir, width, height, previewPort }), {
      env: sanitizeChildEnv(process.env),
      stdio: ["ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    unregisterChild = registerActivePreviewChild(child);

    const startupTimeoutMs = resolveDevToolsStartupTimeoutMs(timeoutMs, deadline - Date.now());
    const cdpPort = await waitForDevToolsPort(child, startupTimeoutMs, { userDataDir, browserPath });
    const wsUrl = await resolvePageTargetWsUrl(cdpPort, deadline, { child });
    cdp = await CdpSession.connect(wsUrl, Math.max(2_000, deadline - Date.now()));

    const allowedOrigin = new URL(targetUrl).origin;
    let mainStatus = 0;
    let fatalError: string | null = null;
    cdp.onEvent((method, params) => {
      if (method === "Fetch.requestPaused") {
        const requestId = typeof params.requestId === "string" ? params.requestId : "";
        const reqInfo = params.request as { url?: string } | undefined;
        const reqUrl = typeof reqInfo?.url === "string" ? reqInfo.url : "";
        if (!requestId) return;
        if (isAllowedPreviewRequestUrl(reqUrl, allowedOrigin)) {
          void cdp?.send("Fetch.continueRequest", { requestId }).catch(() => {});
        } else {
          void cdp?.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
        }
        return;
      }
      if (method === "Network.responseReceived" && params.type === "Document") {
        const response = params.response as { status?: number; url?: string } | undefined;
        const status = typeof response?.status === "number" ? response.status : 0;
        if (status > 0) {
          mainStatus = status;
          if (status >= 400) fatalError = `${label} returned HTTP ${status}`;
        }
      }
    });

    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: targetUrl });

    const expr = readyExpression
      ?? "document.readyState === 'complete' && !!document.body && (document.body.innerText.trim().length > 0 || document.querySelector('img,canvas,svg,video,iframe') !== null)";
    let ready = false;
    while (Date.now() < deadline) {
      if (fatalError) throw new Error(fatalError);
      const evalRes = await cdp.send<{ result?: { value?: boolean } }>("Runtime.evaluate", {
        returnByValue: true,
        expression: expr,
      }, Math.min(3_000, Math.max(500, deadline - Date.now())));
      if (mainStatus >= 200 && mainStatus < 400 && evalRes.result?.value === true) {
        ready = true;
        break;
      }
      await new Promise(done => setTimeout(done, 100));
    }
    if (fatalError) throw new Error(fatalError);
    if (!ready) throw new Error(`Timed out waiting for ${label} to render visible content`);
    const settleDelay = clampTimeoutMs(Math.min(settleMs, Math.max(100, deadline - Date.now())));
    await new Promise(done => setTimeout(done, settleDelay));

    const shot = await cdp.send<{ data?: string }>("Page.captureScreenshot", { format: "png" }, Math.max(3_000, deadline - Date.now()));
    if (!shot.data) throw new Error("Headless browser returned an empty screenshot");
    const pngBytes = new Uint8Array(Buffer.from(shot.data, "base64"));
    if (pngBytes.byteLength <= PAGE_COVER_MAX_BYTES) {
      return pngBytes;
    }
    const webpShot = await cdp.send<{ data?: string }>(
      "Page.captureScreenshot",
      { format: "webp", quality: 86 },
      Math.max(3_000, deadline - Date.now()),
    );
    if (webpShot.data) {
      const webpBytes = new Uint8Array(Buffer.from(webpShot.data, "base64"));
      if (webpBytes.byteLength <= PAGE_COVER_MAX_BYTES) return webpBytes;
    }
    return pngBytes;
  } finally {
    if (cdp) {
      await cdp.send("Browser.close", undefined, 1_000).catch(() => {});
      cdp.close();
    }
    try {
      await terminateProcessTree(child);
    } finally {
      unregisterChild?.();
    }
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

async function captureStaticPageDirectory(
  absDir: string,
  browserPath: string,
  width: number,
  height: number,
  timeoutMs: number,
  settleMs: number,
  players: 1 | 2,
): Promise<Uint8Array> {
  const { port, close } = await startLocalLivePreview(absDir, players);
  try {
    const readyExpression = "document.readyState === 'complete' && document.querySelectorAll('iframe').length > 0 && "
      + "Array.from(document.querySelectorAll('iframe')).every((f) => f.contentDocument?.readyState === 'complete' && "
      + "(f.contentDocument.body?.innerText.trim().length > 0 || "
      + "f.contentDocument.querySelector('img,canvas,svg,video,iframe') !== null))";
    return await captureUrlWithCdp(`http://127.0.0.1:${port}/__alook_host`, {
      browserPath, width, height, timeoutMs, settleMs, readyExpression, label: "Local Page index.html",
    });
  } finally {
    await close();
  }
}

export async function captureLocalPagePreview(
  directory: string,
  options: LocalPagePreviewOptions = {},
): Promise<LocalPagePreviewResult> {
  const pageType = options.preparedType ?? (await preparePageDirectory(directory)).type;
  const browserPath = options.browserPath ?? findLocalBrowser();
  if (!browserPath) {
    throw new Error("No local Chrome, Chromium, or Edge browser found to render the Page preview. Install Chrome/Chromium, set ALOOK_PAGE_BROWSER_PATH, or pass --cover <image>.");
  }
  const absDir = realpathSync(resolve(directory));
  const width = options.width ?? DEFAULT_WIDTH;
  const height = options.height ?? DEFAULT_HEIGHT;
  const timeoutMs = options.timeoutMs ?? defaultPreviewTimeoutMs();
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  const players = options.players ?? 1;

  const rawPng = await captureStaticPageDirectory(absDir, browserPath, width, height, timeoutMs, settleMs, players);

  const normalized = await normalizeCoverBytes(rawPng, width, height);
  return { ...normalized, type: pageType, width, height };
}

const SLIDES_COVER_CSP = `default-src 'self' data: blob: 'unsafe-inline'; connect-src 'none'; frame-src 'none'; ${PREVIEW_CSP_HARDENING}`;
const BUNDLED_CAVEAT_FONT_URL_PATH = "/__fonts/caveat-latin.woff2";
let cachedCaveatFontBytes: Uint8Array | null | undefined;

function readBundledCaveatFont(): Uint8Array | null {
  if (cachedCaveatFontBytes !== undefined) return cachedCaveatFontBytes;
  const candidates = [
    new URL("../assets/caveat-latin.woff2", import.meta.url),
    new URL("./assets/caveat-latin.woff2", import.meta.url),
    new URL("../../dist/assets/caveat-latin.woff2", import.meta.url),
    new URL("../../../web/public/fonts/caveat-latin.woff2", import.meta.url),
  ];
  for (const candidate of candidates) {
    try {
      const path = fileURLToPath(candidate);
      if (existsSync(path)) {
        cachedCaveatFontBytes = readFileSync(path);
        return cachedCaveatFontBytes;
      }
    } catch {
      continue;
    }
  }
  cachedCaveatFontBytes = null;
  return null;
}

export async function startLocalSlidesCoverServer(
  html: string,
  assetsDir?: string,
  caveatFontBytes: Uint8Array | null = readBundledCaveatFont(),
): Promise<{ server: ReturnType<typeof createServer>; port: number }> {
  const realAssetsDir = assetsDir ? realpathSync(resolve(assetsDir)) : null;
  const htmlBytes = Buffer.from(html, "utf8");
  return startLoopbackPreviewServer(SLIDES_COVER_CSP, async (urlPath) => {
    if (urlPath === "/") {
      return { status: 200, contentType: "text/html; charset=utf-8", body: htmlBytes };
    }
    if (caveatFontBytes && urlPath === BUNDLED_CAVEAT_FONT_URL_PATH) {
      return { status: 200, contentType: "font/woff2", body: caveatFontBytes };
    }
    if (realAssetsDir && urlPath.startsWith("/assets/")) {
      const name = urlPath.slice("/assets/".length);
      if (!isSafeSlideAssetName(name)) return { status: 404, body: "Not Found" };
      const candidate = join(realAssetsDir, name);
      const info = await lstat(candidate).catch(() => null);
      if (!info || info.isSymbolicLink() || !info.isFile()) return { status: 404, body: "Not Found" };
      const realFile = realpathSync(candidate);
      if (!realFile.startsWith(`${realAssetsDir}/`) && !realFile.startsWith(`${realAssetsDir}\\`)) {
        return { status: 403, body: "Forbidden" };
      }
      return {
        status: 200,
        contentType: STATIC_MIME[extname(realFile).toLowerCase()] ?? "application/octet-stream",
        body: await readFile(realFile),
      };
    }
    return { status: 404, body: "Not Found" };
  });
}

export async function captureLocalSlidesPreview(
  input: LocalSlidesCoverInput,
  options: LocalPagePreviewOptions = {},
): Promise<LocalPagePreviewResult> {
  const browserPath = options.browserPath ?? findLocalBrowser();
  if (!browserPath) {
    throw new Error("No local Chrome, Chromium, or Edge browser found to render the Slides cover. Install Chrome/Chromium, set ALOOK_PAGE_BROWSER_PATH, or pass --cover <image>.");
  }
  const width = options.width ?? DEFAULT_WIDTH;
  const height = options.height ?? DEFAULT_HEIGHT;
  const timeoutMs = options.timeoutMs ?? defaultPreviewTimeoutMs();
  const settleMs = options.settleMs ?? 250;
  const caveatFont = readBundledCaveatFont();
  const html = renderSlideCoverHtml({
    markdown: input.markdown,
    themeCss: input.themeCss,
    title: input.title,
    assetBase: "/assets",
    ...(caveatFont ? { caveatFontUrl: BUNDLED_CAVEAT_FONT_URL_PATH } : {}),
    width,
    height,
  });
  const { server, port } = await startLocalSlidesCoverServer(html, input.assetsDir, caveatFont);
  try {
    const rawPng = await captureUrlWithCdp(`http://127.0.0.1:${port}/`, {
      browserPath,
      width,
      height,
      timeoutMs,
      settleMs,
      readyExpression: "document.readyState === 'complete' && !!document.querySelector('.alook-slide-canvas') && Array.from(document.images).every(img => img.complete) && (!document.fonts || document.fonts.status === 'loaded')",
      label: "Local Slides cover",
    });
    const normalized = await normalizeCoverBytes(rawPng, width, height);
    return { ...normalized, type: "slides", width, height };
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }
}

export async function writeLocalPagePreviewFile(
  directory: string,
  outPath: string,
  options: LocalPagePreviewOptions = {},
  capturer: (
    directory: string,
    options?: LocalPagePreviewOptions,
  ) => Promise<LocalPagePreviewResult> = captureLocalPagePreview,
) {
  const preview = await capturer(directory, options);
  const resolvedOut = resolve(outPath);
  await writeFile(resolvedOut, preview.data);
  return {
    path: resolvedOut,
    type: preview.type,
    contentType: preview.contentType,
    bytes: preview.data.byteLength,
    width: preview.width,
    height: preview.height,
  };
}
