import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const HTTP_ONLY_COOKIE = "alook_http_session=keep-http";
export const JS_COOKIE = "alook_session=keep-me";
export const LS_VALUE = "keep-ls";
export const TRAP_CACHE = "alook-smoke-v1";
export const FRAGMENT = "#room-42";
export const CONTRACT_HEADER = "x-alook-community-contract";
export const TRAPPED_SHELL_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><meta name="alook-web-build" content="TRAPPED_STALE_SHELL"></head><body><h1>Couldn\'t update this page.</h1></body></html>';

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export function log(message) {
  console.log(`[desktop-webview-smoke ${new Date().toISOString()}] ${message}`);
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-store, max-age=0",
    ...extraHeaders,
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

export function parseBundlesArg(argv = process.argv, env = process.env) {
  const index = argv.indexOf("--bundles");
  const raw = index !== -1 ? argv[index + 1] : env.ALOOK_DESKTOP_SMOKE_BUNDLES;
  assert.ok(
    raw,
    "Missing required --bundles <dir> argument (or ALOOK_DESKTOP_SMOKE_BUNDLES env var) pointing to web-only release bundles.",
  );
  const root = path.resolve(raw);
  const manifestPath = path.join(root, "manifest.json");
  assert.ok(fs.existsSync(manifestPath), `Bundle manifest not found at ${manifestPath}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.schema, 1, `Unsupported bundle manifest schema: ${manifest.schema}`);

  const resolved = {};
  for (const key of ["PrevRelease", "N", "Nplus1"]) {
    const entry = manifest.releases?.[key];
    assert.ok(entry, `Missing release ${key} in ${manifestPath}`);
    const outDir = entry.dir
      ? path.resolve(root, entry.dir)
      : path.resolve(entry.root, "src/web/out");
    for (const required of ["c.html", "sw.js", "version.json"]) {
      assert.ok(
        fs.existsSync(path.join(outDir, required)),
        `Release ${key} missing ${required} in ${outDir}`,
      );
    }
    const versionInfo = JSON.parse(fs.readFileSync(path.join(outDir, "version.json"), "utf8"));
    const swHash = crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(outDir, "sw.js")))
      .digest("hex");
    assert.equal(
      swHash,
      entry.swSha256,
      `Release ${key} sw.js sha256 mismatch (expected ${entry.swSha256}, got ${swHash})`,
    );
    resolved[key] = {
      key,
      tag: entry.tag ?? null,
      outDir,
      mainBuildId: versionInfo.buildId,
      schemaVersion: Number(versionInfo.schemaVersion),
      latestDaemonVersion: versionInfo.latestDaemonVersion ?? "0.1.108",
      swSha256: swHash,
    };
  }
  assert.notEqual(
    resolved.N.mainBuildId,
    resolved.Nplus1.mainBuildId,
    "Build N and Build Nplus1 must have distinct buildIds",
  );
  return resolved;
}

function trapServiceWorkerScript() {
  // Always respond with the trapped 200-OK shell on /c* even if CacheStorage is cleared,
  // so failing to clear ServiceWorkerRegistrations cannot false-pass via network fallback.
  return `const TRAPPED_HTML = ${JSON.stringify(TRAPPED_SHELL_HTML)};
self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method === 'GET' && (url.pathname === '/c' || url.pathname.startsWith('/c/'))) {
    event.respondWith((async () => {
      const cache = await caches.open(${JSON.stringify(TRAP_CACHE)});
      const hit = await cache.match('/c/me/bots');
      if (hit) return hit;
      return new Response(TRAPPED_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    })());
  }
});
`;
}

function hasRequiredAuthCookies(cookieHeader) {
  return (
    typeof cookieHeader === "string" &&
    cookieHeader.includes(HTTP_ONLY_COOKIE) &&
    cookieHeader.includes(JS_COOKIE)
  );
}

function resolveStaticAsset(outDir, pathname) {
  const normalized = pathname.replace(/^\/+/, "");
  if (!normalized || normalized.includes("..")) {
    return null;
  }
  const direct = path.join(outDir, normalized);
  return fs.existsSync(direct) && fs.statSync(direct).isFile() ? direct : null;
}

export async function startDualStackServer(handler) {
  const servers = [];
  const ipv4 = http.createServer(handler);
  await new Promise((resolve, reject) => {
    ipv4.once("error", reject);
    ipv4.listen(0, "127.0.0.1", resolve);
  });
  const address = ipv4.address();
  assert.ok(address && typeof address === "object", "failed to bind ephemeral IPv4 port");
  const port = address.port;
  servers.push(ipv4);

  const ipv6 = http.createServer(handler);
  try {
    await new Promise((resolve, reject) => {
      ipv6.once("error", reject);
      ipv6.listen(port, "::1", resolve);
    });
    servers.push(ipv6);
  } catch (error) {
    if (error.code !== "EADDRNOTAVAIL" && error.code !== "EAFNOSUPPORT" && error.code !== "EADDRINUSE") {
      throw error;
    }
  }

  return {
    port,
    async close() {
      for (const srv of servers) {
        srv.closeAllConnections?.();
      }
      await Promise.all(servers.map((srv) => new Promise((resolve) => srv.close(resolve))));
    },
  };
}

export const WINDOWS_WEBVIEW_LOCK_RELATIVE_PATHS = [
  ["EBWebView", "lockfile"],
  ["EBWebView", "Default", "LOCK"],
  ["EBWebView", "Default", "Service Worker", "Database", "LOCK"],
  ["EBWebView", "Default", "Service Worker", "ScriptCache", "index"],
  ["EBWebView", "Default", "Local Storage", "leveldb", "LOCK"],
  ["EBWebView", "Default", "Network", "Cookies"],
];

const WINDOWS_WEBVIEW_LIST_SCRIPT = [
  "$pat = '(?:^|[\\\\/\"''\\s=])' + [regex]::Escape($env:ALOOK_SMOKE_PROFILE_TOKEN) + '(?:$|[\\\\/\"''\\s])'",
  "$tracked = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)",
  "if ($env:ALOOK_SMOKE_TRACKED_PIDS) {",
  "  foreach ($id in $env:ALOOK_SMOKE_TRACKED_PIDS.Split(',')) {",
  "    if ($id) { [void]$tracked.Add($id) }",
  "  }",
  "}",
  "$procs = @(Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" -ErrorAction Stop)",
  "$byPid = @{}",
  "$matched = [System.Collections.Generic.HashSet[int]]::new()",
  "foreach ($p in $procs) {",
  "  $cd = '0'",
  "  if ($p.CreationDate -is [datetime]) {",
  "    $cd = $p.CreationDate.ToUniversalTime().Ticks",
  "  } elseif ($p.CreationDate) {",
  "    $cd = \"$($p.CreationDate)\"",
  "  }",
  "  $key = \"$($p.ProcessId):$cd\"",
  "  $byPid[[int]$p.ProcessId] = $key",
  "  $cmdHit = $p.CommandLine -and $p.CommandLine -imatch $pat",
  "  if ($cmdHit -or ($cd -ne '0' -and $tracked.Contains($key))) {",
  "    [void]$matched.Add([int]$p.ProcessId)",
  "  }",
  "}",
  "do {",
  "  $added = $false",
  "  foreach ($p in $procs) {",
  "    if ($matched.Contains([int]$p.ParentProcessId) -and $matched.Add([int]$p.ProcessId)) {",
  "      $added = $true",
  "    }",
  "  }",
  "} while ($added)",
  "foreach ($matchedId in $matched) { $byPid[$matchedId] }",
].join("\n");

export function extractWindowsSmokeProfileToken(smokeDir) {
  const token = String(smokeDir ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  if (token.length < 8 || !/^[a-zA-Z0-9._-]+$/.test(token)) return null;
  return token;
}

function resolveWindowsPowerShell(env = process.env) {
  const systemRoot = env.SystemRoot || env.SYSTEMROOT;
  return systemRoot
    ? path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
}

function defaultRunPowerShell(executable, args, env, timeoutMs, runExecFile = execFile) {
  return new Promise((resolve, reject) => {
    runExecFile(executable, args, { env, timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout ?? ""));
    });
  });
}

export async function listWindowsWebViewProcesses(smokeDir, tracked = [], options = {}) {
  const token = extractWindowsSmokeProfileToken(smokeDir);
  if (!token) return null;
  const baseEnv = options.env ?? process.env;
  const trackedCsv = tracked.filter((id) => /^\d+:(?!0$)[^,\s]+$/.test(String(id))).join(",");
  const psExecutable = resolveWindowsPowerShell(baseEnv);
  const psArgs = ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_WEBVIEW_LIST_SCRIPT];
  const psEnv = {
    ...baseEnv,
    ALOOK_SMOKE_PROFILE_TOKEN: token,
    ALOOK_SMOKE_TRACKED_PIDS: trackedCsv,
  };
  const psTimeoutMs = options.timeoutMs ?? 5_000;
  try {
    const stdout = options.runPowerShell
      ? await options.runPowerShell(psExecutable, psArgs, psEnv, psTimeoutMs)
      : await defaultRunPowerShell(psExecutable, psArgs, psEnv, psTimeoutMs, options.execFile);
    const lines = String(stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.some((line) => !/^\d+:[^,\s]+$/.test(line))) return null;
    return lines;
  } catch {
    return null;
  }
}

function defaultIsFileLocked(filePath) {
  try {
    const fd = fs.openSync(filePath, "r+");
    fs.closeSync(fd);
    return false;
  } catch (error) {
    return error?.code === "EBUSY" || error?.code === "EPERM" || error?.code === "EACCES";
  }
}

export async function waitForWindowsWebViewTeardown(smokeDir, label, options = {}) {
  if ((options.platform ?? process.platform) !== "win32") return;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const isFileLocked = options.isFileLocked ?? defaultIsFileLocked;
  const listProcesses = options.listProcesses ?? listWindowsWebViewProcesses;
  const logger = options.log ?? log;
  const lockPaths = WINDOWS_WEBVIEW_LOCK_RELATIVE_PATHS.map((segments) => path.join(smokeDir, ...segments));
  const findLockedPath = () => lockPaths.find((lockPath) => isFileLocked(lockPath)) ?? null;

  const tracked = new Set(options.trackedProcesses ?? []);
  const start = now();
  const deadline = start + (options.timeoutMs ?? 25_000);
  const wait = (ms) => sleep(Math.min(ms, Math.max(0, deadline - now())));
  let processChecks = 0;
  let processCheckDisabled = false;
  let lastLockedPath = null;
  let lastRemaining = null;

  while (now() < deadline) {
    const lockedPath = findLockedPath();
    if (lockedPath) {
      lastLockedPath = lockedPath;
      await wait(100);
      continue;
    }
    lastLockedPath = null;
    if (!processCheckDisabled) {
      const callTimeoutMs = Math.max(500, Math.min(5_000, deadline - now()));
      processChecks += 1;
      const remaining = await listProcesses(smokeDir, [...tracked], { timeoutMs: callTimeoutMs });
      if (remaining === null) {
        processCheckDisabled = true;
        lastRemaining = null;
      } else {
        for (const id of remaining) tracked.add(id);
        lastRemaining = remaining.length;
        if (remaining.length > 0) {
          await wait(250);
          continue;
        }
        await wait(200);
        const relocked = findLockedPath();
        if (!relocked) {
          logger(
            `${label}: Windows EBWebView locks & processes released in ${now() - start}ms` +
              ` (processChecks=${processChecks})`,
          );
          return;
        }
        lastLockedPath = relocked;
        continue;
      }
    }
    await wait(600);
    const lockedAfterSettle = findLockedPath();
    if (!lockedAfterSettle) {
      logger(`${label}: Windows EBWebView locks released in ${now() - start}ms (process check unavailable)`);
      return;
    }
    lastLockedPath = lockedAfterSettle;
  }
  logger(
    `warning: ${label}: Windows EBWebView teardown still busy after ${now() - start}ms` +
      ` (lockedPath=${JSON.stringify(lastLockedPath)}, remainingProcesses=${JSON.stringify(lastRemaining)},` +
      ` processChecks=${processChecks})`,
  );
}

export function createReleaseServerController(releases, bus) {
  const state = {
    activeKey: "PrevRelease",
    seedCookies: false,
    schemaBump426: null,
    upgradeDelayMs: 0,
    lastPageCookieHeader: null,
    stats: {
      cRequests: 0,
      versionRequests: 0,
      swRequests: 0,
      returned426: 0,
      returnedBumpedVersion: 0,
      slowUpgradeNavigations: 0,
    },
  };

  function setRelease(key, options = {}) {
    state.activeKey = key;
    state.seedCookies = Boolean(options.seedCookies);
    state.schemaBump426 = options.schemaBump426 ?? null;
    state.upgradeDelayMs = options.upgradeDelayMs ?? 0;
  }

  function resetCounters() {
    state.lastPageCookieHeader = null;
    state.stats = {
      cRequests: 0,
      versionRequests: 0,
      swRequests: 0,
      returned426: 0,
      returnedBumpedVersion: 0,
      slowUpgradeNavigations: 0,
    };
  }

  async function handleRequest(req, res) {
    const release = releases[state.activeKey];
    const reqUrl = new URL(req.url ?? "/", "http://localhost");
    const pathname = reqUrl.pathname;

    if (req.method === "POST" && pathname === "/__smoke/report") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        sendJson(res, 200, '{"ok":true}');
        bus.push(parsed);
      });
      return;
    }

    if (req.method === "GET" && pathname === "/trap-sw.js") {
      log("HTTP GET /trap-sw.js");
      res.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(trapServiceWorkerScript());
      return;
    }

    if (req.method === "GET" && pathname === "/version.json") {
      state.stats.versionRequests += 1;
      if (state.schemaBump426 && state.stats.returned426 >= 1) {
        state.stats.returnedBumpedVersion += 1;
        log(
          `HTTP GET /version.json -> bumped schemaVersion=${state.schemaBump426.schemaVersion} buildId=${state.schemaBump426.buildId.slice(0, 8)}`,
        );
        sendJson(
          res,
          200,
          {
            schemaVersion: state.schemaBump426.schemaVersion,
            buildId: state.schemaBump426.buildId,
            latestDaemonVersion: release.latestDaemonVersion,
          },
          { "cache-control": "no-store" },
        );
        return;
      }
      const versionSource = state.schemaBump426
        ? releases[state.schemaBump426.initialVersionRelease]
        : release;
      log(
        `HTTP GET /version.json -> ${versionSource.key} schemaVersion=${versionSource.schemaVersion} buildId=${versionSource.mainBuildId.slice(0, 8)}`,
      );
      sendJson(
        res,
        200,
        fs.readFileSync(path.join(versionSource.outDir, "version.json"), "utf8"),
        { "cache-control": "no-store" },
      );
      return;
    }

    if (req.method === "GET" && pathname === "/sw.js") {
      state.stats.swRequests += 1;
      log(`HTTP GET /sw.js -> ${release.key} (${release.mainBuildId.slice(0, 8)})`);
      res.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-cache, no-store, max-age=0",
        "service-worker-allowed": "/",
      });
      res.end(fs.readFileSync(path.join(release.outDir, "sw.js")));
      return;
    }

    if (req.method === "GET" && pathname === "/api/auth/get-session") {
      const cookie = req.headers.cookie ?? "";
      if (!state.lastPageCookieHeader && cookie) {
        state.lastPageCookieHeader = cookie;
      }
      if (!hasRequiredAuthCookies(cookie)) {
        sendJson(res, 200, "null");
        return;
      }
      const now = new Date().toISOString();
      sendJson(res, 200, {
        session: {
          id: "smoke-session",
          userId: "smoke-user",
          token: "smoke-token",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          createdAt: now,
          updatedAt: now,
        },
        user: {
          id: "smoke-user",
          email: "smoke@alook.invalid",
          name: "Smoke User",
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        },
      });
      return;
    }

    if (pathname.startsWith("/api/community/")) {
      if (!hasRequiredAuthCookies(req.headers.cookie ?? "")) {
        sendJson(res, 401, { error: { code: "unauthorized", message: "Unauthorized" } });
        return;
      }
      if (state.schemaBump426) {
        state.stats.returned426 += 1;
        log(
          `HTTP 426 ${req.method} ${pathname} (returning contractVersion=${state.schemaBump426.schemaVersion})`,
        );
        sendJson(
          res,
          426,
          {
            contractVersion: state.schemaBump426.schemaVersion,
            error: {
              code: "upgrade_required",
              message: "Schema upgrade required",
              retryable: false,
            },
          },
          { [CONTRACT_HEADER]: String(state.schemaBump426.schemaVersion) },
        );
        return;
      }
      const contractHeader = { [CONTRACT_HEADER]: String(release.schemaVersion) };
      if (pathname === "/api/community/users/me/profile") {
        sendJson(
          res,
          200,
          {
            id: "smoke-user",
            name: "Smoke User",
            discriminator: "0001",
            avatar: null,
            avatarVersion: 1,
            aboutMe: "",
            bannerColor: null,
            statusEmoji: null,
            statusText: null,
          },
          contractHeader,
        );
        return;
      }
      sendJson(res, 200, { contractVersion: release.schemaVersion, data: {} }, contractHeader);
      return;
    }

    if (req.method === "GET" && (pathname === "/c" || pathname.startsWith("/c/"))) {
      state.stats.cRequests += 1;
      state.lastPageCookieHeader = req.headers.cookie ?? "";
      if (state.upgradeDelayMs > 0 && reqUrl.searchParams.has("__alook_schema_update")) {
        const delayMs = state.upgradeDelayMs;
        state.upgradeDelayMs = 0;
        log(`delaying schema-update document navigation ${pathname}${reqUrl.search} by ${delayMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        state.stats.slowUpgradeNavigations += 1;
        state.schemaBump426 = null;
      }
      log(
        `HTTP GET ${pathname}${reqUrl.search} release=${state.activeKey} (${release.mainBuildId.slice(0, 8)}) dest=${req.headers["sec-fetch-dest"] ?? "-"} mode=${req.headers["sec-fetch-mode"] ?? "-"} cookie=${JSON.stringify(state.lastPageCookieHeader)}`,
      );
      const headers = {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate",
      };
      if (state.seedCookies) {
        headers["set-cookie"] = [
          `${HTTP_ONLY_COOKIE}; Path=/; Max-Age=3600; HttpOnly`,
          `${JS_COOKIE}; Path=/; Max-Age=3600`,
        ];
      }
      res.writeHead(200, headers);
      res.end(fs.readFileSync(path.join(release.outDir, "c.html")));
      return;
    }

    const staticFile = resolveStaticAsset(release.outDir, pathname);
    if (staticFile) {
      const ext = path.extname(staticFile);
      const isCommunityShell = pathname.startsWith("/community-shell/");
      res.writeHead(200, {
        "content-type": isCommunityShell
          ? "text/html; charset=utf-8"
          : MIME_TYPES[ext] ?? "application/octet-stream",
        "cache-control": isCommunityShell
          ? "public, max-age=31536000, immutable, no-transform"
          : pathname.startsWith("/_next/static/")
            ? "public, max-age=31536000, immutable"
            : "public, max-age=300, must-revalidate",
      });
      res.end(fs.readFileSync(staticFile));
      return;
    }

    if (!pathname.startsWith("/api/") && pathname !== "/manifest.json") {
      log(`HTTP 404 ${req.method} ${pathname}${reqUrl.search} release=${state.activeKey}`);
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
  }

  return { state, setRelease, resetCounters, handleRequest };
}
