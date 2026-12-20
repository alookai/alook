import assert from "node:assert/strict";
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
  return `self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method === 'GET' && url.pathname === '/c/me/bots') {
    event.respondWith((async () => {
      const cache = await caches.open(${JSON.stringify(TRAP_CACHE)});
      const hit = await cache.match('/c/me/bots');
      if (hit) return hit;
      return fetch(event.request);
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
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return direct;
  }
  return null;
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

export function createReleaseServerController(releases, bus) {
  const state = {
    activeKey: "PrevRelease",
    seedCookies: false,
    schemaBump426: null,
    upgradeDelayMs: 0,
    lastPageCookieHeader: null,
    lastAuthCookieHeader: null,
    stats: {
      cRequests: 0,
      versionRequests: 0,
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
    state.lastAuthCookieHeader = null;
    state.stats = {
      cRequests: 0,
      versionRequests: 0,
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
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end('{"ok":true}');
        bus.push(parsed);
      });
      return;
    }

    if (req.method === "GET" && pathname === "/trap-sw.js") {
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
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(
          JSON.stringify({
            schemaVersion: state.schemaBump426.schemaVersion,
            buildId: state.schemaBump426.buildId,
            latestDaemonVersion: release.latestDaemonVersion,
          }),
        );
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      const versionSource = state.schemaBump426
        ? releases[state.schemaBump426.initialVersionRelease]
        : release;
      log(
        `HTTP GET /version.json -> ${versionSource.key} schemaVersion=${versionSource.schemaVersion} buildId=${versionSource.mainBuildId.slice(0, 8)}`,
      );
      res.end(fs.readFileSync(path.join(versionSource.outDir, "version.json")));
      return;
    }

    if (req.method === "GET" && pathname === "/sw.js") {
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
      state.lastAuthCookieHeader = cookie;
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-store, max-age=0",
      });
      if (!hasRequiredAuthCookies(cookie)) {
        res.end("null");
        return;
      }
      res.end(
        JSON.stringify({
          session: {
            id: "smoke-session",
            userId: "smoke-user",
            token: "smoke-token",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          user: {
            id: "smoke-user",
            email: "smoke@alook.invalid",
            name: "Smoke User",
            emailVerified: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        }),
      );
      return;
    }

    if (pathname.startsWith("/api/community/")) {
      const cookie = req.headers.cookie ?? "";
      if (!hasRequiredAuthCookies(cookie)) {
        res.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "private, no-store, max-age=0",
        });
        res.end(JSON.stringify({ error: { code: "unauthorized", message: "Unauthorized" } }));
        return;
      }
      if (state.schemaBump426) {
        state.stats.returned426 += 1;
        log(
          `HTTP 426 ${req.method} ${pathname} (returning contractVersion=${state.schemaBump426.schemaVersion})`,
        );
        res.writeHead(426, {
          "content-type": "application/json; charset=utf-8",
          [CONTRACT_HEADER]: String(state.schemaBump426.schemaVersion),
          "cache-control": "private, no-store, max-age=0",
        });
        res.end(
          JSON.stringify({
            contractVersion: state.schemaBump426.schemaVersion,
            error: {
              code: "upgrade_required",
              message: "Schema upgrade required",
              retryable: false,
            },
          }),
        );
        return;
      }

      const headers = {
        "content-type": "application/json; charset=utf-8",
        [CONTRACT_HEADER]: String(release.schemaVersion),
        "cache-control": "private, no-store, max-age=0",
      };
      if (pathname === "/api/community/users/me/profile") {
        res.writeHead(200, headers);
        res.end(
          JSON.stringify({
            id: "smoke-user",
            name: "Smoke User",
            discriminator: "0001",
            avatar: null,
            avatarVersion: 1,
            aboutMe: "",
            bannerColor: null,
            statusEmoji: null,
            statusText: null,
          }),
        );
        return;
      }
      res.writeHead(200, headers);
      res.end(JSON.stringify({ contractVersion: release.schemaVersion, data: {} }));
      return;
    }

    if (req.method === "GET" && (pathname === "/c" || pathname.startsWith("/c/"))) {
      state.stats.cRequests += 1;
      state.lastPageCookieHeader = req.headers.cookie ?? "";
      if (
        state.upgradeDelayMs > 0 &&
        reqUrl.searchParams.has("__alook_schema_update")
      ) {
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
      const contentType = isCommunityShell
        ? "text/html; charset=utf-8"
        : MIME_TYPES[ext] ?? "application/octet-stream";
      const cacheControl = isCommunityShell
        ? "public, max-age=31536000, immutable, no-transform"
        : pathname.startsWith("/_next/static/")
          ? "public, max-age=31536000, immutable"
          : "public, max-age=300, must-revalidate";
      res.writeHead(200, {
        "content-type": contentType,
        "cache-control": cacheControl,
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
