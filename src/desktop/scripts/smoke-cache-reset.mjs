#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  FRAGMENT,
  HTTP_ONLY_COOKIE,
  JS_COOKIE,
  LS_VALUE,
  TRAPPED_SHELL_HTML,
  TRAP_CACHE,
  createReleaseServerController,
  log,
  parseBundlesArg,
  startDualStackServer,
} from "./smoke-cache-reset-server.mjs";

const LAUNCH_TIMEOUT_MS = Number(process.env.ALOOK_SMOKE_TIMEOUT_MS || 45_000);
const ACTION_TIMEOUT_MS = 35_000;
const EXIT_TIMEOUT_MS = 15_000;
const PROBE_INTERVAL_MS = 350;
const SLOW_UPGRADE_DELAY_MS = 1_800;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tauriDir = path.resolve(__dirname, "../src-tauri");

let triggerSeq = 0;
let probeSeq = 0;

function writeTriggerAtomic(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${++triggerSeq}.tmp`;
  fs.writeFileSync(tmp, content);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (error) {
      if ((error?.code !== "EPERM" && error?.code !== "EBUSY") || attempt === 5) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
}

function buildProbeScript(probeId) {
  const encodedId = JSON.stringify(probeId);
  return `(async () => {
  const probeId = ${encodedId};
  const withTimeout = (promise, fallback, ms = 1500) => Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
  const askWorker = async (worker) => {
    if (!worker) return null;
    return await new Promise((resolve) => {
      const ch = new MessageChannel();
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ch.port1.close(); ch.port2.close(); } catch {}
        resolve(val);
      };
      const timer = setTimeout(() => done(null), 500);
      ch.port1.onmessage = (e) => done(e.data ?? null);
      try { worker.postMessage({ type: "alook:worker-version" }, [ch.port2]); } catch { done(null); }
    });
  };
  let regCount = 0;
  let controllerVersion = null;
  let controllerScriptURL = null;
  let activeWorkerVersion = null;
  let installingState = null;
  let waitingState = null;
  let activeState = null;
  let hasController = false;
  if ("serviceWorker" in navigator) {
    try {
      const regs = await withTimeout(navigator.serviceWorker.getRegistrations(), []);
      regCount = regs.length;
      const ctrl = navigator.serviceWorker.controller;
      hasController = Boolean(ctrl);
      controllerScriptURL = ctrl ? ctrl.scriptURL : null;
      controllerVersion = await askWorker(ctrl);
      const rootReg = await withTimeout(navigator.serviceWorker.getRegistration("/"), null);
      if (rootReg) {
        installingState = rootReg.installing ? rootReg.installing.state : null;
        waitingState = rootReg.waiting ? rootReg.waiting.state : null;
        activeState = rootReg.active ? rootReg.active.state : null;
        if (rootReg.active) {
          activeWorkerVersion = rootReg.active === ctrl ? controllerVersion : await askWorker(rootReg.active);
        }
      }
    } catch {}
  }
  let cacheKeys = [];
  if ("caches" in window) {
    try { cacheKeys = await withTimeout(caches.keys(), []); } catch {}
  }
  const meta = document.querySelector('meta[name="alook-web-build"]');
  const bodyText = (document.body && document.body.innerText) || "";
  const overlayEl = document.querySelector('[data-testid="business-schema-update"]');
  const tryAgainVisible = Boolean(
    overlayEl && Array.from(overlayEl.querySelectorAll("button")).some((btn) =>
      /try again|retry/i.test(btn.textContent || ""),
    ),
  ) || Array.from(document.querySelectorAll("button")).some((btn) =>
    /try again/i.test(btn.textContent || ""),
  );
  let ls = null;
  try { ls = localStorage.getItem("alook_ls"); } catch {}
  await fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      event: "probe",
      probeId,
      buildId: meta ? meta.getAttribute("content") : null,
      controllerVersion,
      controllerScriptURL,
      activeWorkerVersion,
      installingState,
      waitingState,
      activeState,
      hasController,
      regCount,
      cacheKeys,
      cookie: document.cookie,
      ls,
      overlayVisible: Boolean(overlayEl),
      failedTextVisible: bodyText.includes("Couldn't finish updating") || bodyText.includes("Couldn't update this page"),
      tryAgainVisible,
      href: location.href,
      hash: location.hash,
      visibilityState: document.visibilityState,
    }),
  });
})().catch((err) => {
  fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: "probe-error", probeId: ${encodedId}, message: String(err) }),
  }).catch(() => {});
});`;
}

function buildSeedLsScript() {
  return `(() => {
  localStorage.setItem("alook_ls", ${JSON.stringify(LS_VALUE)});
  fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: "probe", probeId: "action:seed-ls", ls: localStorage.getItem("alook_ls") }),
  }).catch(() => {});
})();`;
}

function buildArmTrapFragmentScript(reportId) {
  const encodedId = JSON.stringify(reportId);
  return `(async () => {
  if (!("serviceWorker" in navigator)) throw new Error("serviceWorker unavailable");
  await navigator.serviceWorker.register("/trap-sw.js", { scope: "/", updateViaCache: "none" });
  await navigator.serviceWorker.ready;
  for (let i = 0; i < 100; i += 1) {
    const ctrl = navigator.serviceWorker.controller;
    if (ctrl && ctrl.scriptURL && ctrl.scriptURL.endsWith("/trap-sw.js")) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const cache = await caches.open(${JSON.stringify(TRAP_CACHE)});
  await cache.put("/c/me/bots", new Response(${JSON.stringify(TRAPPED_SHELL_HTML)}, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  }));
  await fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: "probe", probeId: ${encodedId} }),
  }).catch(() => {});
  location.assign("/c/me/bots?trap=1${FRAGMENT}");
})().catch((err) => {
  fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: "probe-error", probeId: ${encodedId}, message: String(err) }),
  }).catch(() => {});
});`;
}

const REFETCH_ONLINE_SCRIPT =
  "window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus'));";

function buildClickAppUpdateReloadScript() {
  return `(async () => {
  const findReload = () => {
    const popover = document.querySelector('[data-testid="community-server-rail-daemon-update-popover"]');
    if (!popover) return null;
    return Array.from(popover.querySelectorAll("button")).find((btn) =>
      /^\\s*reload\\s*$/i.test(btn.textContent || ""),
    ) ?? null;
  };
  let reloadBtn = findReload();
  let badgeLabel = null;
  if (!reloadBtn) {
    let badge = document.querySelector('[data-testid="daemon-update-badge"]');
    for (let i = 0; i < 60 && !badge; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      badge = document.querySelector('[data-testid="daemon-update-badge"]');
    }
    if (!badge) {
      throw new Error("Missing daemon-update-badge in visible PrevRelease UI (href=" + location.href + ")");
    }
    badgeLabel = badge.getAttribute("aria-label") || (badge.textContent || "").trim();
    badge.click();
    for (let i = 0; i < 40 && !reloadBtn; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      reloadBtn = findReload();
    }
  }
  if (!reloadBtn) {
    throw new Error("AppUpdatePanel Reload button did not appear after clicking daemon-update-badge");
  }
  const reloadText = (reloadBtn.textContent || "").trim();
  reloadBtn.click();
  await fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      event: "probe",
      probeId: "action:click-app-update-reload",
      badgeLabel,
      reloadText,
    }),
  });
})().catch((err) => {
  fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      event: "probe-error",
      probeId: "action:click-app-update-reload",
      message: String(err),
    }),
  }).catch(() => {});
});`;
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

function assertPreservedAuth(label, probe, httpCookieHeader) {
  assert.ok(
    typeof httpCookieHeader === "string" && httpCookieHeader.includes(HTTP_ONLY_COOKIE),
    `${label}: missing preserved HttpOnly cookie (${HTTP_ONLY_COOKIE}) in HTTP Cookie header: ${JSON.stringify(httpCookieHeader)}`,
  );
  assert.ok(
    httpCookieHeader.includes(JS_COOKIE),
    `${label}: missing preserved JS cookie (${JS_COOKIE}) in HTTP Cookie header: ${JSON.stringify(httpCookieHeader)}`,
  );
  assert.ok(
    typeof probe.cookie === "string" && probe.cookie.includes(JS_COOKIE),
    `${label}: missing JS cookie in document.cookie: ${JSON.stringify(probe.cookie)}`,
  );
  assert.ok(
    !probe.cookie.includes(HTTP_ONLY_COOKIE),
    `${label}: HttpOnly cookie unexpectedly exposed in document.cookie`,
  );
  assert.equal(
    probe.ls,
    LS_VALUE,
    `${label}: localStorage value lost (got ${JSON.stringify(probe.ls)})`,
  );
}

function assertNoUpdateFailure(label, probe) {
  assert.equal(
    probe.failedTextVisible,
    false,
    `${label}: update failure copy visible (probe=${JSON.stringify(probe)})`,
  );
  assert.equal(
    probe.tryAgainVisible,
    false,
    `${label}: Try again / Retry button visible (probe=${JSON.stringify(probe)})`,
  );
  assert.equal(
    probe.overlayVisible,
    false,
    `${label}: update overlay still blocking document (probe=${JSON.stringify(probe)})`,
  );
}

function createReportBus() {
  const pendingById = new Map();
  const bufferedById = new Map();

  return {
    push(report) {
      if (report.event === "probe-error") {
        log(`webview report error: ${JSON.stringify(report)}`);
      }
      const id = report.probeId;
      if (!id) return;
      const resolver = pendingById.get(id);
      if (resolver) {
        pendingById.delete(id);
        resolver(report);
      } else {
        bufferedById.set(id, report);
      }
    },
    waitReport(id, timeoutMs) {
      if (bufferedById.has(id)) {
        const hit = bufferedById.get(id);
        bufferedById.delete(id);
        return Promise.resolve(hit);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingById.delete(id);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${id}`));
        }, timeoutMs);
        pendingById.set(id, (report) => {
          clearTimeout(timer);
          resolve(report);
        });
      });
    },
  };
}

function prepareLaunchExecutable(binaryPath, smokeDir, runId) {
  if (process.platform !== "darwin") {
    return binaryPath;
  }
  const contentsDir = path.join(smokeDir, "AlookSmoke.app", "Contents");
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

async function waitForWindowsWebViewLockRelease(smokeDir, label) {
  if (process.platform !== "win32") return;
  const start = Date.now();
  const deadline = start + 15_000;
  const lockPaths = [
    path.join(smokeDir, "EBWebView", "lockfile"),
    path.join(smokeDir, "EBWebView", "Default", "LOCK"),
    path.join(smokeDir, "EBWebView", "Default", "Service Worker", "Database", "LOCK"),
    path.join(smokeDir, "EBWebView", "Default", "Local Storage", "leveldb", "LOCK"),
    path.join(smokeDir, "EBWebView", "Default", "Network", "Cookies"),
  ];
  while (Date.now() < deadline) {
    let locked = false;
    for (const lockPath of lockPaths) {
      try {
        const fd = fs.openSync(lockPath, "r+");
        fs.closeSync(fd);
      } catch (error) {
        if (error?.code !== "ENOENT") {
          locked = true;
          break;
        }
      }
    }
    if (!locked) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      log(`${label}: Windows EBWebView lock released in ${Date.now() - start}ms`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  log(`warning: ${label}: Windows EBWebView lock still busy after ${Date.now() - start}ms`);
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
      let exitResult;
      if (child.exitCode !== null || child.signalCode !== null) {
        exitResult = await exitPromise;
      } else {
        writeTriggerAtomic(path.join(smokeDir, "trigger-exit"), "1");
        const result = await Promise.race([
          exitPromise,
          new Promise((resolve) => setTimeout(() => resolve(null), EXIT_TIMEOUT_MS)),
        ]);
        if (result) {
          exitResult = result;
        } else {
          log(`warning: ${label} did not exit cleanly within ${EXIT_TIMEOUT_MS}ms; terminating child`);
          child.kill("SIGKILL");
          exitResult = await exitPromise;
        }
      }
      await waitForWindowsWebViewLockRelease(smokeDir, label);
      return exitResult;
    },
  };
}

async function writeTriggerAndWaitConsumed(filePath, content) {
  writeTriggerAtomic(filePath, content);
  const deadline = Date.now() + 2_000;
  while (fs.existsSync(filePath) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function sendEval(smokeDir, script) {
  await writeTriggerAndWaitConsumed(path.join(smokeDir, "trigger-eval"), script);
}

async function sendAction(smokeDir, action) {
  await writeTriggerAndWaitConsumed(path.join(smokeDir, "trigger-action"), action);
}

async function probeOnce(smokeDir, bus, proc, timeoutMs = 4_000) {
  const probeId = `p-${++probeSeq}`;
  await sendEval(smokeDir, buildProbeScript(probeId));
  const outcome = await Promise.race([
    bus.waitReport(probeId, timeoutMs).then((report) => ({ kind: "report", report })),
    proc.exitPromise.then((exit) => ({ kind: "exit", exit })),
  ]);
  if (outcome.kind === "exit") {
    throw new Error(
      `Desktop process exited unexpectedly during probe ${probeId} (code=${outcome.exit.code}, signal=${outcome.exit.signal})\n${proc.recentOutput()}`,
    );
  }
  return outcome.report;
}

async function waitForCondition(smokeDir, bus, proc, label, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastProbe = null;
  while (Date.now() < deadline) {
    try {
      const probe = await probeOnce(smokeDir, bus, proc, Math.min(3_000, Math.max(500, deadline - Date.now())));
      lastProbe = probe;
      if (probe.event === "probe" && predicate(probe)) {
        return probe;
      }
    } catch (error) {
      if (String(error.message).includes("exited unexpectedly")) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, PROBE_INTERVAL_MS));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}. Last probe=${JSON.stringify(lastProbe)}\n${proc.recentOutput()}`,
  );
}

async function seedPrevRelease(binaryPath, smokeDir, runId, port, releases, bus, controller, label) {
  controller.setRelease("PrevRelease", { seedCookies: true });
  controller.resetCounters();
  const proc = launchDesktop(binaryPath, smokeDir, runId, port, label);
  try {
    const seeded = await waitForCondition(
      smokeDir,
      bus,
      proc,
      `${label} PrevRelease SW active`,
      (probe) =>
        probe.buildId === releases.PrevRelease.mainBuildId &&
        probe.activeWorkerVersion?.buildId === releases.PrevRelease.mainBuildId &&
        probe.cacheKeys.length > 0,
      LAUNCH_TIMEOUT_MS,
    );
    const lsWait = bus.waitReport("action:seed-ls", 10_000);
    await sendEval(smokeDir, buildSeedLsScript());
    const lsOutcome = await Promise.race([
      lsWait.then((report) => ({ kind: "report", report })),
      proc.exitPromise.then((exit) => ({ kind: "exit", exit })),
    ]);
    assert.equal(lsOutcome.kind, "report", `${label}: process exited while seeding localStorage`);

    // Reload /c once so PrevRelease SW actively controls the document before exit.
    await sendAction(smokeDir, "reload-c");
    const controlled = await waitForCondition(
      smokeDir,
      bus,
      proc,
      `${label} PrevRelease SW controlling /c`,
      (probe) =>
        probe.buildId === releases.PrevRelease.mainBuildId &&
        probe.hasController &&
        probe.controllerVersion?.buildId === releases.PrevRelease.mainBuildId &&
        probe.ls === LS_VALUE,
      ACTION_TIMEOUT_MS,
    );
    assertNoUpdateFailure(label, controlled);
    log(
      `${label}: PrevRelease (${releases.PrevRelease.tag ?? "prev"} / ${seeded.buildId.slice(0, 8)}) seeded with active SW controller + HttpOnly & JS cookies + localStorage`,
    );

    await new Promise((resolve) => setTimeout(resolve, 600));
    const exit = await proc.stopGracefully();
    assert.equal(exit.code, 0, `${label} exited with ${JSON.stringify(exit)}`);
  } catch (error) {
    await proc.stopGracefully();
    throw error;
  }
}

async function main() {
  const binaryPath = resolveBinaryPath();
  assert.ok(
    fs.existsSync(binaryPath),
    `Compiled desktop binary not found at ${binaryPath}. Run \`cargo build --locked --bin alook-desktop\` first.`,
  );

  const releases = parseBundlesArg();
  log(
    `loaded real web bundles: PrevRelease=${releases.PrevRelease.tag ?? "prev"} (${releases.PrevRelease.mainBuildId.slice(0, 8)}, schema=${releases.PrevRelease.schemaVersion}), N=${releases.N.mainBuildId.slice(0, 8)} (schema=${releases.N.schemaVersion}), Nplus1=${releases.Nplus1.mainBuildId.slice(0, 8)} (schema=${releases.Nplus1.schemaVersion})`,
  );

  const bus = createReportBus();
  const controller = createReleaseServerController(releases, bus);
  const server = await startDualStackServer((req, res) => {
    controller.handleRequest(req, res).catch((error) => {
      log(`HTTP handler error: ${error.stack || error}`);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end("internal error");
      }
    });
  });
  log(`listening on http://localhost:${server.port}`);

  const runDirs = [];
  let activeProcess = null;
  try {
    // =========================================================================
    // SUITE 1 (run1): Real PrevRelease -> HEAD Build N (same-stamp smooth web
    // upgrade), then Build N -> Build N+1 (REAL 426 schema N->N+1 + slow nav),
    // then Manual Reset Cache & Reload escape hatch (#room-42).
    // =========================================================================
    const run1Id = crypto.randomBytes(4).toString("hex");
    const run1Dir = createSmokeDir(run1Id);
    runDirs.push(run1Dir);
    const run1Stamp = path.join(run1Dir, "web-cache-stamp");

    await seedPrevRelease(
      binaryPath,
      run1Dir,
      run1Id,
      server.port,
      releases,
      bus,
      controller,
      "suite1-seed-prev",
    );
    assert.ok(fs.existsSync(run1Stamp), `suite1 seed did not persist ${run1Stamp}`);

    // Case 1b: Same Desktop stamp (NO Desktop auto-clear).
    controller.setRelease("PrevRelease", { seedCookies: false });
    controller.resetCounters();
    activeProcess = launchDesktop(
      binaryPath,
      run1Dir,
      run1Id,
      server.port,
      "suite1-launch2-smooth-upgrade",
    );

    const bootedPrev = await waitForCondition(
      run1Dir,
      bus,
      activeProcess,
      "Case 1b cached PrevRelease boot across restart",
      (probe) =>
        probe.buildId === releases.PrevRelease.mainBuildId &&
        probe.hasController &&
        probe.controllerVersion?.buildId === releases.PrevRelease.mainBuildId &&
        probe.href.includes("/c/me/"),
      LAUNCH_TIMEOUT_MS,
    );
    log(
      `Case 1b pre-upgrade confirmed: PrevRelease (${bootedPrev.buildId.slice(0, 8)}) controlled by SW (${bootedPrev.controllerVersion?.buildId?.slice(0, 8)}), cRequests=${controller.state.stats.cRequests}`,
    );

    controller.resetCounters();
    controller.setRelease("N", { seedCookies: false });
    await sendEval(run1Dir, "window.dispatchEvent(new Event('pointerdown')); window.dispatchEvent(new Event('online'));");
    await waitForCondition(
      run1Dir,
      bus,
      activeProcess,
      "Case 1b PrevRelease version check seeing Build N",
      () => controller.state.stats.versionRequests >= 1,
      ACTION_TIMEOUT_MS,
    );
    // Allow discoverDocumentUpdate() to finish parsing /version.json and storing availableBuildId
    // before triggering the real hide-to-tray transition.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await sendAction(run1Dir, "hide-window");
    let case1b = null;
    try {
      case1b = await waitForCondition(
        run1Dir,
        bus,
        activeProcess,
        "Case 1b hidden-window smooth upgrade PrevRelease -> Build N",
        (probe) =>
          probe.buildId === releases.N.mainBuildId &&
          probe.hasController &&
          probe.controllerVersion?.buildId === releases.N.mainBuildId,
        5_000,
      );
    } catch {
      // On headless Windows Server DWM, window.hide()/minimize() leaves visibilityState="visible",
      // so v0.1.108 intentionally keeps 0ms Cache-First and renders the real in-app Update badge.
      // Click the real daemon-update-badge -> AppUpdatePanel "Reload" button (reloadForLatestDocument).
      const checkProbe = await probeOnce(run1Dir, bus, activeProcess);
      if (checkProbe.visibilityState === "visible") {
        await sendAction(run1Dir, "show-window");
        await new Promise((resolve) => setTimeout(resolve, 300));
        const clickWait = bus.waitReport("action:click-app-update-reload", 10_000);
        await sendEval(run1Dir, buildClickAppUpdateReloadScript());
        const clickReport = await clickWait;
        assert.equal(
          clickReport.event,
          "probe",
          `Case 1b visible-window update button click failed: ${JSON.stringify(clickReport)}`,
        );
        log(
          `Case 1b: visibilityState remained visible after hide-window; clicked real in-app update UI (badge=${JSON.stringify(clickReport.badgeLabel)}, button=${JSON.stringify(clickReport.reloadText)})`,
        );
      }
      case1b = await waitForCondition(
        run1Dir,
        bus,
        activeProcess,
        "Case 1b smooth upgrade PrevRelease -> Build N",
        (probe) =>
          probe.buildId === releases.N.mainBuildId &&
          probe.hasController &&
          probe.controllerVersion?.buildId === releases.N.mainBuildId,
        ACTION_TIMEOUT_MS,
      );
    }
    assertNoUpdateFailure("Case 1b (PrevRelease -> Build N smooth same-stamp)", case1b);
    assertPreservedAuth(
      "Case 1b (PrevRelease -> Build N smooth same-stamp)",
      case1b,
      controller.state.lastPageCookieHeader,
    );
    log(
      `PASS Case 1b: real ${releases.PrevRelease.tag ?? "PrevRelease"} smoothly upgraded to Build N (${case1b.buildId.slice(0, 8)}) with same Desktop stamp, 0 errors, HttpOnly + JS cookies & localStorage intact`,
    );

    await new Promise((resolve) => setTimeout(resolve, 600));
    const exitRun1Launch2 = await activeProcess.stopGracefully();
    assert.equal(
      exitRun1Launch2.code,
      0,
      `suite1 launch2 exited with ${JSON.stringify(exitRun1Launch2)}`,
    );
    activeProcess = null;

    // Case 2: Real HEAD Self-Update Build N -> Build N+1 with REAL HTTP 426 (schema N -> N+1)
    // + 1.8s slow-navigation delay in a fresh visible Launch 3 with the SAME Desktop stamp.
    const nextSchema = releases.Nplus1.schemaVersion + 1;
    controller.resetCounters();
    controller.setRelease("N", { seedCookies: false });
    activeProcess = launchDesktop(
      binaryPath,
      run1Dir,
      run1Id,
      server.port,
      "suite1-launch3-426-and-reset",
    );
    const bootedBuildN = await waitForCondition(
      run1Dir,
      bus,
      activeProcess,
      "Case 2 pre-426 Build N active, hydrated & visible",
      (probe) =>
        probe.buildId === releases.N.mainBuildId &&
        probe.hasController &&
        probe.controllerVersion?.buildId === releases.N.mainBuildId &&
        probe.href.includes("/c/me/") &&
        probe.visibilityState === "visible",
      LAUNCH_TIMEOUT_MS,
    );
    assertNoUpdateFailure("Pre-Case 2 Build N", bootedBuildN);
    log(
      `Case 2 pre-426 confirmed: Build N (${bootedBuildN.buildId.slice(0, 8)}) controlled by SW (${bootedBuildN.controllerVersion?.buildId?.slice(0, 8)}), visibility=${bootedBuildN.visibilityState}`,
    );

    controller.resetCounters();
    controller.setRelease("Nplus1", {
      seedCookies: false,
      schemaBump426: {
        initialVersionRelease: "N",
        schemaVersion: nextSchema,
        buildId: releases.Nplus1.mainBuildId,
      },
      upgradeDelayMs: SLOW_UPGRADE_DELAY_MS,
    });
    await sendEval(run1Dir, REFETCH_ONLINE_SCRIPT);
    // In Chromium/WebView2, Build N's queued unregister() can finish right after N+1's
    // mount check (marking the registration uninstalled while N+1's active worker remains
    // navigator.serviceWorker.controller per W3C SW spec), so accept either controllerVersion
    // or activeWorkerVersion proving N+1's Service Worker is live.
    const case2 = await waitForCondition(
      run1Dir,
      bus,
      activeProcess,
      "Case 2 real 426 Build N -> Build N+1 upgrade",
      (probe) =>
        probe.buildId === releases.Nplus1.mainBuildId &&
        (probe.activeWorkerVersion?.buildId === releases.Nplus1.mainBuildId ||
          probe.controllerVersion?.buildId === releases.Nplus1.mainBuildId) &&
        !probe.overlayVisible,
      ACTION_TIMEOUT_MS,
    );
    assert.ok(
      controller.state.stats.returned426 >= 1,
      `Case 2: expected >=1 real HTTP 426 response, got ${controller.state.stats.returned426}`,
    );
    assert.ok(
      controller.state.stats.returnedBumpedVersion >= 1,
      `Case 2: expected >=1 bumped /version.json response, got ${controller.state.stats.returnedBumpedVersion}`,
    );
    assert.ok(
      controller.state.stats.slowUpgradeNavigations >= 1,
      `Case 2: expected >=1 slow __alook_schema_update navigation, got ${controller.state.stats.slowUpgradeNavigations}`,
    );
    assertNoUpdateFailure("Case 2 (real 426 Build N -> Build N+1)", case2);
    assertPreservedAuth(
      "Case 2 (real 426 Build N -> Build N+1)",
      case2,
      controller.state.lastPageCookieHeader,
    );
    log(
      `PASS Case 2: real 426 (schema ${releases.N.schemaVersion}->${nextSchema}, 426s=${controller.state.stats.returned426}, slowNav=${controller.state.stats.slowUpgradeNavigations}) upgraded Build N -> Build N+1 (${case2.buildId.slice(0, 8)}) with 0 failures & auth intact`,
    );

    // Case 3: Manual Reset Cache & Reload escape hatch from 200-OK trapped SW shell at /c/me/bots?trap=1#room-42 -> real Build N+1.
    await waitForCondition(
      run1Dir, bus, activeProcess, "Case 3 pre-trap Build N+1 SW settled",
      (probe) => probe.installingState === null && probe.waitingState === null, 10_000,
    );
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const reportId = `action:arm-trap-${attempt}`;
      const ackWait = bus.waitReport(reportId, 10_000);
      await sendEval(run1Dir, buildArmTrapFragmentScript(reportId));
      const ack = await Promise.race([
        ackWait.then((report) => ({ kind: "report", report })),
        activeProcess.exitPromise.then((exit) => ({ kind: "exit", exit })),
      ]).catch(() => ({ kind: "timeout" }));
      if (ack.kind === "exit") throw new Error(`Desktop exited while arming Case 3 trap (${JSON.stringify(ack.exit)})`);
      if (ack.kind === "report" && ack.report.event === "probe") break;
      log(`Case 3 arm-trap attempt ${attempt} did not confirm (${JSON.stringify(ack)}); retrying`);
    }
    const trapped = await waitForCondition(
      run1Dir,
      bus,
      activeProcess,
      "Case 3 trapped 200-OK SW shell at #room-42",
      (probe) =>
        probe.buildId === "TRAPPED_STALE_SHELL" &&
        probe.hash === FRAGMENT &&
        probe.hasController &&
        Boolean(probe.controllerScriptURL?.endsWith("/trap-sw.js")) &&
        probe.cacheKeys.includes(TRAP_CACHE),
      ACTION_TIMEOUT_MS,
    );
    assert.equal(trapped.ls, LS_VALUE, "Case 3 trapped page missing localStorage");

    controller.resetCounters();
    log("triggering real Reset Cache & Reload menu handler via trigger-reset");
    writeTriggerAtomic(path.join(run1Dir, "trigger-reset"), "1");
    const case3 = await waitForCondition(
      run1Dir,
      bus,
      activeProcess,
      "Case 3 escape from trapped SW shell to real Build N+1",
      (probe) =>
        probe.buildId === releases.Nplus1.mainBuildId &&
        !probe.cacheKeys.includes(TRAP_CACHE) &&
        !probe.controllerScriptURL?.endsWith("/trap-sw.js"),
      ACTION_TIMEOUT_MS,
    );
    assert.equal(
      case3.hash,
      FRAGMENT,
      `Case 3 did not preserve fragment ${FRAGMENT}: ${JSON.stringify(case3)}`,
    );
    assertNoUpdateFailure("Case 3 (manual Reset Cache & Reload)", case3);
    assertPreservedAuth(
      "Case 3 (manual Reset Cache & Reload)",
      case3,
      controller.state.lastPageCookieHeader,
    );
    log(
      `PASS Case 3: manual Reset Cache & Reload escaped 200-OK trapped SW shell to real Build N+1 (${case3.buildId.slice(0, 8)}), preserved ${FRAGMENT} + HttpOnly & JS cookies + localStorage`,
    );

    const exitRun1 = await activeProcess.stopGracefully();
    assert.equal(exitRun1.code, 0, `suite1 launch3 exited with ${JSON.stringify(exitRun1)}`);
    activeProcess = null;

    // =========================================================================
    // SUITE 2 (run2): Real PrevRelease -> HEAD Build Nplus1 via Desktop binary
    // upgrade auto-clear (stale web-cache-stamp 0.0.1:1).
    // =========================================================================
    const run2Id = crypto.randomBytes(4).toString("hex");
    const run2Dir = createSmokeDir(run2Id);
    runDirs.push(run2Dir);
    const run2Stamp = path.join(run2Dir, "web-cache-stamp");

    await seedPrevRelease(
      binaryPath,
      run2Dir,
      run2Id,
      server.port,
      releases,
      bus,
      controller,
      "suite2-seed-prev",
    );
    assert.ok(fs.existsSync(run2Stamp), `suite2 seed did not persist ${run2Stamp}`);

    controller.setRelease("Nplus1", { seedCookies: false });
    controller.resetCounters();
    fs.writeFileSync(run2Stamp, "0.0.1:1");

    activeProcess = launchDesktop(
      binaryPath,
      run2Dir,
      run2Id,
      server.port,
      "suite2-launch2-desktop-upgrade-autoclear",
    );
    const case1a = await waitForCondition(
      run2Dir,
      bus,
      activeProcess,
      "Case 1a Desktop upgrade auto-clear PrevRelease -> HEAD Nplus1",
      (probe) => probe.buildId !== null,
      LAUNCH_TIMEOUT_MS,
    );
    assert.equal(
      case1a.buildId,
      releases.Nplus1.mainBuildId,
      `Case 1a (Desktop upgrade auto-clear): expected immediate HEAD Nplus1 (${releases.Nplus1.mainBuildId}), got ${case1a.buildId} (probe=${JSON.stringify(case1a)})`,
    );
    assert.notEqual(
      case1a.controllerVersion?.buildId,
      releases.PrevRelease.mainBuildId,
      "Case 1a: stale PrevRelease SW still controlling page after Desktop upgrade auto-clear",
    );
    assertNoUpdateFailure("Case 1a (Desktop upgrade auto-clear)", case1a);
    assertPreservedAuth(
      "Case 1a (Desktop upgrade auto-clear)",
      case1a,
      controller.state.lastPageCookieHeader,
    );
    const updatedStamp = fs.readFileSync(run2Stamp, "utf8").trim();
    assert.notEqual(updatedStamp, "0.0.1:1", "Case 1a did not update web-cache-stamp");
    log(
      `PASS Case 1a: Desktop upgrade auto-clear cleared real ${releases.PrevRelease.tag ?? "PrevRelease"} SW/CacheStorage before /c, landed directly on HEAD Nplus1 (${case1a.buildId.slice(0, 8)}), updated stamp=${updatedStamp}, preserved HttpOnly + JS cookies & localStorage`,
    );

    const exitRun2 = await activeProcess.stopGracefully();
    assert.equal(exitRun2.code, 0, `suite2 launch2 exited with ${JSON.stringify(exitRun2)}`);
    activeProcess = null;

    log("ALL REAL DESKTOP CROSS-VERSION UPGRADE MATRIX CHECKS PASSED (Cases 1a, 1b, 2, 3)");
  } finally {
    if (activeProcess) {
      try {
        await activeProcess.stopGracefully();
      } catch {
        activeProcess.child.kill("SIGKILL");
      }
    }
    await server.close();
    for (const dir of runDirs) {
      removeSmokeDir(dir);
    }
  }
}

main().catch((error) => {
  console.error(`[desktop-webview-smoke] FAILED: ${error.stack || error}`);
  process.exit(1);
});
