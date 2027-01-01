import { spawn, type ChildProcess, type spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildHeadlessBrowserArgs,
  captureLocalPagePreview,
  captureLocalSlidesPreview,
  cleanupActivePreviewChildrenOnExit,
  defaultPreviewTimeoutMs,
  findLocalBrowser,
  isAllowedPreviewRequestUrl,
  killPreviewChildOnExit,
  parseDevToolsActivePort,
  registerActivePreviewChild,
  resolveDevToolsStartupTimeoutMs,
  resolvePageTargetWsUrl,
  startLocalLivePreview,
  startLocalSlidesCoverServer,
  waitForDevToolsPort,
  writeLocalPagePreviewFile,
} from "./page-local-preview";

describe("findLocalBrowser", () => {
  it("honors ALOOK_PAGE_BROWSER_PATH and OPEN_ARTIFACT_CHROME and fails fast if missing", () => {
    expect(findLocalBrowser("linux", { ALOOK_PAGE_BROWSER_PATH: "/custom/chrome" }, p => p === "/custom/chrome")).toBe("/custom/chrome");
    expect(findLocalBrowser("linux", { OPEN_ARTIFACT_CHROME: "/oa/chrome" }, p => p === "/oa/chrome")).toBe("/oa/chrome");
    expect(() => findLocalBrowser("linux", { ALOOK_PAGE_BROWSER_PATH: "/missing/chrome" }, () => false)).toThrow("does not exist");
  });

  it("discovers standard macOS, Linux, and Windows browsers or returns null when absent", () => {
    expect(findLocalBrowser("darwin", {}, p => p.includes("Google Chrome.app"))).toContain("Google Chrome");
    expect(findLocalBrowser("linux", { PATH: "/usr/local/bin" }, p => p === "/usr/local/bin/chromium")).toBe("/usr/local/bin/chromium");
    expect(findLocalBrowser("win32", { PROGRAMFILES: "C:\\Program Files" }, p => p.endsWith("msedge.exe"))).toContain("msedge.exe");
    expect(findLocalBrowser("linux", { PATH: "" }, () => false)).toBeNull();
  });
});

describe("parseDevToolsActivePort", () => {
  it("parses LF, CRLF, and BOM-prefixed DevToolsActivePort contents", () => {
    expect(parseDevToolsActivePort("51234\n/devtools/browser/abc-123\n")).toBe(51234);
    expect(parseDevToolsActivePort("54321\r\n/devtools/browser/def-456\r\n")).toBe(54321);
    expect(parseDevToolsActivePort("\uFEFF9222\r\n/devtools/browser/ghi-789")).toBe(9222);
  });

  it("rejects partial writes, out-of-range ports, and malformed paths", () => {
    expect(parseDevToolsActivePort("")).toBeNull();
    expect(parseDevToolsActivePort("51234")).toBeNull();
    expect(parseDevToolsActivePort("51234\n")).toBeNull();
    expect(parseDevToolsActivePort("0\n/devtools/browser/abc")).toBeNull();
    expect(parseDevToolsActivePort("65536\n/devtools/browser/abc")).toBeNull();
    expect(parseDevToolsActivePort("51234\nnot-a-ws-path")).toBeNull();
  });
});

describe("resolveDevToolsStartupTimeoutMs", () => {
  it("preserves caller timeout budgets above 15_000ms instead of clamping", () => {
    expect(resolveDevToolsStartupTimeoutMs(25_000)).toBe(25_000);
    expect(resolveDevToolsStartupTimeoutMs(35_000)).toBe(35_000);
    expect(resolveDevToolsStartupTimeoutMs(45_000, 44_250)).toBe(44_250);
  });

  it("caps to the remaining deadline and floors non-positive or non-finite budgets to 1ms", () => {
    expect(resolveDevToolsStartupTimeoutMs(25_000, 8_500.9)).toBe(8_500);
    expect(resolveDevToolsStartupTimeoutMs(25_000, 0)).toBe(1);
    expect(resolveDevToolsStartupTimeoutMs(25_000, -50)).toBe(1);
    expect(resolveDevToolsStartupTimeoutMs(Number.NaN)).toBe(1);
  });
});

describe("waitForDevToolsPort", () => {
  function createFakeChild(overrides: { pid?: number; exitCode?: number | null; signalCode?: NodeJS.Signals | null; killed?: boolean } = {}) {
    const emitter = new EventEmitter();
    const stderr = new EventEmitter();
    return {
      child: Object.assign(emitter, {
        stderr,
        pid: overrides.pid,
        exitCode: overrides.exitCode ?? null,
        signalCode: overrides.signalCode ?? null,
        killed: overrides.killed ?? false,
      }) as unknown as Parameters<typeof waitForDevToolsPort>[0],
      emitter,
      stderr,
    };
  }

  it("discovers the port from DevToolsActivePort when stderr stays empty", async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), "alook-devtools-port-"));
    try {
      const { child, emitter, stderr } = createFakeChild();
      const portPromise = waitForDevToolsPort(child, 2_000, { userDataDir, pollIntervalMs: 15 });

      // Simulate an incomplete initial write followed by the complete CRLF file written on Windows.
      setTimeout(() => {
        void writeFile(join(userDataDir, "DevToolsActivePort"), "491");
      }, 20);
      setTimeout(() => {
        void writeFile(join(userDataDir, "DevToolsActivePort"), "49152\r\n/devtools/browser/win-id\r\n");
      }, 60);

      await expect(portPromise).resolves.toBe(49152);
      expect(stderr.listenerCount("data")).toBe(0);
      expect(emitter.listenerCount("error")).toBe(0);
      expect(emitter.listenerCount("exit")).toBe(0);
    } finally {
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("discovers the port from piped stderr even if DevToolsActivePort never appears", async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), "alook-devtools-stderr-"));
    try {
      const { child, emitter, stderr } = createFakeChild();
      const portPromise = waitForDevToolsPort(child, 2_000, { userDataDir, pollIntervalMs: 15 });

      stderr.emit("data", Buffer.from("DevTools listening on ws://127.0.0.1:9333/devtools/browser/unix-id\n"));

      await expect(portPromise).resolves.toBe(9333);
      expect(stderr.listenerCount("data")).toBe(0);
      expect(emitter.listenerCount("error")).toBe(0);
      expect(emitter.listenerCount("exit")).toBe(0);
    } finally {
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("cleans up listeners and stops polling on early exit, spawn error, and timeout", async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), "alook-devtools-cleanup-"));
    try {
      const exitCase = createFakeChild();
      const exitPromise = waitForDevToolsPort(exitCase.child, 2_000, { userDataDir, pollIntervalMs: 15 });
      exitCase.emitter.emit("exit", 1, null);
      await expect(exitPromise).rejects.toThrow("exited early (1)");
      expect(exitCase.stderr.listenerCount("data")).toBe(0);
      expect(exitCase.emitter.listenerCount("error")).toBe(0);
      expect(exitCase.emitter.listenerCount("exit")).toBe(0);

      const errorCase = createFakeChild();
      const errorPromise = waitForDevToolsPort(errorCase.child, 2_000, { userDataDir, pollIntervalMs: 15 });
      errorCase.emitter.emit("error", new Error("ENOENT"));
      await expect(errorPromise).rejects.toThrow("Failed to launch headless browser: ENOENT");
      expect(errorCase.stderr.listenerCount("data")).toBe(0);
      expect(errorCase.emitter.listenerCount("error")).toBe(0);
      expect(errorCase.emitter.listenerCount("exit")).toBe(0);

      const timeoutCase = createFakeChild();
      const timeoutPromise = waitForDevToolsPort(timeoutCase.child, 60, { userDataDir, pollIntervalMs: 15 });
      await expect(timeoutPromise).rejects.toThrow("Timed out waiting for headless browser DevTools");
      expect(timeoutCase.stderr.listenerCount("data")).toBe(0);
      expect(timeoutCase.emitter.listenerCount("error")).toBe(0);
      expect(timeoutCase.emitter.listenerCount("exit")).toBe(0);
    } finally {
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("honors a 25_000ms DevTools startup budget past 15_000ms and rejects at the full budget", async () => {
    vi.useFakeTimers();
    try {
      const slowStart = createFakeChild({ pid: 9001 });
      const slowStartPromise = waitForDevToolsPort(
        slowStart.child,
        resolveDevToolsStartupTimeoutMs(25_000),
        { browserPath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" },
      );

      await vi.advanceTimersByTimeAsync(18_000);
      slowStart.stderr.emit("data", Buffer.from("DevTools listening on ws://127.0.0.1:9444/devtools/browser/slow-win\n"));
      await expect(slowStartPromise).resolves.toBe(9444);

      const hungStart = createFakeChild({ pid: 9002 });
      const hungPromise = waitForDevToolsPort(
        hungStart.child,
        resolveDevToolsStartupTimeoutMs(25_000),
        { browserPath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" },
      );
      const rejection = expect(hungPromise).rejects.toThrow(
        /Timed out waiting for headless browser DevTools after 25000ms \(budget=25000ms, browser="C:\\\\Program Files\\\\Google\\\\Chrome\\\\Application\\\\chrome\.exe", devToolsActivePort=not-configured, child=running\(pid=9002, exitCode=null, signal=null, killed=false\), stderr=<empty>\)/,
      );
      await vi.advanceTimersByTimeAsync(25_000);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it("includes browser path, elapsed ms, DevToolsActivePort state, child state, and stderr on timeout", async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), "alook-devtools-diag-"));
    try {
      await writeFile(join(userDataDir, "Local State"), "{}");

      const missingCase = createFakeChild({ pid: 4242 });
      const missingErr = await waitForDevToolsPort(missingCase.child, 60, {
        userDataDir,
        pollIntervalMs: 15,
        browserPath: "/opt/chrome/chrome",
      }).catch((err: unknown) => err);
      expect(missingErr).toBeInstanceOf(Error);
      const missingMsg = (missingErr as Error).message;
      expect(missingMsg).toMatch(/Timed out waiting for headless browser DevTools after \d+ms/);
      expect(missingMsg).toContain("budget=60ms");
      expect(missingMsg).toContain('browser="/opt/chrome/chrome"');
      expect(missingMsg).toMatch(/devToolsActivePort=missing\(profileEntries=1, polls=\d+\)/);
      expect(missingMsg).toContain("child=running(pid=4242, exitCode=null, signal=null, killed=false)");
      expect(missingMsg).toContain("stderr=<empty>");

      await writeFile(join(userDataDir, "DevToolsActivePort"), "");
      const emptyCase = createFakeChild({ pid: 4243 });
      const emptyErr = await waitForDevToolsPort(emptyCase.child, 50, {
        userDataDir,
        pollIntervalMs: 15,
        browserPath: "/opt/chrome/chrome",
      }).catch((err: unknown) => err);
      expect((emptyErr as Error).message).toMatch(/devToolsActivePort=empty\(polls=\d+\)/);

      await writeFile(join(userDataDir, "DevToolsActivePort"), "491");
      const partialCase = createFakeChild({ pid: 4244, killed: true });
      const partialPromise = waitForDevToolsPort(partialCase.child, 50, {
        userDataDir,
        pollIntervalMs: 15,
        browserPath: "/opt/chrome/chrome",
      });
      partialCase.stderr.emit("data", Buffer.from("gpu init warning\n"));
      const partialErr = await partialPromise.catch((err: unknown) => err);
      const partialMsg = (partialErr as Error).message;
      expect(partialMsg).toMatch(/devToolsActivePort=unparseable\(3B: "491", polls=\d+\)/);
      expect(partialMsg).toContain("child=killed(pid=4244, exitCode=null, signal=null, killed=true)");
      expect(partialMsg).toContain('stderr="gpu init warning"');
    } finally {
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("rescues a valid DevToolsActivePort written between the last poll and timeout", async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), "alook-devtools-final-check-"));
    try {
      const { child, emitter, stderr } = createFakeChild({ pid: 4246 });
      const portPromise = waitForDevToolsPort(child, 60, {
        userDataDir,
        pollIntervalMs: 5_000,
        browserPath: "/opt/chrome/chrome",
      });

      setTimeout(() => {
        void writeFile(join(userDataDir, "DevToolsActivePort"), "51234\r\n/devtools/browser/late-write\r\n");
      }, 20);

      await expect(portPromise).resolves.toBe(51234);
      expect(stderr.listenerCount("data")).toBe(0);
      expect(emitter.listenerCount("error")).toBe(0);
      expect(emitter.listenerCount("exit")).toBe(0);
    } finally {
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("rejects immediately when the child process has already exited before waiting", async () => {
    const exitedCase = createFakeChild({ pid: 4245, exitCode: 21 });
    const started = Date.now();
    await expect(
      waitForDevToolsPort(exitedCase.child, 10_000, { browserPath: "/opt/chrome/chrome" }),
    ).rejects.toThrow(/Headless browser exited early \(21\).*browser="\/opt\/chrome\/chrome"/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("Headless preview SSRF & static server hardening (RedTeam #11)", () => {
  it("locks CDP Fetch requests to the static server origin plus data/blob/about:blank", () => {
    const allowedOrigin = "http://127.0.0.1:43210";
    expect(isAllowedPreviewRequestUrl("http://127.0.0.1:43210/", allowedOrigin)).toBe(true);
    expect(isAllowedPreviewRequestUrl("http://127.0.0.1:43210/assets/app.js", allowedOrigin)).toBe(true);
    expect(isAllowedPreviewRequestUrl("data:image/png;base64,AAAA", allowedOrigin)).toBe(true);
    expect(isAllowedPreviewRequestUrl("blob:http://127.0.0.1:43210/abc", allowedOrigin)).toBe(true);
    expect(isAllowedPreviewRequestUrl("about:blank", allowedOrigin)).toBe(true);

    for (const blocked of [
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1:9999/secret",
      "http://localhost:43210/",
      "https://evil.example/exfil.png",
      "file:///etc/passwd",
      "ws://127.0.0.1:9222/devtools/browser",
    ]) {
      expect(isAllowedPreviewRequestUrl(blocked, allowedOrigin)).toBe(false);
    }
  });

  it("enforces GET/HEAD, exact Host header, and restrictive CSP on startLocalLivePreview", async () => {
    const dir = await mkdtemp(join(tmpdir(), "alook-preview-ssrf-"));
    try {
      await writeFile(join(dir, "index.html"), "<html><body>Hello</body></html>");
      const { port, close } = await startLocalLivePreview(dir, 1);
      try {
        const okRes = await fetch(`http://127.0.0.1:${port}/`);
        expect(okRes.status).toBe(200);
        expect(okRes.headers.get("content-security-policy")).toBe(
          "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; frame-src 'self'; "
            + "worker-src 'none'; child-src 'none'; form-action 'none'; object-src 'none'; base-uri 'self'; "
            + `connect-src 'self' ws://127.0.0.1:${port}`,
        );
        expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");

        const headRes = await fetch(`http://127.0.0.1:${port}/`, { method: "HEAD" });
        expect(headRes.status).toBe(200);
        expect(await headRes.text()).toBe("");

        const postRes = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "x" });
        expect(postRes.status).toBe(405);
        expect(postRes.headers.get("allow")).toBe("GET, HEAD");

        const httpMod = await import("node:http");
        const badHostStatus = await new Promise<number>((resolve, reject) => {
          const req = httpMod.request(
            { host: "127.0.0.1", port, path: "/", headers: { Host: "evil.example" } },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", reject);
          req.end();
        });
        expect(badHostStatus).toBe(403);
      } finally {
        await close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("defaultPreviewTimeoutMs", () => {
  it("gives Windows cold browser startup a 45s default while preserving 35s on POSIX", () => {
    expect(defaultPreviewTimeoutMs("win32")).toBe(45_000);
    expect(defaultPreviewTimeoutMs("darwin")).toBe(35_000);
    expect(defaultPreviewTimeoutMs("linux")).toBe(35_000);
  });
});

describe("resolvePageTargetWsUrl", () => {
  it("retries until a page target appears and includes diagnostics on timeout or early child exit", async () => {
    let calls = 0;
    const wsUrl = await resolvePageTargetWsUrl(9222, Date.now() + 2_000, {
      pollIntervalMs: 10,
      fetchImpl: (async () => {
        calls += 1;
        if (calls === 1) return Response.json([{ type: "browser" }]);
        return Response.json([{ type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1" }]);
      }) as typeof fetch,
    });
    expect(wsUrl).toBe("ws://127.0.0.1:9222/devtools/page/1");
    expect(calls).toBe(2);

    const exitedChild = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), pid: 7777, exitCode: 1, signalCode: null, killed: false });
    await expect(
      resolvePageTargetWsUrl(9222, Date.now() + 5_000, {
        child: exitedChild as unknown as Parameters<typeof waitForDevToolsPort>[0],
        pollIntervalMs: 10,
        fetchImpl: (async () => Response.json([])) as typeof fetch,
      }),
    ).rejects.toThrow(/Headless browser exited while locating page target \(1\).*port=9222/);

    const runningChild = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), pid: 7778, exitCode: null, signalCode: null, killed: false });
    await expect(
      resolvePageTargetWsUrl(9223, Date.now() + 50, {
        child: runningChild as unknown as Parameters<typeof waitForDevToolsPort>[0],
        pollIntervalMs: 10,
        fetchImpl: (async () => Response.json([{ type: "service_worker" }])) as typeof fetch,
      }),
    ).rejects.toThrow(/Timed out locating headless browser page target.*port=9223.*targets\(1: \[service_worker\]\).*pid=7778/);
  });
});

describe("captureLocalPagePreview", () => {
  it("renders a local generic page directory into a valid 16:10 raster cover when a local browser is installed", async () => {
    const browserPath = findLocalBrowser();
    if (!browserPath) return;

    const dir = await mkdtemp(join(tmpdir(), "alook-local-preview-"));
    try {
      await writeFile(join(dir, ".artifact.json"), JSON.stringify({ type: "page", title: "Local Preview Test" }));
      await writeFile(
        join(dir, "index.html"),
        '<!doctype html><html><body style="margin:0;height:800px;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;font:700 42px sans-serif"><h1>Pre-Upload Local Cover</h1></body></html>',
      );
      const previewTimeoutMs = process.platform === "win32" ? 60_000 : 35_000;
      const preview = await captureLocalPagePreview(dir, { browserPath, settleMs: 150, timeoutMs: previewTimeoutMs });
      expect(preview.type).toBe("page");
      expect(preview.contentType).toBe("image/png");
      expect(preview.width).toBe(1280);
      expect(preview.height).toBe(800);
      expect(preview.data.byteLength).toBeGreaterThan(1000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, process.platform === "win32" ? 75_000 : 40_000);

  it("rejects an empty static page directory before launching a browser", async () => {
    const dir = await mkdtemp(join(tmpdir(), "alook-local-invalid-"));
    try {
      await expect(captureLocalPagePreview(dir, { browserPath: "/missing/chrome" })).rejects.toThrow("index.html");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces upload archiveKeeps boundary on static preview (blocks .env, .git, node_modules, .artifact.json; allows normal assets)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "alook-local-boundary-"));
    await mkdir(join(dir, ".git"), { recursive: true });
    await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, ".artifact.json"), JSON.stringify({ type: "page", title: "Boundary Test" }));
    await writeFile(join(dir, "index.html"), "<h1>OK</h1>");
    await writeFile(join(dir, "assets", "app.js"), "console.log('ok');");
    await writeFile(join(dir, ".env"), "SECRET_MARKER=1");
    await writeFile(join(dir, ".git", "config"), "[core]\n");
    await writeFile(join(dir, "node_modules", "pkg", "index.js"), "excluded");

    const { port, close } = await startLocalLivePreview(dir, 1);
    try {
      const okHtml = await fetch(`http://127.0.0.1:${port}/`);
      expect(okHtml.status).toBe(200);
      expect(await okHtml.text()).toContain("<h1>OK</h1>");

      const okAsset = await fetch(`http://127.0.0.1:${port}/assets/app.js`);
      expect(okAsset.status).toBe(200);
      expect(await okAsset.text()).toContain("console.log('ok')");

      for (const blocked of ["/.env", "/.git/config", "/node_modules/pkg/index.js", "/.artifact.json"]) {
        const res = await fetch(`http://127.0.0.1:${port}${blocked}`);
        expect(res.status, blocked).toBe(404);
      }

      if (process.platform !== "win32") {
        const externalDir = await mkdtemp(join(tmpdir(), "alook-local-canary-"));
        try {
          await writeFile(join(externalDir, "canary.txt"), "CANARY_OUTSIDE_ROOT");
          await symlink(externalDir, join(dir, "linked"));
          const escaped = await fetch(`http://127.0.0.1:${port}/linked/canary.txt`);
          expect(escaped.status).toBe(404);
        } finally {
          await rm(externalDir, { recursive: true, force: true });
        }
      }
    } finally {
      await close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("scrubs Alook secret env vars before spawning the preview browser", async () => {
    const dir = await mkdtemp(join(tmpdir(), "alook-preview-env-"));
    const dumpPath = join(dir, "env.json");
    const scriptPath = join(dir, "dump-env.mjs");
    const browserBin = join(dir, "fake-browser.sh");
    await writeFile(join(dir, "index.html"), "<!doctype html><title>x</title>");
    await writeFile(scriptPath, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify(process.env)); process.exit(1);\n`);
    await writeFile(browserBin, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}"\n`);
    await chmod(browserBin, 0o755);
    const secrets = ["ALOOK_MACHINE_KEY", "alook_machine_key", "ALOOK_ACCESS_CODE", "ALOOK_PROXY_TOKEN_FILE", "ALOOK_LOCAL_BRIDGE_TOKEN_PATH", "npm_config_package"];
    for (const key of secrets) vi.stubEnv(key, `secret_${key}`);
    try {
      await expect(captureLocalPagePreview(dir, { browserPath: browserBin, timeoutMs: 2_000 })).rejects.toThrow();
      const childEnv = JSON.parse(await readFile(dumpPath, "utf8")) as Record<string, string>;
      for (const key of secrets) expect(childEnv).not.toHaveProperty(key);
      expect(childEnv.PATH).toBeTruthy();
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("captureLocalSlidesPreview", () => {
  it("serves Slide 1 HTML, bundled Caveat woff2, and safe local assets on loopback with strict CSP", async () => {
    const assetsDir = await mkdtemp(join(tmpdir(), "alook-slides-assets-"));
    try {
      const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=", "base64");
      await writeFile(join(assetsDir, "hero.png"), png1x1);
      const { server, port } = await startLocalSlidesCoverServer("<!doctype html><html><body>Slide 1</body></html>", assetsDir);
      try {
        const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
        expect(htmlRes.status).toBe(200);
        expect(htmlRes.headers.get("content-security-policy")).toBe(
          "default-src 'self' data: blob: 'unsafe-inline'; connect-src 'none'; frame-src 'none'; worker-src 'none'; child-src 'none'; form-action 'none'; object-src 'none'; base-uri 'self'",
        );
        expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await htmlRes.text()).toContain("Slide 1");

        const fontRes = await fetch(`http://127.0.0.1:${port}/__fonts/caveat-latin.woff2`);
        expect(fontRes.status).toBe(200);
        expect(fontRes.headers.get("content-type")).toBe("font/woff2");
        expect((await fontRes.arrayBuffer()).byteLength).toBeGreaterThan(10_000);

        const fontHead = await fetch(`http://127.0.0.1:${port}/__fonts/caveat-latin.woff2`, { method: "HEAD" });
        expect(fontHead.status).toBe(200);

        const assetRes = await fetch(`http://127.0.0.1:${port}/assets/hero.png`);
        expect(assetRes.status).toBe(200);
        expect(assetRes.headers.get("content-type")).toBe("image/png");

        const badAsset = await fetch(`http://127.0.0.1:${port}/assets/..evil.png`);
        expect(badAsset.status).toBe(404);

        const postRes = await fetch(`http://127.0.0.1:${port}/`, { method: "POST" });
        expect(postRes.status).toBe(405);
      } finally {
        await new Promise<void>(r => server.close(() => r()));
      }
    } finally {
      await rm(assetsDir, { recursive: true, force: true });
    }
  });

  it("renders Slide 1 of a local Markdown deck with Caveat accent into a valid 16:10 raster cover when a local browser is installed", async () => {
    const browserPath = findLocalBrowser();
    if (!browserPath) return;

    const previewTimeoutMs = process.platform === "win32" ? 60_000 : 35_000;
    const preview = await captureLocalSlidesPreview(
      {
        markdown: "<!-- theme: alook-light -->\n<!-- kicker: Offline Test -->\n\n# Ship *Caveat* Cover\n\n---\n\n## Slide 2",
        title: "Slides Cover Test",
      },
      { browserPath, settleMs: 150, timeoutMs: previewTimeoutMs },
    );
    expect(preview.type).toBe("slides");
    expect(preview.contentType).toBe("image/png");
    expect(preview.width).toBe(1280);
    expect(preview.height).toBe(800);
    expect(preview.data.byteLength).toBeGreaterThan(1000);
  }, process.platform === "win32" ? 75_000 : 40_000);

  it("isolates headless preview browser args (no --disable-popup-blocking, <-loopback> proxy bypass scoped to previewPort) and blocks worker/meta-refresh escapes to other loopback ports (RedTeam P2-9)", async () => {
    const args = buildHeadlessBrowserArgs({ userDataDir: "/tmp/p", width: 1280, height: 800, previewPort: 41234 });
    expect(args).not.toContain("--disable-popup-blocking");
    expect(args).toContain("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1");
    expect(args).toContain("--proxy-server=http://127.0.0.1:1");

    const browserPath = findLocalBrowser();
    if (browserPath) {
      const trapHits: string[] = [];
      const previewHits: string[] = [];
      const trapServer = createServer((req, res) => {
        trapHits.push(req.url ?? "/");
        res.statusCode = 200;
        res.end("leaked");
      });
      const plainPreviewServer = createServer((req, res) => {
        previewHits.push(req.url ?? "/");
        res.statusCode = 200;
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(`<!doctype html><html><head><meta http-equiv="refresh" content="0;url=http://127.0.0.1:${trapPort}/leak-meta"></head><body><h1>Plain</h1><script>
          const w = new Worker(URL.createObjectURL(new Blob([
            'fetch("http://127.0.0.1:${trapPort}/leak-worker").catch(() => {});'
          ], { type: "application/javascript" })));
          void w;
        </script></body></html>`);
      });
      await new Promise<void>(r => trapServer.listen(0, "127.0.0.1", r));
      const trapPort = (trapServer.address() as { port: number }).port;
      await new Promise<void>(r => plainPreviewServer.listen(0, "127.0.0.1", r));
      const previewPort = (plainPreviewServer.address() as { port: number }).port;
      const dir = await mkdtemp(join(tmpdir(), "alook-preview-isolation-"));
      const profileDir = join(dir, "profile");
      const pageDir = join(dir, "page");
      try {
        // 1. Direct browser-process isolation test (no CSP, no CDP Fetch.enable): only <-loopback>;127.0.0.1:previewPort stops meta-refresh and Blob Worker from reaching trapPort.
        const launchArgs = [
          ...buildHeadlessBrowserArgs({ userDataDir: profileDir, width: 800, height: 600, previewPort }).filter(a => a !== "about:blank"),
          `http://127.0.0.1:${previewPort}/`,
        ];
        const child = spawn(browserPath, launchArgs, { stdio: "ignore" });
        try {
          await vi.waitFor(() => expect(previewHits.length).toBeGreaterThan(0), { timeout: 10_000 });
          await new Promise(r => setTimeout(r, 600));
        } finally {
          child.kill("SIGKILL");
        }
        expect(trapHits).toEqual([]);

        // 2. End-to-end captureLocalPagePreview still renders cleanly with <-loopback>;127.0.0.1:<previewPort>.
        await mkdir(pageDir, { recursive: true });
        await writeFile(join(pageDir, "index.html"), "<!doctype html><html><body><h1>Isolated Preview</h1></body></html>");
        const preview = await captureLocalPagePreview(pageDir, {
          browserPath,
          settleMs: 150,
          timeoutMs: process.platform === "win32" ? 60_000 : 35_000,
        });
        expect(preview.contentType).toBe("image/png");
        expect(preview.data.byteLength).toBeGreaterThan(1000);
      } finally {
        await new Promise<void>(r => plainPreviewServer.close(() => r()));
        await new Promise<void>(r => trapServer.close(() => r()));
        await rm(dir, { recursive: true, force: true });
      }
    }
    expect(args).toContain("--proxy-bypass-list=<-loopback>;127.0.0.1:41234");
  }, process.platform === "win32" ? 75_000 : 40_000);

  it("serves local live HTTP+WS backend and 2-player split viewport for page preview --players 2", async () => {
    const { default: WsClient } = await import("ws");
    const dir = await mkdtemp(join(tmpdir(), "alook-live-preview-2p-"));
    await writeFile(join(dir, "index.html"), "<!doctype html><script src='/_alook/sdk.js'></script><h1>Duel</h1>");
    const live = await startLocalLivePreview(dir, 2);
    const base = `http://127.0.0.1:${live.port}`;
    const wsBase = `ws://127.0.0.1:${live.port}`;
    type LiveWsHandle = { ws: InstanceType<typeof WsClient>; msgs: Record<string, unknown>[] };
    const openWs = (path: string) => new Promise<LiveWsHandle>(
      (resolve, reject) => {
        const ws = new WsClient(`${wsBase}${path}`);
        const msgs: Record<string, unknown>[] = [];
        ws.on("message", (d) => {
          const txt = String(d);
          if (txt !== "pong") msgs.push(JSON.parse(txt));
        });
        ws.once("open", () => resolve({ ws, msgs }));
        ws.once("error", reject);
      },
    );
    try {
      const splitRes = await fetch(`${base}/__alook_host`);
      expect(splitRes.status).toBe(200);
      const splitHtml = await splitRes.text();
      expect(splitHtml).toContain('src="/?player=1"');
      expect(splitHtml).toContain('src="/?player=2"');
      expect((await fetch(`${base}/__alook_split`)).status).toBe(404);

      const sdkRes = await fetch(`${base}/_alook/sdk.js`);
      expect(sdkRes.status).toBe(200);
      const sdkText = await sdkRes.text();
      expect(sdkText).toContain("alook-page-v1");
      expect(sdkText).toContain("/_alook/live/room/ws");

      // 2-player room WS sync + state + host failover
      const p1 = await openWs("/_alook/live/room/ws?room=match&name=P1");
      await vi.waitFor(() => expect(p1.msgs.length).toBeGreaterThanOrEqual(1));
      const w1 = p1.msgs[0] as { t: string; playerId: string; hostId: string };
      expect(w1).toMatchObject({ t: "welcome", hostId: w1.playerId });

      const p2 = await openWs("/_alook/live/room/ws?room=match&name=P2");
      await vi.waitFor(() => expect(p2.msgs.length).toBeGreaterThanOrEqual(1));
      const w2 = p2.msgs[0] as { t: string; playerId: string; hostId: string };
      expect(w2).toMatchObject({ t: "welcome", hostId: w1.playerId });

      p1.ws.send(JSON.stringify({ t: "send", type: "shot", payload: { y: 42 } }));
      await vi.waitFor(() => expect(p2.msgs.some((m) => m.t === "msg" && m.type === "shot")).toBe(true));

      // setState strips __proto__/constructor/prototype keys
      p1.ws.send('{"t":"setState","patch":{"score":[1,0],"__proto__":{"polluted":true},"constructor":1}}');
      await vi.waitFor(() => expect(p2.msgs.some((m) => m.t === "state")).toBe(true));
      const stEv = p2.msgs.find((m) => m.t === "state") as { state: Record<string, unknown> };
      expect(stEv.state).toEqual({ score: [1, 0] });
      expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(stEv.state, "constructor")).toBe(false);

      p1.ws.close();
      await vi.waitFor(() => expect(p2.msgs.some((m) => m.t === "players" && m.hostId === w2.playerId)).toBe(true));
      p2.ws.close();

      // Local KV + KV WS + Scores MAX(score) upsert
      const kvClient = await openWs("/_alook/live/kv/ws");
      await vi.waitFor(() => expect(kvClient.msgs.length).toBe(1));
      const kvSet = await (await fetch(`${base}/_alook/live/kv`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "set", key: "k1", value: 10 }),
      })).json();
      expect(kvSet).toEqual({ key: "k1", value: 10 });
      await vi.waitFor(() => expect(kvClient.msgs.some((m) => m.t === "kv" && m.k === "k1")).toBe(true));
      expect(await (await fetch(`${base}/_alook/live/kv?k=k1`)).json()).toEqual({ key: "k1", value: 10 });
      expect(await (await fetch(`${base}/_alook/live/kv`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "inc", key: "k1", delta: 5 }),
      })).json()).toEqual({ key: "k1", value: 15 });
      expect(await (await fetch(`${base}/_alook/live/kv`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "del", key: "k1" }),
      })).json()).toEqual({ key: "k1", deleted: true });
      kvClient.ws.close();

      const sc1 = await (await fetch(`${base}/_alook/live/scores`, {
        method: "POST", headers: { "content-type": "application/json", "x-alook-vid": "local_player_1" },
        body: JSON.stringify({ score: 50, name: "P1", meta: { w: 1 } }),
      })).json() as { score: number; name: string; meta?: unknown; updatedAt: number; improved: boolean };
      expect(sc1).toMatchObject({ score: 50, name: "P1", meta: { w: 1 }, improved: true });
      // Tie updates name/meta while preserving original updatedAt and improved: false (matches PageLiveObject)
      await new Promise((r) => setTimeout(r, 15));
      const scTie = await (await fetch(`${base}/_alook/live/scores`, {
        method: "POST", headers: { "content-type": "application/json", "x-alook-vid": "local_player_1" },
        body: JSON.stringify({ score: 50, name: "P1-Tie", meta: { w: 2 } }),
      })).json() as { score: number; name: string; meta?: unknown; updatedAt: number; improved: boolean };
      expect(scTie).toMatchObject({
        score: 50, name: "P1-Tie", meta: { w: 2 }, updatedAt: sc1.updatedAt, improved: false,
      });
      expect(await (await fetch(`${base}/_alook/live/scores`, {
        method: "POST", headers: { "content-type": "application/json", "x-alook-vid": "local_player_1" },
        body: JSON.stringify({ score: 20, name: "Low" }),
      })).json()).toMatchObject({ score: 50, name: "P1-Tie", meta: { w: 2 }, improved: false });
      expect(await (await fetch(`${base}/_alook/live/scores`, {
        method: "POST", headers: { "content-type": "application/json", "x-alook-vid": "local_player_2" },
        body: JSON.stringify({ score: 90, name: "P2" }),
      })).json()).toMatchObject({ score: 90, improved: true });
      const top = await (await fetch(`${base}/_alook/live/scores?limit=5`)).json() as {
        entries: Array<{ name: string; score: number }>;
      };
      expect(top.entries.map((e) => [e.name, e.score])).toEqual([["P2", 90], ["P1-Tie", 50]]);

      // P1-2 & P2-2: POST /kv & /scores reject foreign Origin (403), oversized/chunked (>16 KiB -> 413),
      // malformed JSON (400), malformed percent-encoding (400), and enforce per-board 100 / 5-board cap
      for (const path of ["/_alook/live/kv", "/_alook/live/scores"]) {
        const badOrigin = await fetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://evil.example" },
          body: JSON.stringify({ key: "k", value: 1, score: 1 }),
        });
        expect(badOrigin.status, path).toBe(403);
        const tooBig = await fetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: base },
          body: JSON.stringify({ key: "k", value: "x".repeat(17_000), score: 1 }),
        });
        expect(tooBig.status, path).toBe(413);
      }
      // Chunked >16 KiB POST without Content-Length returns 413; invalid JSON/array returns 400
      const httpMod = await import("node:http");
      const chunkedStatus = await new Promise<number>((resolve, reject) => {
        const r = httpMod.request({
          host: "127.0.0.1", port: live.port, path: "/_alook/live/kv", method: "POST",
          headers: { "content-type": "application/json", "transfer-encoding": "chunked", origin: base },
        }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        r.on("error", reject);
        r.write('{"op":"set","key":"k","value":"');
        r.write("x".repeat(17_000));
        r.end('"}');
      });
      expect(chunkedStatus).toBe(413);
      expect((await fetch(`${base}/_alook/live/kv`, { method: "POST", body: "{bad" })).status).toBe(400);
      expect((await fetch(`${base}/_alook/live/scores`, { method: "POST", body: "[]" })).status).toBe(400);
      expect((await fetch(`${base}/%E0%A4%A`)).status).toBe(400);

      // Local preview mirrors P1-2: 100/board min-score eviction + 5 distinct boards cap
      for (let i = 0; i < 100; i += 1) {
        const res = await fetch(`${base}/_alook/live/scores`, {
          method: "POST", headers: { "content-type": "application/json", "x-alook-vid": `v_${i}` },
          body: JSON.stringify({ board: "cap", score: 10 + i, name: `U${i}` }),
        });
        expect(res.status).toBe(200);
      }
      const capLow = await (await fetch(`${base}/_alook/live/scores`, {
        method: "POST", headers: { "content-type": "application/json", "x-alook-vid": "v_low" },
        body: JSON.stringify({ board: "cap", score: 10, name: "Low" }),
      })).json() as { improved: boolean };
      expect(capLow.improved).toBe(false);
      const capHi = await (await fetch(`${base}/_alook/live/scores`, {
        method: "POST", headers: { "content-type": "application/json", "x-alook-vid": "v_hi" },
        body: JSON.stringify({ board: "cap", score: 999, name: "Hi" }),
      })).json() as { improved: boolean };
      expect(capHi.improved).toBe(true);
      for (const b of ["b2", "b3", "b4"]) {
        expect((await fetch(`${base}/_alook/live/scores`, {
          method: "POST", headers: { "content-type": "application/json", "x-alook-vid": "s" },
          body: JSON.stringify({ board: b, score: 1 }),
        })).status).toBe(200);
      }
      expect((await fetch(`${base}/_alook/live/scores`, {
        method: "POST", headers: { "content-type": "application/json", "x-alook-vid": "s" },
        body: JSON.stringify({ board: "b5_over", score: 1 }),
      })).status).toBe(409);

      // Local preview enforces maxPlayers cap with ROOM_FULL (4005)
      const capP1 = await openWs("/_alook/live/room/ws?room=solo&maxPlayers=1");
      await vi.waitFor(() => expect(capP1.msgs.length).toBeGreaterThanOrEqual(1));
      const fullClose = await new Promise<{ code: number; msg: Record<string, unknown> | null }>((resolve) => {
        const ws = new WsClient(`${wsBase}/_alook/live/room/ws?room=solo`);
        let firstMsg: Record<string, unknown> | null = null;
        ws.on("message", (d) => { firstMsg = JSON.parse(String(d)) as Record<string, unknown>; });
        ws.once("close", (code) => resolve({ code, msg: firstMsg }));
      });
      expect(fullClose).toEqual({
        code: 4005, msg: { t: "error", code: "ROOM_FULL", message: "Room is full" },
      });
      capP1.ws.close();

      // Server 500 catch guard + reserved "default" board slot when 4 custom boards exist at 0 default rows
      const { startLocalLivePageServer } = await import("./page-local-live");
      const errSrv = await startLocalLivePageServer(
        async () => { throw new Error("boom"); },
        { cspBase: "default-src 'self'" },
      );
      try {
        const eb = `http://127.0.0.1:${errSrv.port}`;
        expect((await fetch(`${eb}/`)).status).toBe(500);
        for (const b of ["c1", "c2", "c3", "c4"]) {
          expect((await fetch(`${eb}/_alook/live/scores`, {
            method: "POST", headers: { "content-type": "application/json", "x-alook-vid": "s" },
            body: JSON.stringify({ board: b, score: 1 }),
          })).status).toBe(200);
        }
        expect((await fetch(`${eb}/_alook/live/scores`, {
          method: "POST", headers: { "content-type": "application/json", "x-alook-vid": "s" },
          body: JSON.stringify({ board: "c5_over", score: 1 }),
        })).status).toBe(409);
        expect((await fetch(`${eb}/_alook/live/scores`, {
          method: "POST", headers: { "content-type": "application/json", "x-alook-vid": "s" },
          body: JSON.stringify({ score: 50, name: "DefaultFirst" }),
        })).status).toBe(200);
      } finally {
        await errSrv.close();
      }

      // Malformed WS upgrade URL destroys socket cleanly without crashing server
      const netMod = await import("node:net");
      await new Promise<void>((resolve) => {
        const sock = netMod.connect(live.port, "127.0.0.1", () => {
          sock.write(
            `GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1:${live.port}\r\n`
              + "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
              + "Sec-WebSocket-Version: 13\r\n\r\n",
          );
        });
        sock.once("close", () => resolve());
        sock.once("error", () => resolve());
      });
      expect((await fetch(`${base}/`)).status).toBe(200);

      // P1-5: WS upgrade rejects foreign Host / Origin with 403 and allows exact loopback Origin
      const expectWsRejected = (headers: Record<string, string>) => new Promise<void>((resolve, reject) => {
        const ws = new WsClient(`${wsBase}/_alook/live/room/ws?room=sec`, { headers });
        ws.once("open", () => {
          ws.close();
          reject(new Error("expected WS rejection"));
        });
        ws.once("unexpected-response", (_req, res) => {
          expect(res.statusCode).toBe(403);
          resolve();
        });
        ws.once("error", () => resolve());
      });
      await expectWsRejected({ origin: "http://evil.example" });
      await expectWsRejected({ host: "evil.example:9999" });
      const goodOrigin = await new Promise<InstanceType<typeof WsClient>>((resolve, reject) => {
        const ws = new WsClient(`${wsBase}/_alook/live/room/ws?room=sec`, { headers: { origin: base } });
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      });
      goodOrigin.close();

      // P1-4 & P2-2: 1-player live preview serves /__alook_host with strict origin + source check
      const live1p = await startLocalLivePreview(dir, 1);
      try {
        const h1 = await (await fetch(`http://127.0.0.1:${live1p.port}/__alook_host`)).text();
        expect(h1).toContain('<iframe id="p1" src="/"></iframe>');
        expect(h1).not.toContain('id="p2"');
        expect(h1).toContain("e.origin!==location.origin");
        expect(h1).toContain(",location.origin)");
        expect(h1).not.toContain(',"*"');
      } finally {
        await live1p.close();
      }
    } finally {
      await live.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("renders 1-player live game using alook.ready + kv + room + scores without NO_HOST", async () => {
    const browserPath = findLocalBrowser();
    if (!browserPath) return;
    const dir = await mkdtemp(join(tmpdir(), "alook-live-1p-render-"));
    try {
      await writeFile(
        join(dir, "index.html"),
        `<!doctype html><html><body><h1 id="s">boot</h1><script src="/_alook/sdk.js"></script><script>
        alook.ready().then(function(r){ return alook.kv.set("k", 1).then(function(){
          return alook.scores.submit(77, { name: "Solo" });
        }).then(function(){ return alook.room.join({ room: "r1" }); }).then(function(j){
          document.getElementById("s").textContent = r.mode + ":" + j.roomId;
        }); });</script></body></html>`,
      );
      const previewTimeoutMs = process.platform === "win32" ? 60_000 : 35_000;
      const preview = await captureLocalPagePreview(dir, { browserPath, settleMs: 250, timeoutMs: previewTimeoutMs });
      expect(preview.data.byteLength).toBeGreaterThan(200);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, process.platform === "win32" ? 75_000 : 40_000);

  it("writes 2-player live preview screenshot file via writeLocalPagePreviewFile", async () => {
    const browserPath = findLocalBrowser();
    if (!browserPath) return;
    const dir = await mkdtemp(join(tmpdir(), "alook-live-2p-file-"));
    try {
      await writeFile(join(dir, "index.html"), "<!doctype html><body><h1>Duel 2P</h1></body>", "utf8");
      const outPng = join(dir, "preview-2p.png");
      const previewTimeoutMs = process.platform === "win32" ? 60_000 : 35_000;
      const written = await writeLocalPagePreviewFile(dir, outPng, {
        browserPath,
        players: 2,
        settleMs: 200,
        timeoutMs: previewTimeoutMs,
      });
      expect(written).toMatchObject({ path: outPng, width: 1280, height: 800, contentType: "image/png" });
      expect(written.bytes).toBeGreaterThan(200);
      const diskBytes = await readFile(outPng);
      expect(diskBytes.byteLength).toBe(written.bytes);
      expect(Array.from(diskBytes.subarray(0, 4))).toEqual([137, 80, 78, 71]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, process.platform === "win32" ? 75_000 : 40_000);
});

describe("preview child orphan exit cleanup", () => {
  function makeMockChild(overrides: Partial<Pick<ChildProcess, "pid" | "exitCode" | "signalCode">> = {}) {
    return {
      pid: 42_420,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
      ...overrides,
    } as unknown as ChildProcess & { kill: ReturnType<typeof vi.fn> };
  }

  it("refcounts the process exit listener across 0 -> 1 -> 2 -> 1 -> 0 without leaking listeners", () => {
    const baseline = process.listenerCount("exit");
    const c1 = makeMockChild({ pid: 50_001 });
    const c2 = makeMockChild({ pid: 50_002 });

    const release1 = registerActivePreviewChild(c1);
    expect(process.listenerCount("exit")).toBe(baseline + 1);
    const release2 = registerActivePreviewChild(c2);
    expect(process.listenerCount("exit")).toBe(baseline + 1);

    release1();
    release1(); // idempotent double-release
    expect(process.listenerCount("exit")).toBe(baseline + 1);

    release2();
    expect(process.listenerCount("exit")).toBe(baseline);
  });

  it("kills live POSIX preview children via process group SIGKILL with fallback and skips exited/unsafe PIDs", () => {
    const killProcess = vi.fn(() => true);
    const live = makeMockChild({ pid: 61_001 });
    killPreviewChildOnExit(live, { platform: "linux", killProcess });
    expect(killProcess).toHaveBeenCalledExactlyOnceWith(-61_001, "SIGKILL");
    expect(live.kill).not.toHaveBeenCalled();

    // Group kill failure falls back to direct child.kill("SIGKILL") and swallows errors.
    const fallbackChild = makeMockChild({ pid: 61_002 });
    fallbackChild.kill.mockImplementation(() => { throw new Error("ESRCH"); });
    const failingKill = vi.fn(() => { throw new Error("EPERM"); });
    expect(() => killPreviewChildOnExit(fallbackChild, { platform: "darwin", killProcess: failingKill })).not.toThrow();
    expect(failingKill).toHaveBeenCalledWith(-61_002, "SIGKILL");
    expect(fallbackChild.kill).toHaveBeenCalledWith("SIGKILL");

    // Skips already-exited and invalid/unsafe PIDs (<= 1 or undefined), including default deps.
    const exitedDefault = makeMockChild({ pid: 61_003, exitCode: 0 });
    killPreviewChildOnExit(exitedDefault);
    expect(exitedDefault.kill).not.toHaveBeenCalled();

    const skipKill = vi.fn(() => true);
    for (const child of [
      makeMockChild({ pid: 61_003, exitCode: 0 }),
      makeMockChild({ pid: 61_004, signalCode: "SIGTERM" }),
      makeMockChild({ pid: 1 }),
      makeMockChild({ pid: 0 }),
      makeMockChild({ pid: -5 }),
      makeMockChild({ pid: undefined }),
    ]) {
      killPreviewChildOnExit(child, { platform: "linux", killProcess: skipKill });
      expect(child.kill).not.toHaveBeenCalled();
    }
    expect(skipKill).not.toHaveBeenCalled();
  });

  it("uses taskkill /pid /T /F on win32 without negative-PID process.kill and swallows errors", () => {
    const killProcess = vi.fn(() => true);
    const spawnSyncImpl = vi.fn(() => ({ status: 0 })) as unknown as typeof spawnSync;
    const winChild = makeMockChild({ pid: 72_001 });
    killPreviewChildOnExit(winChild, {
      platform: "win32",
      killProcess,
      spawnSyncImpl,
      env: { PATH: "C:\\Windows\\System32" },
    });
    expect(killProcess).not.toHaveBeenCalled();
    expect(spawnSyncImpl).toHaveBeenCalledWith(
      "taskkill",
      ["/pid", "72001", "/T", "/F"],
      expect.objectContaining({ windowsHide: true, stdio: "ignore", timeout: 2_000 }),
    );
    expect(winChild.kill).toHaveBeenCalledOnce();

    // Swallows both spawnSyncImpl throw and child.kill throw on Windows.
    const throwSpawn = vi.fn(() => { throw new Error("ENOENT"); }) as unknown as typeof spawnSync;
    const throwChild = makeMockChild({ pid: 72_002 });
    throwChild.kill.mockImplementation(() => { throw new Error("already gone"); });
    expect(() => killPreviewChildOnExit(throwChild, {
      platform: "win32",
      killProcess,
      spawnSyncImpl: throwSpawn,
    })).not.toThrow();
    expect(killProcess).not.toHaveBeenCalled();
  });

  it("cleans up all active registered children on exit and detaches the exit listener", () => {
    const baseline = process.listenerCount("exit");
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const c1 = makeMockChild({ pid: 81_001 });
      const c2 = makeMockChild({ pid: 81_002 });
      registerActivePreviewChild(c1);
      registerActivePreviewChild(c2);
      expect(process.listenerCount("exit")).toBe(baseline + 1);

      const spawnSyncImpl = vi.fn(() => ({ status: 0 })) as unknown as typeof spawnSync;
      cleanupActivePreviewChildrenOnExit({ platform: "linux", spawnSyncImpl });
      expect(killSpy).toHaveBeenCalledWith(-81_001, "SIGKILL");
      expect(killSpy).toHaveBeenCalledWith(-81_002, "SIGKILL");
      expect(process.listenerCount("exit")).toBe(baseline);

      // Numeric exit code invocation (Node's process.on("exit", code) signature) detaches cleanly.
      const exited = makeMockChild({ pid: 81_003, exitCode: 0 });
      registerActivePreviewChild(exited);
      expect(process.listenerCount("exit")).toBe(baseline + 1);
      cleanupActivePreviewChildrenOnExit(0);
      expect(process.listenerCount("exit")).toBe(baseline);
      expect(exited.kill).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });
});
