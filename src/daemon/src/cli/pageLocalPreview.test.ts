import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  captureLocalPagePreview,
  findLocalBrowser,
  parseDevToolsActivePort,
  startStaticPageServer,
  waitForDevToolsPort,
} from "./pageLocalPreview";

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

describe("waitForDevToolsPort", () => {
  function createFakeChild() {
    const emitter = new EventEmitter();
    const stderr = new EventEmitter();
    return {
      child: Object.assign(emitter, { stderr }) as unknown as Parameters<typeof waitForDevToolsPort>[0],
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
      const preview = await captureLocalPagePreview(dir, { browserPath, settleMs: 150, timeoutMs: 25_000 });
      expect(preview.type).toBe("page");
      expect(preview.contentType).toBe("image/png");
      expect(preview.width).toBe(1280);
      expect(preview.height).toBe(800);
      expect(preview.data.byteLength).toBeGreaterThan(1000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects an empty generic page directory before launching a browser", async () => {
    const dir = await mkdtemp(join(tmpdir(), "alook-local-invalid-"));
    try {
      await expect(captureLocalPagePreview(dir, { browserPath: "/missing/chrome" })).rejects.toThrow(".artifact.json");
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

    const { server, port } = await startStaticPageServer(dir);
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
      await new Promise<void>(r => server.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});
