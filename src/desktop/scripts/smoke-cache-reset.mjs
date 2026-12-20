#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const LAUNCH_TIMEOUT_MS = Number(process.env.ALOOK_SMOKE_TIMEOUT_MS || 45_000);
const ACTION_TIMEOUT_MS = 30_000;
const EXIT_TIMEOUT_MS = 15_000;
const HTTP_ONLY_COOKIE = "alook_http_session=keep-http";
const JS_COOKIE = "alook_session=keep-me";
const LS_KEY = "alook_ls";
const LS_VALUE = "keep-ls";
const TRAP_CACHE = "alook-smoke-v1";
const FRAGMENT = "#room-42";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tauriDir = path.resolve(__dirname, "../src-tauri");

function log(message) {
  console.log(`[desktop-webview-smoke ${new Date().toISOString()}] ${message}`);
}

function resolveBinaryPath() {
  if (process.env.ALOOK_DESKTOP_BIN) {
    return path.resolve(process.env.ALOOK_DESKTOP_BIN);
  }
  const targetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(tauriDir, "target");
  const exe = process.platform === "win32" ? "alook-desktop.exe" : "alook-desktop";
  const candidates =
    process.platform === "win32"
      ? [
          path.join(targetDir, "x86_64-pc-windows-msvc", "debug", exe),
          path.join(targetDir, "debug", exe),
        ]
      : [path.join(targetDir, "debug", exe)];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

function createSmokeDir(runId) {
  // Keep macOS Unix socket paths (<smokeDir>/alook-si/si-<hash>.sock) well below 103 bytes,
  // and resolve /tmp -> /private/tmp so WebKit's sandbox extension succeeds on macOS.
  const base = process.platform === "darwin" ? fs.realpathSync("/tmp") : os.tmpdir();
  const dir = path.join(base, `alook-smk-${runId}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function removeSmokeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch (error) {
    log(`warning: failed to remove temp dir ${dir}: ${error.message}`);
  }
}

function trappedShellHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Trapped Stale Shell</title></head>
<body data-build="TRAPPED_STALE_SHELL">
  <h1>Couldn't update this page.</h1>
  <script>
    (async () => {
      const regs = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistrations() : [];
      const cacheKeys = 'caches' in window ? await caches.keys() : [];
      await fetch('/__smoke/report', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          event: 'trapped',
          build: 'TRAPPED_STALE_SHELL',
          href: location.href,
          hash: location.hash,
          hasController: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller),
          regCount: regs.length,
          cacheKeys,
          cookie: document.cookie,
          ls: localStorage.getItem(${JSON.stringify(LS_KEY)}),
        }),
      });
    })();
  </script>
</body>
</html>`;
}

function serviceWorkerScript() {
  return `self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method === 'GET' && url.pathname === '/c') {
    event.respondWith((async () => {
      const cache = await caches.open(${JSON.stringify(TRAP_CACHE)});
      const hit = await cache.match('/c');
      if (hit) return hit;
      return fetch(event.request);
    })());
  }
});
`;
}

function armTrapSnippet() {
  const trappedJson = JSON.stringify(trappedShellHtml()).replace(/<\//g, "<\\/");
  return `async function armTrappedServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      throw new Error('navigator.serviceWorker unavailable');
    }
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    for (let i = 0; i < 100 && !navigator.serviceWorker.controller; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const cache = await caches.open(${JSON.stringify(TRAP_CACHE)});
    await cache.put('/c', new Response(${trappedJson}, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }));
    const hit = await cache.match('/c');
    if (!hit) {
      throw new Error('failed to populate CacheStorage trap');
    }
  }`;
}

function seedPageHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Alook Smoke V1</title></head>
<body data-build="BUILD_V1">
  <h1>BUILD_V1</h1>
  <script>
    ${armTrapSnippet()}
    (async () => {
      try {
        localStorage.setItem(${JSON.stringify(LS_KEY)}, ${JSON.stringify(LS_VALUE)});
        await armTrappedServiceWorker();
        const regs = await navigator.serviceWorker.getRegistrations();
        const cacheKeys = await caches.keys();
        await fetch('/__smoke/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            event: 'seeded',
            build: 'BUILD_V1',
            href: location.href,
            hash: location.hash,
            hasController: Boolean(navigator.serviceWorker.controller),
            regCount: regs.length,
            cacheKeys,
            cookie: document.cookie,
            ls: localStorage.getItem(${JSON.stringify(LS_KEY)}),
          }),
        });
      } catch (error) {
        await fetch('/__smoke/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'error', message: String(error) }),
        });
      }
    })();
  </script>
</body>
</html>`;
}

function v2PageHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Alook Smoke V2</title></head>
<body data-build="BUILD_V2">
  <h1>BUILD_V2</h1>
  <script>
    ${armTrapSnippet()}
    (async () => {
      try {
        const regs = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistrations() : [];
        const cacheKeys = 'caches' in window ? await caches.keys() : [];
        const response = await fetch('/__smoke/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            event: 'v2-loaded',
            build: 'BUILD_V2',
            href: location.href,
            hash: location.hash,
            hasController: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller),
            regCount: regs.length,
            cacheKeys,
            cookie: document.cookie,
            ls: localStorage.getItem(${JSON.stringify(LS_KEY)}),
          }),
        });
        const command = await response.json();
        if (command.nextAction === 'arm-trap-and-navigate-fragment') {
          await armTrappedServiceWorker();
          location.assign('/c?trap=1${FRAGMENT}');
        }
      } catch (error) {
        await fetch('/__smoke/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'error', message: String(error) }),
        });
      }
    })();
  </script>
</body>
</html>`;
}

function assertAuthAndCleanCache(label, report, httpCookieHeader) {
  assert.equal(
    report.build,
    "BUILD_V2",
    `${label}: expected BUILD_V2, got ${report.build} (report=${JSON.stringify(report)})`,
  );
  assert.equal(report.hasController, false, `${label}: stale SW still controlling page`);
  assert.equal(report.regCount, 0, `${label}: stale SW registration still present (${report.regCount})`);
  assert.deepEqual(report.cacheKeys, [], `${label}: stale CacheStorage keys remained: ${JSON.stringify(report.cacheKeys)}`);
  assert.ok(
    typeof httpCookieHeader === "string" && httpCookieHeader.includes(HTTP_ONLY_COOKIE),
    `${label}: missing preserved HttpOnly cookie (${HTTP_ONLY_COOKIE}) in HTTP Cookie header: ${JSON.stringify(httpCookieHeader)}`,
  );
  assert.ok(
    httpCookieHeader.includes(JS_COOKIE),
    `${label}: missing preserved JS cookie (${JS_COOKIE}) in HTTP Cookie header: ${JSON.stringify(httpCookieHeader)}`,
  );
  assert.ok(
    typeof report.cookie === "string" && report.cookie.includes(JS_COOKIE),
    `${label}: missing JS cookie in document.cookie: ${JSON.stringify(report.cookie)}`,
  );
  assert.ok(
    !report.cookie.includes(HTTP_ONLY_COOKIE),
    `${label}: HttpOnly cookie unexpectedly exposed in document.cookie`,
  );
  assert.equal(
    report.ls,
    LS_VALUE,
    `${label}: localStorage value lost (got ${JSON.stringify(report.ls)})`,
  );
}

async function startDualStackServer(handler) {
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
      await Promise.all(servers.map((srv) => new Promise((resolve) => srv.close(resolve))));
    },
  };
}

function createReportQueue() {
  const queued = [];
  let waiter = null;
  return {
    push(report) {
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(report);
      } else {
        queued.push(report);
      }
    },
    next(label, timeoutMs) {
      if (queued.length > 0) {
        return Promise.resolve(queued.shift());
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiter = null;
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
        }, timeoutMs);
        waiter = (report) => {
          clearTimeout(timer);
          resolve(report);
        };
      });
    },
  };
}

function prepareLaunchExecutable(binaryPath, smokeDir, runId) {
  if (process.platform !== "darwin") {
    return binaryPath;
  }
  const appDir = path.join(smokeDir, "AlookSmoke.app");
  const contentsDir = path.join(appDir, "Contents");
  const macosDir = path.join(contentsDir, "MacOS");
  const exePath = path.join(macosDir, "alook-desktop");
  fs.mkdirSync(macosDir, { recursive: true });
  fs.writeFileSync(
    path.join(contentsDir, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>alook-desktop</string>
  <key>CFBundleIdentifier</key><string>ai.alook.desktop.smoke.${runId}</string>
  <key>CFBundleName</key><string>AlookSmoke</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
</dict></plist>
`,
  );
  if (!fs.existsSync(exePath)) {
    try {
      fs.linkSync(binaryPath, exePath);
    } catch {
      fs.copyFileSync(binaryPath, exePath);
    }
  }
  return exePath;
}

function launchDesktop(binaryPath, smokeDir, runId, port, label) {
  const launchPath = prepareLaunchExecutable(binaryPath, smokeDir, runId);
  log(`launching ${label}: ${launchPath} (port=${port})`);
  const child = spawn(launchPath, [], {
    cwd: tauriDir,
    env: {
      ...process.env,
      ALOOK_CACHE_RESET_SMOKE_DIR: smokeDir,
      ALOOK_CACHE_RESET_SMOKE_ID: runId,
      ALOOK_CACHE_RESET_SMOKE_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const append = (chunk) => {
    output += chunk.toString("utf8");
    if (output.length > 16_384) {
      output = output.slice(-16_384);
    }
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);

  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  return {
    child,
    exitPromise,
    recentOutput: () => output.trim(),
    async stopGracefully() {
      if (child.exitCode !== null || child.signalCode !== null) {
        return exitPromise;
      }
      fs.writeFileSync(path.join(smokeDir, "trigger-exit"), "1");
      const result = await Promise.race([
        exitPromise,
        new Promise((resolve) => setTimeout(() => resolve(null), EXIT_TIMEOUT_MS)),
      ]);
      if (result) {
        return result;
      }
      log(`warning: ${label} did not exit cleanly within ${EXIT_TIMEOUT_MS}ms; sending SIGKILL`);
      child.kill("SIGKILL");
      return exitPromise;
    },
  };
}

async function waitForReportOrExit(reports, proc, label, timeoutMs) {
  let outcome;
  try {
    outcome = await Promise.race([
      reports.next(label, timeoutMs).then((report) => ({ kind: "report", report })),
      proc.exitPromise.then((exit) => ({ kind: "exit", exit })),
    ]);
  } catch (error) {
    throw new Error(`${error.message}\n${proc.recentOutput()}`);
  }
  if (outcome.kind === "exit") {
    throw new Error(
      `Desktop process exited unexpectedly while waiting for ${label} (code=${outcome.exit.code}, signal=${outcome.exit.signal})\n${proc.recentOutput()}`,
    );
  }
  return outcome.report;
}

async function main() {
  const binaryPath = resolveBinaryPath();
  assert.ok(
    fs.existsSync(binaryPath),
    `Compiled desktop binary not found at ${binaryPath}. Run \`cargo build --locked --bin alook-desktop\` first.`,
  );

  const runId = crypto.randomBytes(4).toString("hex");
  const smokeDir = createSmokeDir(runId);
  const stampPath = path.join(smokeDir, "web-cache-stamp");
  log(`runId=${runId} smokeDir=${smokeDir} platform=${process.platform}`);

  let serverMode = "seed";
  let nextActionForV2 = "arm-trap-and-navigate-fragment";
  let lastPageCookieHeader = null;
  const reports = createReportQueue();

  let serverPort = 0;
  const server = await startDualStackServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://localhost:${serverPort}`);
    if (req.method === "GET" && reqUrl.pathname === "/sw.js") {
      log("HTTP GET /sw.js");
      res.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(serviceWorkerScript());
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/c") {
      lastPageCookieHeader = req.headers.cookie ?? "";
      log(`HTTP GET ${reqUrl.pathname}${reqUrl.search} mode=${serverMode} cookie=${JSON.stringify(lastPageCookieHeader)}`);
      if (serverMode === "seed") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "set-cookie": [
            `${HTTP_ONLY_COOKIE}; Path=/; Max-Age=3600; HttpOnly`,
            `${JS_COOKIE}; Path=/; Max-Age=3600`,
          ],
        });
        res.end(seedPageHtml());
      } else {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(v2PageHtml());
      }
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/__smoke/report") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        log(`WebView report: ${JSON.stringify(parsed)}`);
        const nextAction = parsed.event === "v2-loaded" ? nextActionForV2 : "none";
        if (parsed.event === "v2-loaded") {
          nextActionForV2 = "done";
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ nextAction }));
        reports.push(parsed);
      });
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });
  serverPort = server.port;
  log(`listening on http://localhost:${serverPort}`);

  let activeProcess = null;
  try {
    // Phase 1: Launch 1 — seed trapped SW, CacheStorage, HttpOnly + JS cookies, and localStorage.
    activeProcess = launchDesktop(binaryPath, smokeDir, runId, serverPort, "launch-1-seed");
    const seeded = await waitForReportOrExit(reports, activeProcess, "launch-1 seeded report", LAUNCH_TIMEOUT_MS);
    assert.equal(seeded.event, "seeded", `launch-1 unexpected report: ${JSON.stringify(seeded)}`);
    assert.equal(seeded.hasController, true, "launch-1 SW failed to claim client");
    assert.ok(seeded.cacheKeys.includes(TRAP_CACHE), "launch-1 CacheStorage trap missing");
    assert.equal(seeded.ls, LS_VALUE, "launch-1 localStorage write failed");

    // Allow WebView storage (SW/CacheStorage/cookies/localStorage) to flush before graceful exit.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const exit1 = await activeProcess.stopGracefully();
    assert.equal(exit1.code, 0, `launch-1 exited with ${JSON.stringify(exit1)}`);
    activeProcess = null;

    assert.ok(fs.existsSync(stampPath), `launch-1 did not persist ${stampPath}`);
    const initialStamp = fs.readFileSync(stampPath, "utf8").trim();
    log(`launch-1 persisted web-cache-stamp=${JSON.stringify(initialStamp)}`);

    // Phase 2: Scenario A — simulate Desktop upgrade via stale stamp and switch server to BUILD_V2.
    serverMode = "v2";
    lastPageCookieHeader = null;
    fs.writeFileSync(stampPath, "0.0.1:1");

    activeProcess = launchDesktop(binaryPath, smokeDir, runId, serverPort, "launch-2-upgrade-and-manual-reset");
    const scenarioA = await waitForReportOrExit(
      reports,
      activeProcess,
      "Scenario A post-upgrade report",
      LAUNCH_TIMEOUT_MS,
    );
    assertAuthAndCleanCache("Scenario A (upgrade auto-clear)", scenarioA, lastPageCookieHeader);
    const updatedStamp = fs.readFileSync(stampPath, "utf8").trim();
    assert.notEqual(updatedStamp, "0.0.1:1", "Scenario A did not update web-cache-stamp");
    log(`PASS Scenario A: upgraded to BUILD_V2, SW/CacheStorage cleared, HttpOnly + JS cookies & localStorage preserved (stamp=${updatedStamp})`);

    // Phase 3: Scenario B — live WebView re-arms trapped SW, navigates to /c?trap=1#room-42,
    // confirms 200-OK trapped shell, then invokes real handle_menu_event("reset-web-cache").
    const trapped = await waitForReportOrExit(
      reports,
      activeProcess,
      "Scenario B trapped 200-OK SW report",
      ACTION_TIMEOUT_MS,
    );
    assert.equal(
      trapped.event,
      "trapped",
      `Scenario B failed to enter trapped SW shell: ${JSON.stringify(trapped)}`,
    );
    assert.equal(trapped.build, "TRAPPED_STALE_SHELL");
    assert.equal(trapped.hash, FRAGMENT, `Scenario B trapped page lost fragment: ${JSON.stringify(trapped)}`);
    assert.equal(trapped.hasController, true, "Scenario B trapped page has no SW controller");
    assert.ok(trapped.cacheKeys.includes(TRAP_CACHE), "Scenario B trapped CacheStorage missing");

    lastPageCookieHeader = null;
    log("triggering real Reset Cache & Reload menu handler via trigger-reset");
    fs.writeFileSync(path.join(smokeDir, "trigger-reset"), "1");

    const scenarioB = await waitForReportOrExit(
      reports,
      activeProcess,
      "Scenario B post-reset report",
      ACTION_TIMEOUT_MS,
    );
    assertAuthAndCleanCache("Scenario B (manual Reset Cache & Reload)", scenarioB, lastPageCookieHeader);
    assert.equal(
      scenarioB.hash,
      FRAGMENT,
      `Scenario B did not preserve fragment ${FRAGMENT} across reload: ${JSON.stringify(scenarioB)}`,
    );
    log(`PASS Scenario B: escaped 200-OK trapped SW shell to BUILD_V2, preserved ${FRAGMENT} + HttpOnly & JS cookies + localStorage`);

    const exit2 = await activeProcess.stopGracefully();
    assert.equal(exit2.code, 0, `launch-2 exited with ${JSON.stringify(exit2)}`);
    activeProcess = null;
    log("ALL DESKTOP WEBVIEW CACHE-RESET SMOKE CHECKS PASSED");
  } finally {
    if (activeProcess) {
      try {
        await activeProcess.stopGracefully();
      } catch {
        activeProcess.child.kill("SIGKILL");
      }
    }
    await server.close();
    removeSmokeDir(smokeDir);
  }
}

main().catch((error) => {
  console.error(`[desktop-webview-smoke] FAILED: ${error.stack || error}`);
  process.exit(1);
});
