import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ComputerError } from "../contract.js";
import { createNdjsonProcessHost, resolveNativeAssetPath, type NdjsonProcessHost } from "../host-process.js";
import { sweepStaleMacosUdsDirs } from "./macos-uds-host.js";
import {
  createMacosComputerProvider,
  findInstalledSwiftc,
  macosCapabilities,
  resolveMacosAppBundle,
  resolveMacosHelperBinary,
} from "./macos.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("macOS provider helper resolution & protocol", () => {
  it("prefers explicit helperPaths.macos over prebuilt and swiftc, and rejects missing explicit path", () => {
    const dir = makeTempDir("macos-helper-explicit-");
    const explicitBin = join(dir, "custom-macos-helper");
    writeFileSync(explicitBin, "#!/bin/sh\n");
    chmodSync(explicitBin, 0o755);

    let prebuiltChecked = false;
    let compiled = false;
    const resolved = resolveMacosHelperBinary(
      { helperPaths: { macos: explicitBin } },
      {
        resolvePrebuilt: () => {
          prebuiltChecked = true;
          return "/should/not/be/used";
        },
        compileSwift: () => {
          compiled = true;
        },
      },
    );

    expect(resolved).toBe(explicitBin);
    expect(prebuiltChecked).toBe(false);
    expect(compiled).toBe(false);

    expect(() =>
      resolveMacosHelperBinary({ helperPaths: { macos: join(dir, "does-not-exist") } }),
    ).toThrow(ComputerError);
  });

  it("prefers prebuilt packaged binary over dev swiftc compilation", () => {
    const dir = makeTempDir("macos-helper-prebuilt-");
    const prebuiltBin = join(dir, "alook-computer-macos");
    writeFileSync(prebuiltBin, "#!/bin/sh\n");
    chmodSync(prebuiltBin, 0o755);

    let swiftChecked = false;
    let compiled = false;
    const resolved = resolveMacosHelperBinary(
      { cacheDir: dir },
      {
        resolvePrebuilt: () => prebuiltBin,
        readXcodeSelectPath: () => {
          swiftChecked = true;
          return "/Library/Developer/CommandLineTools";
        },
        compileSwift: () => {
          compiled = true;
        },
      },
    );

    expect(resolved).toBe(prebuiltBin);
    expect(swiftChecked).toBe(false);
    expect(compiled).toBe(false);
  });

  it("self-heals execute bits on a non-executable 0o644 prebuilt binary (as unpacked by npm install)", () => {
    const dir = makeTempDir("macos-helper-nonexec-");
    const prebuiltBin = join(dir, "alook-computer-macos");
    writeFileSync(prebuiltBin, "#!/bin/sh\necho ok\n", { mode: 0o644 });
    let compiled = false;

    const resolved = resolveMacosHelperBinary(
      { cacheDir: join(dir, "cache") },
      {
        resolvePrebuilt: () => prebuiltBin,
        readXcodeSelectPath: () => null,
        compileSwift: () => {
          compiled = true;
        },
      },
    );

    expect(compiled).toBe(false);
    expect(resolved).toBe(prebuiltBin);
    if (process.platform !== "win32") {
      expect(statSync(resolved).mode & 0o111).not.toBe(0);
    }
  });

  it("fails cleanly without invoking /usr/bin/swiftc when Command Line Tools are missing", () => {
    let compileCalled = false;
    const missingSwiftc = findInstalledSwiftc(
      {},
      {
        readXcodeSelectPath: () => null,
        isExecutable: () => false,
      },
    );
    expect(missingSwiftc).toBeNull();

    try {
      resolveMacosHelperBinary(
        {},
        {
          resolvePrebuilt: () => undefined,
          readXcodeSelectPath: () => null,
          isExecutable: () => false,
          compileSwift: () => {
            compileCalled = true;
          },
        },
      );
      expect.unreachable("expected helper_unavailable");
    } catch (err) {
      expect(err).toBeInstanceOf(ComputerError);
      expect((err as ComputerError).code).toBe("helper_unavailable");
    }
    expect(compileCalled).toBe(false);
  });

  it("caches dev swiftc builds by source SHA-256 and reuses cache on subsequent calls", () => {
    const dir = makeTempDir("macos-helper-cache-");
    const fakeSource = join(dir, "main.swift");
    writeFileSync(fakeSource, "// swift source v1\n");
    const fakeSwiftc = join(dir, "usr", "bin", "swiftc");

    let compileCount = 0;
    const deps = {
      resolvePrebuilt: () => undefined,
      readXcodeSelectPath: () => dir,
      isExecutable: (p: string) => p === fakeSwiftc || (compileCount > 0 && p.endsWith("alook-computer-macos")),
      resolveSource: () => fakeSource,
      compileSwift: (_swiftc: string, _src: string, outPath: string) => {
        compileCount += 1;
        writeFileSync(outPath, "#!/bin/sh\n");
      },
    };

    const first = resolveMacosHelperBinary({ cacheDir: join(dir, "cache") }, deps);
    const second = resolveMacosHelperBinary({ cacheDir: join(dir, "cache") }, deps);
    expect(first).toBe(second);
    expect(first).toContain(`swift-${process.arch}-`);
    expect(compileCount).toBe(1);
  });

  it("rejects symlink cache binaries and re-materializes tampered prebuilt cache hits", () => {
    const dir = makeTempDir("macos-helper-tamper-");
    const prebuiltSrc = join(dir, "source-bin");
    writeFileSync(prebuiltSrc, "#!/bin/sh\necho original\n", { mode: 0o644 });
    const cacheDir = join(dir, "cache");
    const noChmodExec = (p: string) => p !== prebuiltSrc && statSync(p).mode !== 0 && (statSync(p).mode & 0o111) !== 0;

    // Force cached materialization by pointing prebuilt via a symlink (so in-place chmod is skipped)
    const prebuiltLink = join(dir, "prebuilt-link");
    symlinkSync(prebuiltSrc, prebuiltLink);
    const materialized = resolveMacosHelperBinary(
      { cacheDir },
      { resolvePrebuilt: () => prebuiltLink, isExecutable: (p) => p !== prebuiltLink && noChmodExec(p) },
    );
    expect(readFileSync(materialized, "utf8")).toContain("original");

    // Tamper with cached copy -> SHA-256 mismatch must trigger clean re-materialization
    writeFileSync(materialized, "#!/bin/sh\necho tampered\n", { mode: 0o700 });
    const repaired = resolveMacosHelperBinary(
      { cacheDir },
      { resolvePrebuilt: () => prebuiltLink, isExecutable: (p) => p !== prebuiltLink && noChmodExec(p) },
    );
    expect(readFileSync(repaired, "utf8")).toContain("original");

    // Replace cached binary with symlink -> must refuse with helper_unavailable
    rmSync(repaired);
    symlinkSync(prebuiltSrc, repaired);
    expect(() =>
      resolveMacosHelperBinary(
        { cacheDir },
        { resolvePrebuilt: () => prebuiltLink, isExecutable: (p) => p !== prebuiltLink && noChmodExec(p) },
      ),
    ).toThrow(ComputerError);
  });

  it("strips committed: null on non-write actions via ndjson-provider", async () => {
    const provider = createMacosComputerProvider(
      { helperPaths: { macos: "/fake/bin" } },
      {
        isExecutable: () => true,
        hostFactory: () => ({
          isRunning: true,
          pid: 9999,
          async call() {
            return {
              ok: true,
              result: {
                action: "click",
                effect: "confirmed",
                delivery: "background",
                committed: null,
                snapshot: {
                  id: "s1",
                  app: { id: "a", name: "Notes", pid: 10 },
                  window: { id: "w", index: 0, title: "T", appPid: 10 },
                  treeText: '0 Window "T"',
                  elementCount: 1,
                },
              },
            } as never;
          },
          async dispose() {},
        }) as unknown as NdjsonProcessHost,
      },
    );
    const res = await provider.action("click", { app: "Notes", elementIndex: 0 });
    expect("committed" in res).toBe(false);
    await provider.dispose();
  });

  it("declares truthful capabilities, sets replayable flags, and maps helper errors cleanly", async () => {
    const caps = macosCapabilities();
    expect(caps.platform).toBe("macos");
    expect(caps.actions.click).toBe(true);
    expect(caps.observation.screenshots).toBe(true);
    expect(caps.background).toEqual({ semanticActions: true, pointer: false, keyboard: false });

    const seenCalls: Array<{ op: string; replayable?: boolean }> = [];
    const provider = createMacosComputerProvider(
      { helperPaths: { macos: "/fake/bin" } },
      {
        isExecutable: () => true,
        hostFactory: () => ({
          isRunning: true,
          pid: 9999,
          async call(req: unknown, opts?: { replayable?: boolean }) {
            const payload = req as { op: string; kind?: string; params?: Record<string, unknown> };
            seenCalls.push({ op: payload.op, replayable: opts?.replayable });
            if (payload.op === "permissions") {
              return { ok: true, result: [{ id: "accessibility", granted: true, status: "granted" }] } as never;
            }
            if (payload.op === "action") {
              return {
                ok: false,
                code: "background_unavailable",
                error: "Window not focused.",
                hint: 'Pass "restoreWindow": true.',
                details: { active: false },
              } as never;
            }
            if (payload.op === "captureDisplay") {
              return {
                ok: false,
                code: "screen_locked",
                error: "macOS screen is currently locked.",
                hint: "Unlock the macOS display and retry.",
              } as never;
            }
            return {
              ok: false,
              code: "unknown_weird_code",
              error: "Unexpected helper issue.",
            } as never;
          },
          async dispose() {},
        }) as unknown as NdjsonProcessHost,
      },
    );

    const perms = await provider.permissions();
    expect(perms).toHaveLength(1);
    await expect(provider.action("click", { app: "Notes", x: 1, y: 2 })).rejects.toMatchObject({
      code: "background_unavailable",
      hint: 'Pass "restoreWindow": true.',
      details: { active: false },
    });
    await expect(provider.captureDisplay()).rejects.toMatchObject({
      code: "screen_locked",
      hint: "Unlock the macOS display and retry.",
    });
    await expect(provider.launchApp({ app: "Notes" })).rejects.toMatchObject({
      code: "accessibility_error",
    });

    expect(seenCalls).toEqual([
      { op: "permissions", replayable: true },
      { op: "action", replayable: false },
      { op: "captureDisplay", replayable: true },
      { op: "launchApp", replayable: false },
    ]);
    await provider.dispose();
  });

  it("enables AXManualAccessibility, background /usr/bin/open -g launch, wrapper pruning, click evidence, and JSON hints in main.swift", () => {
    const source = `${readFileSync(resolveNativeAssetPath("macos/main.swift"), "utf8")}\n${readFileSync(resolveNativeAssetPath("macos/primitives.swift"), "utf8")}`;
    expect(source).toContain('AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)');
    expect(source).not.toContain("AXEnhancedUserInterface");
    expect(source).toContain('"/usr/bin/open"');
    expect(source).toContain('proc.arguments = ["-g", "-a", targetURL.path]');
    expect(source).not.toContain('["-g", "-a", appName]');
    expect(source).not.toContain('["-g", "-b", appName]');
    expect(source).toContain("proc.terminate()");
    expect(source).not.toContain("proc.waitUntilExit()");
    expect(source).toContain("seenPids");
    expect(source).toContain("passthroughContainerRoles");
    expect(source).toContain('evidence = "ax:AXPress"');
    expect(source).toContain('evidence = "cgevent:click(');
    expect(source).toContain('\\"restoreWindow\\": true');
    expect(source).not.toContain("--restore-window");
  });

  it("detects .app bundles from either bundle root or Contents/MacOS executable", () => {
    const root = makeTempDir("macos-bundle-detect-");
    const appDir = join(root, "Helper.app");
    const execPath = join(appDir, "Contents", "MacOS", "Helper");
    mkdirSync(dirname(execPath), { recursive: true });
    writeFileSync(join(appDir, "Contents", "Info.plist"), "<plist/>", "utf8");
    writeFileSync(execPath, "#!/bin/sh\n", "utf8");
    chmodSync(execPath, 0o755);

    expect(resolveMacosAppBundle(appDir)).toEqual({ bundlePath: appDir, executablePath: execPath });
    expect(resolveMacosAppBundle(execPath)).toEqual({ bundlePath: appDir, executablePath: execPath });
    expect(resolveMacosAppBundle(join(root, "plain-bin"))).toBeNull();

    // Intermediate symlink or symlinked Info.plist must be rejected (P1-A1).
    const linkedApp = join(root, "Linked.app");
    symlinkSync(appDir, linkedApp, process.platform === "win32" ? "junction" : "dir");
    expect(resolveMacosAppBundle(linkedApp)).toBeNull();
    expect(resolveMacosAppBundle(join(linkedApp, "Contents", "MacOS", "Helper"))).toBeNull();
    const decoyPlist = join(root, "decoy.plist");
    writeFileSync(decoyPlist, "<plist/>", "utf8");
    rmSync(join(appDir, "Contents", "Info.plist"));
    symlinkSync(decoyPlist, join(appDir, "Contents", "Info.plist"));
    expect(resolveMacosAppBundle(appDir)).toBeNull();
  });

  it("sweeps stale dead cd-<uid>-* UDS directories while preserving fresh, symlink, and live socket dirs", async () => {
    const base = makeTempDir("macos-uds-sweep-");
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
    const oldTime = new Date(Date.now() - 20 * 60 * 1000);

    const staleDir = join(base, `cd-${uid}-stale1`);
    mkdirSync(staleDir, { mode: 0o700 });
    utimesSync(staleDir, oldTime, oldTime);

    const freshDir = join(base, `cd-${uid}-fresh1`);
    mkdirSync(freshDir, { mode: 0o700 });

    const realTarget = join(base, "victim-dir");
    mkdirSync(realTarget, { mode: 0o700 });
    const symDir = join(base, `cd-${uid}-sym1`);
    symlinkSync(realTarget, symDir, process.platform === "win32" ? "junction" : "dir");

    let server: ReturnType<typeof createServer> | null = null;
    let liveDir: string | null = null;
    if (process.platform !== "win32") {
      liveDir = join(base, `cd-${uid}-live1`);
      mkdirSync(liveDir, { mode: 0o700 });
      const liveSock = join(liveDir, "s");
      server = createServer();
      await new Promise<void>((resolveListen) => server!.listen(liveSock, resolveListen));
      utimesSync(liveDir, oldTime, oldTime);
    }

    try {
      const removed = await sweepStaleMacosUdsDirs(uid, base, 10 * 60 * 1000);
      expect(removed).toBe(1);
      expect(existsSync(staleDir)).toBe(false);
      expect(existsSync(freshDir)).toBe(true);
      expect(existsSync(realTarget)).toBe(true);
      if (liveDir) expect(existsSync(liveDir)).toBe(true);
    } finally {
      if (server) {
        await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
      }
    }
  });
});

const hasMacosSwiftc = process.platform === "darwin" && findInstalledSwiftc() !== null;

if (hasMacosSwiftc) {
describe("macOS live Swift helper integration", () => {
  it("compiles main.swift (< 1 MiB), runs read-only RPCs without touching focus, and disposes PID cleanly", { timeout: 90_000 }, async () => {
    const cacheDir = makeTempDir("macos-live-cache-");
    const binaryPath = resolveMacosHelperBinary({ cacheDir });
    const sizeBytes = statSync(binaryPath).size;
    expect(sizeBytes).toBeGreaterThan(10_000);
    expect(sizeBytes).toBeLessThan(1_048_576);

    let activeHost: NdjsonProcessHost | null = null;
    const provider = createMacosComputerProvider(
      { cacheDir, helperPaths: { macos: binaryPath }, idleTimeoutMs: 60_000 },
      {
        hostFactory: (opts) => {
          activeHost = createNdjsonProcessHost(opts);
          return activeHost;
        },
      },
    );

    try {
      const perms = await provider.permissions();
      expect(perms.map((p) => p.id)).toEqual(["accessibility", "screenshots"]);
      for (const perm of perms) {
        expect(typeof perm.granted).toBe("boolean");
      }

      const apps = await provider.listApps();
      expect(apps.length).toBeGreaterThan(0);
      expect(apps[0]!.pid).toBeGreaterThan(1);

      const helperPid = activeHost!.pid;
      expect(helperPid).toBeTypeOf("number");
      expect(helperPid!).toBeGreaterThan(1);

      // Defense-in-depth inside Swift helper itself
      await expect(provider.listWindows({ app: "SecurityAgent" })).rejects.toMatchObject({
        code: "security_prompt_blocked",
      });
      await expect(provider.listWindows({ app: "CoreAuthUI" })).rejects.toMatchObject({
        code: "security_prompt_blocked",
      });
      await expect(provider.listWindows({ app: "1Password" })).rejects.toMatchObject({
        code: "app_blocked",
      });
      await expect(provider.listWindows({ app: "Passwords" })).rejects.toMatchObject({
        code: "app_blocked",
      });
      // Hardened launchApp rejects path separators and traversal segments
      await expect(provider.launchApp({ app: "../tmp/Evil" })).rejects.toMatchObject({
        code: "invalid_argument",
      });
      await expect(provider.launchApp({ app: "/System/Applications/Calculator.app" })).rejects.toMatchObject({
        code: "invalid_argument",
      });
      await expect(provider.launchApp({ app: "Sub\\Evil" })).rejects.toMatchObject({
        code: "invalid_argument",
      });

      // Read-only listWindows on Finder (or first running app); succeeds if AX granted, or returns clean permission_denied
      const axGranted = perms.find((p) => p.id === "accessibility")?.granted === true;
      const scGranted = perms.find((p) => p.id === "screenshots")?.granted === true;
      const targetApp = apps.find((a) => a.bundleId === "com.apple.finder")?.name ?? apps[0]!.name;

      // Clipboard write -> read round-trip + concealed pasteboard refusal (preserving host clipboard!)
      const origClipboard = execFileSync("pbpaste", [], { encoding: "utf8" });
      try {
        const writeRes = await provider.writeClipboard({ text: "alook-cua-clipboard-probe-123" });
        expect(writeRes).toEqual({ ok: true, length: "alook-cua-clipboard-probe-123".length });
        const readRes = await provider.readClipboard({ maxChars: 10 });
        expect(readRes).toEqual({
          ok: true,
          text: "alook-cua-",
          length: "alook-cua-clipboard-probe-123".length,
          truncated: true,
          empty: false,
        });
        // Mark pasteboard as concealed (as 1Password/macOS password managers do) -> MUST refuse with app_blocked!
        execFileSync(
          "osascript",
          [
            "-l", "JavaScript", "-e",
            'ObjC.import("AppKit"); const pb = $.NSPasteboard.generalPasteboard; pb.clearContents; pb.setStringForType($("super-secret"), $.NSPasteboardTypeString); pb.setDataForType($.NSData.data, $("org.nspasteboard.ConcealedType"));',
          ],
          { stdio: "ignore" },
        );
        await expect(provider.readClipboard()).rejects.toMatchObject({ code: "app_blocked" });
      } finally {
        execFileSync("pbcopy", [], { input: origClipboard, encoding: "utf8" });
      }

      // captureDisplay: captures real PNG with 0o600 perms when Screen Recording granted, else permission_denied
      if (scGranted) {
        const disp = await provider.captureDisplay({ displayIndex: 0, format: "png", maxEdge: 640 });
        expect(disp.ok).toBe(true);
        expect(disp.displays.length).toBeGreaterThan(0);
        expect(existsSync(disp.screenshot.path)).toBe(true);
        expect(statSync(disp.screenshot.path).mode & 0o777).toBe(0o600);
        rmSync(disp.screenshot.path, { force: true });
      } else {
        await expect(provider.captureDisplay({ displayIndex: 0 })).rejects.toMatchObject({ code: "permission_denied" });
      }

      if (axGranted) {
        const windows = await provider.listWindows({ app: targetApp });
        expect(Array.isArray(windows)).toBe(true);

        // Background launchApp({ activate: false }) creates an immediately observable window without stealing focus
        const frontBefore = apps.find((a) => a.active)?.bundleId;
        const calcWasRunning = apps.some((a) => a.bundleId === "com.apple.calculator");
        try {
          const launched = await provider.launchApp({ app: "Calculator", activate: false });
          expect(launched.pid).toBeGreaterThan(1);
          const calcSnap = await provider.getAppState({
            app: "Calculator",
            noScreenshot: !scGranted,
            annotate: scGranted,
          });
          expect(calcSnap.elementCount).toBeGreaterThan(0);
          expect(calcSnap.treeText).toBeTruthy();
          if (scGranted && calcSnap.screenshot?.path) {
            expect(calcSnap.screenshot.annotated).toBe(true);
            expect(existsSync(calcSnap.screenshot.path)).toBe(true);
            rmSync(calcSnap.screenshot.path, { force: true });
          }
          // windowAction: close without allowClose is always refused; move succeeds in background when display unlocked (or returns locked hint when screen locked)
          await expect(provider.action("windowAction", { app: "Calculator", action: "close" })).rejects.toMatchObject({
            code: "permission_denied",
          });
          try {
            const moved = await provider.action("windowAction", { app: "Calculator", action: "move", x: 120, y: 120, noScreenshot: true });
            expect(moved.delivery).toBe("background");
          } catch (err) {
            expect(err).toMatchObject({
              code: "action_not_supported",
              hint: expect.stringContaining("locked"),
            });
          }
          if (frontBefore && frontBefore !== "com.apple.calculator") {
            const appsAfter = await provider.listApps();
            expect(appsAfter.find((a) => a.active)?.bundleId).toBe(frontBefore);
          }
        } finally {
          if (!calcWasRunning) {
            try {
              execFileSync("osascript", ["-e", 'tell application "Calculator" to quit'], { stdio: "ignore", timeout: 5_000 });
            } catch {
              // Best-effort cleanup
            }
          }
        }
      } else {
        await expect(provider.listWindows({ app: targetApp })).rejects.toMatchObject({
          code: "permission_denied",
        });
      }

      await provider.dispose();
      expect(activeHost!.isRunning).toBe(false);

      // Confirm OS process exited cleanly
      let stillAlive = true;
      try {
        execFileSync("ps", ["-p", String(helperPid)], { stdio: "ignore" });
      } catch {
        stillAlive = false;
      }
      expect(stillAlive).toBe(false);
    } finally {
      await provider.dispose();
    }
  });

  it("launches a packaged .app helper via LaunchServices + UDS with PPID == 1 and disposes cleanly", { timeout: 90_000 }, async () => {
    const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const buildScript = join(pkgRoot, "scripts", "build-macos-helper.mjs");
    const bundleDir = makeTempDir("macos-app-bundle-live-");
    const appPath = join(bundleDir, "Test Computer Use.app");
    const iconFixturePath = join(bundleDir, "fixture.icns");
    const iconBytes = Buffer.from("icns\0\0\0\x08", "latin1");
    writeFileSync(iconFixturePath, iconBytes);
    const emptyIconPath = join(bundleDir, "empty.icns");
    writeFileSync(emptyIconPath, Buffer.alloc(0));
    const assetsCarFixturePath = join(bundleDir, "fixture.car");
    const assetsCarBytes = Buffer.from("BOMStore-fixture", "utf8");
    writeFileSync(assetsCarFixturePath, assetsCarBytes);
    const emptyAssetsCarPath = join(bundleDir, "empty.car");
    writeFileSync(emptyAssetsCarPath, Buffer.alloc(0));

    // Rejects invalid --icon, --assets-car, and --icon-name usage before compilation.
    for (const badArgs of [
      ["--icon", iconFixturePath],
      ["--app-bundle", appPath, "--icon"],
      ["--app-bundle", appPath, "--icon", ""],
      ["--app-bundle", appPath, "--icon", "--bundle-id", "com.example.x"],
      ["--app-bundle", appPath, "--icon", emptyIconPath],
      ["--app-bundle", appPath, "--icon", join(bundleDir, "missing.icns")],
      ["--assets-car", assetsCarFixturePath, "--icon-name", "TestHelperIcon"],
      ["--app-bundle", appPath, "--assets-car", assetsCarFixturePath],
      ["--app-bundle", appPath, "--icon-name", "TestHelperIcon"],
      ["--app-bundle", appPath, "--assets-car", "", "--icon-name", "TestHelperIcon"],
      ["--app-bundle", appPath, "--assets-car", assetsCarFixturePath, "--icon-name", ""],
      ["--app-bundle", appPath, "--assets-car", "--bundle-id", "--icon-name", "TestHelperIcon"],
      ["--app-bundle", appPath, "--assets-car", assetsCarFixturePath, "--icon-name", "--bundle-id"],
      ["--app-bundle", appPath, "--assets-car", emptyAssetsCarPath, "--icon-name", "TestHelperIcon"],
      ["--app-bundle", appPath, "--assets-car", join(bundleDir, "missing.car"), "--icon-name", "TestHelperIcon"],
    ]) {
      expect(() =>
        execFileSync(process.execPath, [buildScript, ...badArgs], { stdio: "pipe", timeout: 10_000 }),
      ).toThrow();
    }

    execFileSync(
      process.execPath,
      [
        buildScript,
        "--app-bundle", appPath,
        "--bundle-id", "com.example.test-computer-use",
        "--bundle-name", "Test Computer Use",
        "--bundle-version", "0.1.0",
        "--icon", iconFixturePath,
        "--assets-car", assetsCarFixturePath,
        "--icon-name", "TestHelperIcon",
      ],
      { stdio: "pipe", timeout: 90_000 },
    );

    const plist = readFileSync(join(appPath, "Contents", "Info.plist"), "utf8");
    expect(plist).toContain("com.example.test-computer-use");
    expect(plist).toContain("<key>LSUIElement</key>");
    expect(plist).toContain("<key>CFBundleIconFile</key>");
    expect(plist).toContain("<string>icon.icns</string>");
    expect(plist).toContain("<key>CFBundleIconName</key>");
    expect(plist).toContain("<string>TestHelperIcon</string>");
    const bundledIconPath = join(appPath, "Contents", "Resources", "icon.icns");
    expect(existsSync(bundledIconPath)).toBe(true);
    expect(readFileSync(bundledIconPath)).toEqual(iconBytes);
    const bundledAssetsCarPath = join(appPath, "Contents", "Resources", "Assets.car");
    expect(existsSync(bundledAssetsCarPath)).toBe(true);
    expect(readFileSync(bundledAssetsCarPath)).toEqual(assetsCarBytes);

    // Rebuilding the same bundle without --icon/--assets-car removes stale resources and omits both plist keys.
    execFileSync(
      process.execPath,
      [
        buildScript,
        "--app-bundle", appPath,
        "--bundle-id", "com.example.test-computer-use",
        "--bundle-name", "Test Computer Use",
        "--bundle-version", "0.1.0",
      ],
      { stdio: "pipe", timeout: 90_000 },
    );
    const plistWithoutIcon = readFileSync(join(appPath, "Contents", "Info.plist"), "utf8");
    expect(plistWithoutIcon).not.toContain("CFBundleIconFile");
    expect(plistWithoutIcon).not.toContain("CFBundleIconName");
    expect(existsSync(bundledIconPath)).toBe(false);
    expect(existsSync(bundledAssetsCarPath)).toBe(false);

    const provider = createMacosComputerProvider({
      helperPaths: { macos: appPath },
      idleTimeoutMs: 30_000,
    });
    let udsPid: number | undefined;
    try {
      const perms = await provider.permissions();
      expect(perms.map((p) => p.id)).toEqual(["accessibility", "screenshots"]);
      const apps = await provider.listApps();
      expect(apps.length).toBeGreaterThan(0);

      // Find the running LaunchServices helper process and confirm PPID == 1 (launchd)
      const psOut = execFileSync("ps", ["-ax", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
      const helperLine = psOut
        .split("\n")
        .find((line) => line.includes("Test Computer Use.app/Contents/MacOS/Test Computer Use") && line.includes("--socket"));
      expect(helperLine).toBeTruthy();
      const parts = helperLine!.trim().split(/\s+/);
      udsPid = Number.parseInt(parts[0]!, 10);
      const ppid = Number.parseInt(parts[1]!, 10);
      expect(udsPid).toBeGreaterThan(1);
      expect(ppid).toBe(1);

      // Confirm token file was unlinked immediately by Swift helper AND wrong token is rejected on UDS!
      const tokenFlagIdx = parts.indexOf("--token-file");
      if (tokenFlagIdx !== -1 && parts[tokenFlagIdx + 1]) {
        expect(existsSync(parts[tokenFlagIdx + 1]!)).toBe(false);
      }
      const socketFlagIdx = parts.indexOf("--socket");
      expect(socketFlagIdx).toBeGreaterThan(-1);
      const liveSocketPath = parts[socketFlagIdx + 1]!;
      expect(statSync(liveSocketPath).mode & 0o777).toBe(0o600);
      const badTokenResp = await new Promise<string>((resolvePromise, rejectPromise) => {
        const s = createConnection(liveSocketPath);
        let out = "";
        s.setTimeout(3_000, () => { s.destroy(); rejectPromise(new Error("timeout")); });
        s.once("error", rejectPromise);
        s.on("data", (chunk) => { out += chunk.toString("utf8"); });
        s.once("close", () => resolvePromise(out.trim()));
        s.once("connect", () => { s.write('{"auth":"wrong-token-1234567890"}\n'); });
      });
      expect(JSON.parse(badTokenResp)).toMatchObject({ ok: false, code: "permission_denied" });

      // P0-1 regression: rogue client connects and immediately destroys socket (SIGPIPE stress);
      // primary authenticated session must survive and continue serving requests!
      await new Promise<void>((resolvePromise) => {
        const rogue = createConnection(liveSocketPath);
        rogue.once("connect", () => { rogue.destroy(); resolvePromise(); });
        rogue.once("error", () => resolvePromise());
      });
      await new Promise((r) => setTimeout(r, 100));
      const appsAfterRogue = await provider.listApps();
      expect(appsAfterRogue.length).toBeGreaterThan(0);

      await provider.dispose();
      await new Promise((r) => setTimeout(r, 250));
      let stillAlive = true;
      try {
        execFileSync("ps", ["-p", String(udsPid)], { stdio: "ignore" });
      } catch {
        stillAlive = false;
      }
      expect(stillAlive).toBe(false);

      // P1-B2 regression: pipelined requests on UDS + abrupt client EOF cleanly exits helper (0 orphan).
      const pipeDir = makeTempDir("macos-uds-pipe-");
      const pipeSock = join(pipeDir, "s");
      const pipeTok = join(pipeDir, "t");
      const tokVal = "abcdef0123456789abcdef0123456789";
      chmodSync(pipeDir, 0o700);
      writeFileSync(pipeTok, `${tokVal}\n`, { mode: 0o600 });
      chmodSync(pipeTok, 0o600);
      execFileSync("/usr/bin/open", [
        "-g", "-n", "-a", appPath, "--args", "--socket", pipeSock, "--token-file", pipeTok, "--idle-timeout-ms", "30000",
      ]);
      const waitDeadline = Date.now() + 8_000;
      while (!existsSync(pipeSock) && Date.now() < waitDeadline) await new Promise((r) => setTimeout(r, 50));
      expect(existsSync(pipeSock)).toBe(true);
      const { pid: eofPid, lines: pipedLines } = await new Promise<{ pid: number; lines: unknown[] }>((resolvePromise, rejectPromise) => {
        const s = createConnection(pipeSock);
        let acc = "";
        const lines: unknown[] = [];
        s.setTimeout(5_000, () => { s.destroy(); rejectPromise(new Error("pipelined timeout")); });
        s.once("error", rejectPromise);
        s.on("data", (chunk) => {
          acc += chunk.toString("utf8");
          for (let nl = acc.indexOf("\n"); nl !== -1; nl = acc.indexOf("\n")) {
            const raw = acc.slice(0, nl).trim();
            acc = acc.slice(nl + 1);
            if (raw) lines.push(JSON.parse(raw));
          }
          if (lines.length >= 3) {
            const authObj = lines[0] as { pid: number };
            s.destroy(); // Abrupt EOF without shutdown op!
            resolvePromise({ pid: authObj.pid, lines });
          }
        });
        s.once("connect", () => {
          // Send auth + two pipelined RPCs in a single write!
          s.write(`${JSON.stringify({ auth: tokVal })}\n${JSON.stringify({ op: "permissions" })}\n${JSON.stringify({ op: "permissions" })}\n`);
        });
      });
      expect(pipedLines[0]).toMatchObject({ ok: true });
      expect(pipedLines[1]).toMatchObject({ ok: true });
      expect(pipedLines[2]).toMatchObject({ ok: true });
      await new Promise((r) => setTimeout(r, 300));
      let eofAlive = true;
      try { execFileSync("ps", ["-p", String(eofPid)], { stdio: "ignore" }); } catch { eofAlive = false; }
      expect(eofAlive).toBe(false);

      // P1-A2 regression: mid-connect dispose() rejects cleanly without leaking helper process.
      const raceProvider = createMacosComputerProvider({
        helperPaths: { macos: appPath },
        idleTimeoutMs: 30_000,
      });
      const raceCall = raceProvider.listApps();
      await new Promise((r) => setTimeout(r, 30));
      await raceProvider.dispose();
      await expect(raceCall).rejects.toMatchObject({ code: "helper_unavailable" });

      // Regression: standalone Node process (no Vitest handles keeping the event loop alive)
      // must stay ref'd while waiting for LaunchServices UDS connect + dispose cleanly.
      const distEntry = join(pkgRoot, "dist/index.js");
      if (existsSync(distEntry)) {
        const out = execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { createComputerDriver } from ${JSON.stringify(distEntry)};
const d = createComputerDriver({ helperPaths: { macos: ${JSON.stringify(appPath)} } });
try {
  const s = await d.status();
  console.log(JSON.stringify({ platform: s.platform, permissions: s.permissions.length }));
} finally {
  await d.dispose();
}`,
          ],
          { encoding: "utf8", timeout: 15_000 },
        ).trim();
        expect(JSON.parse(out)).toEqual({ platform: "macos", permissions: 2 });
      }
    } finally {
      await provider.dispose();
    }
  });

  it("enforces macOS Swift hit-test, launchApp bundle isolation, and captureDisplay guards via compiled Swift execution", { timeout: 90_000 }, () => {
    const swiftc = findInstalledSwiftc();
    expect(swiftc).toBeTruthy();
    const scratch = makeTempDir("macos-sec-harness-");
    const mainSrc = readFileSync(resolveNativeAssetPath("macos/main.swift"), "utf8");
    const entryMarker = "signal(SIGPIPE, SIG_IGN)";
    const markerIdx = mainSrc.indexOf(entryMarker);
    expect(markerIdx).toBeGreaterThan(0);
    const helperLibPath = join(scratch, "helper_main.swift");
    writeFileSync(helperLibPath, mainSrc.slice(0, markerIdx), "utf8");

    // Create temp allowed root & outside dir with real/fake .app bundles and symlinks
    const allowedRoot = join(scratch, "AllowedApps");
    const outsideRoot = join(scratch, "OutsideApps");
    mkdirSync(allowedRoot, { recursive: true });
    mkdirSync(outsideRoot, { recursive: true });

    const makeFakeApp = (rootDir: string, appName: string, bundleId: string): string => {
      const appPath = join(rootDir, `${appName}.app`);
      mkdirSync(join(appPath, "Contents"), { recursive: true });
      writeFileSync(
        join(appPath, "Contents", "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleName</key><string>${appName}</string>
</dict></plist>\n`,
        "utf8",
      );
      return appPath;
    };

    const safeApp = makeFakeApp(allowedRoot, "SafeEditor", "com.example.safe-editor");
    const blockedApp = makeFakeApp(allowedRoot, "1Password", "com.1password.1password");
    const spoofedApp = makeFakeApp(allowedRoot, "TotallySafe", "com.1password.1password");
    const outsideApp = makeFakeApp(outsideRoot, "EscapedTool", "com.example.escaped");
    const symEscape = join(allowedRoot, "EscapeLink.app");
    symlinkSync(outsideApp, symEscape, "dir");
    const symBlocked = join(allowedRoot, "InnocentAlias.app");
    symlinkSync(blockedApp, symBlocked, "dir");
    const plainFile = join(allowedRoot, "not-an-app.sh");
    writeFileSync(plainFile, "#!/bin/sh\n", "utf8");

    const driverPath = join(scratch, "main.swift");
    writeFileSync(
      driverPath,
      `
import CoreGraphics
import Foundation

func codeOf(_ block: () throws -> Void) -> String {
  do { try block(); return "ok" }
  catch let e as HelperError { return e.code }
  catch { return "other:\\(error)" }
}

let args = CommandLine.arguments
let allowedRoot = URL(fileURLWithPath: args[1]).resolvingSymlinksInPath().standardizedFileURL.path
let safeApp = URL(fileURLWithPath: args[2])
let symEscape = URL(fileURLWithPath: args[3])
let symBlocked = URL(fileURLWithPath: args[4])
let spoofedApp = URL(fileURLWithPath: args[5])
let plainFile = URL(fileURLWithPath: args[6])

let winBounds = CGRect(x: 100, y: 200, width: 400, height: 300)
let targetEntry = OnScreenWindowEntry(windowId: 42, pid: 1000, ownerName: "Notes", bundleId: "com.apple.Notes", layer: 0, alpha: 1.0, bounds: winBounds)
let samePidPopupIn = OnScreenWindowEntry(windowId: 44, pid: 1000, ownerName: "Notes", bundleId: "com.apple.Notes", layer: 101, alpha: 1.0, bounds: CGRect(x: 150, y: 250, width: 150, height: 100))
let samePidMenuOut = OnScreenWindowEntry(windowId: 45, pid: 1000, ownerName: "Notes", bundleId: "com.apple.Notes", layer: 101, alpha: 1.0, bounds: CGRect(x: 200, y: 480, width: 180, height: 120))
let blockedOverlay = OnScreenWindowEntry(windowId: 99, pid: 2000, ownerName: "1Password", bundleId: "com.1password.1password", layer: 3, alpha: 1.0, bounds: CGRect(x: 150, y: 250, width: 200, height: 200))
let blockedOutOfBounds = OnScreenWindowEntry(windowId: 94, pid: 2000, ownerName: "1Password", bundleId: "com.1password.1password", layer: 3, alpha: 1.0, bounds: CGRect(x: 520, y: 250, width: 200, height: 200))
let secOverlay = OnScreenWindowEntry(windowId: 98, pid: 2001, ownerName: "SecurityAgent", bundleId: "com.apple.SecurityAgent", layer: 10, alpha: 1.0, bounds: CGRect(x: 150, y: 250, width: 200, height: 200))
let foreignOverlay = OnScreenWindowEntry(windowId: 97, pid: 2002, ownerName: "Terminal", bundleId: "com.apple.Terminal", layer: 0, alpha: 1.0, bounds: CGRect(x: 150, y: 250, width: 200, height: 200))
let foreignOut = OnScreenWindowEntry(windowId: 93, pid: 2002, ownerName: "Terminal", bundleId: "com.apple.Terminal", layer: 0, alpha: 1.0, bounds: CGRect(x: 520, y: 250, width: 200, height: 200))
let siblingWin = OnScreenWindowEntry(windowId: 43, pid: 1000, ownerName: "Notes", bundleId: "com.apple.Notes", layer: 0, alpha: 1.0, bounds: CGRect(x: 150, y: 250, width: 200, height: 200))
let siblingWinOut = OnScreenWindowEntry(windowId: 46, pid: 1000, ownerName: "Notes", bundleId: "com.apple.Notes", layer: 0, alpha: 1.0, bounds: CGRect(x: 520, y: 250, width: 200, height: 200))
let transparentOverlay = OnScreenWindowEntry(windowId: 96, pid: 2003, ownerName: "Overlay", bundleId: "com.example.overlay", layer: 5, alpha: 0.0, bounds: CGRect(x: 0, y: 0, width: 1000, height: 1000))
let invisibleBlockedHelper = OnScreenWindowEntry(windowId: 92, pid: 2000, ownerName: "1Password", bundleId: "com.1password.1password", layer: 0, alpha: 0.0, bounds: CGRect(x: 0, y: 0, width: 400, height: 300))
let blockedOtherDisplay = OnScreenWindowEntry(windowId: 95, pid: 2000, ownerName: "1Password", bundleId: "com.1password.1password", layer: 0, alpha: 1.0, bounds: CGRect(x: 2000, y: 0, width: 400, height: 300))

let shotBlocked1p = checkWindowCaptureOwner(name: "1Password", bundleId: "com.1password.1password", format: "png")
let shotBlockedSec = checkWindowCaptureOwner(name: "SecurityAgent", bundleId: "com.apple.SecurityAgent", format: "png")
let permState = HelperState()
func reqResult(_ json: String) -> String {
  let resp = processRequestLine(json, state: permState)
  if (resp["ok"] as? Bool) == true { return "ok" }
  return (resp["code"] as? String) ?? "missing"
}

let results: [String: String] = [
  "oobLow": codeOf { try validatePointerHitTest(at: CGPoint(x: 99, y: 250), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [targetEntry]) },
  "oobHigh": codeOf { try validatePointerHitTest(at: CGPoint(x: 500, y: 250), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [targetEntry]) },
  "noBounds": codeOf { try validatePointerHitTest(at: CGPoint(x: 200, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: nil, entries: [targetEntry]) },
  "nilEntries": codeOf { try validatePointerHitTest(at: CGPoint(x: 200, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: nil) },
  "blocked1p": codeOf { try validatePointerHitTest(at: CGPoint(x: 200, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [blockedOverlay, targetEntry]) },
  "blockedOut": codeOf { try validatePointerHitTest(at: CGPoint(x: 550, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [blockedOutOfBounds, targetEntry]) },
  "secPrompt": codeOf { try validatePointerHitTest(at: CGPoint(x: 200, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [secOverlay, targetEntry]) },
  "foreignWin": codeOf { try validatePointerHitTest(at: CGPoint(x: 200, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [foreignOverlay, targetEntry]) },
  "foreignOut": codeOf { try validatePointerHitTest(at: CGPoint(x: 550, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [foreignOut, targetEntry]) },
  "wrongSibling": codeOf { try validatePointerHitTest(at: CGPoint(x: 200, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [siblingWin, targetEntry]) },
  "wrongSiblingOut": codeOf { try validatePointerHitTest(at: CGPoint(x: 550, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [siblingWinOut, targetEntry]) },
  "samePidPopupIn": codeOf { try validatePointerHitTest(at: CGPoint(x: 200, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [samePidPopupIn, targetEntry]) },
  "samePidMenuOut": codeOf { try validatePointerHitTest(at: CGPoint(x: 250, y: 550), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [samePidMenuOut, targetEntry]) },
  "transparentSkip": codeOf { try validatePointerHitTest(at: CGPoint(x: 200, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [transparentOverlay, targetEntry]) },
  "exactMatch": codeOf { try validatePointerHitTest(at: CGPoint(x: 200, y: 300), targetPid: 1000, targetWindowId: 42, targetBounds: winBounds, entries: [targetEntry]) },
  "badSlash": codeOf { _ = try validateLaunchAppName("Sub/Evil") },
  "badBackslash": codeOf { _ = try validateLaunchAppName("Sub\\\\Evil") },
  "badTraversal": codeOf { _ = try validateLaunchAppName("../Evil") },
  "badNul": codeOf { _ = try validateLaunchAppName("Notes\\u{0000}x") },
  "badNewline": codeOf { _ = try validateLaunchAppName("Notes\\nCalc") },
  "badHidden": codeOf { _ = try validateLaunchAppName(".Hidden") },
  "validBundle": codeOf { _ = try validateResolvedAppBundle(safeApp, allowedRoots: [allowedRoot]) },
  "symlinkOutside": codeOf { _ = try validateResolvedAppBundle(symEscape, allowedRoots: [allowedRoot]) },
  "symlinkToBlocked": codeOf { _ = try validateResolvedAppBundle(symBlocked, allowedRoots: [allowedRoot]) },
  "spoofedBundleId": codeOf { _ = try validateResolvedAppBundle(spoofedApp, allowedRoots: [allowedRoot]) },
  "nonAppFile": codeOf { _ = try validateResolvedAppBundle(plainFile, allowedRoots: [allowedRoot]) },
  "capNilEntries": codeOf { try assertWindowEntriesAllowCapture(nil) },
  "capBlockedOnDisplay": codeOf { try assertWindowEntriesAllowCapture([targetEntry, blockedOverlay], displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900)) },
  "capSecOnDisplay": codeOf { try assertWindowEntriesAllowCapture([targetEntry, secOverlay], displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900)) },
  "capBlockedOtherDisplay": codeOf { try assertWindowEntriesAllowCapture([targetEntry, blockedOtherDisplay], displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900)) },
  "capInvisibleBlockedSkip": codeOf { try assertWindowEntriesAllowCapture([targetEntry, invisibleBlockedHelper], displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900)) },
  "capNormalOnly": codeOf { try assertWindowEntriesAllowCapture([targetEntry], displayRect: CGRect(x: 0, y: 0, width: 1440, height: 900)) },
  "shotBlocked1pCode": (shotBlocked1p?["code"] as? String) ?? "missing",
  "shotBlockedSecCode": (shotBlockedSec?["code"] as? String) ?? "missing",
  "shotBlocked1pPath": (shotBlocked1p?["path"] as? String) ?? "missing",
  "permNoPrompt": reqResult("{\\"op\\":\\"permissions\\"}"),
  "permNullPrompt": reqResult("{\\"op\\":\\"permissions\\",\\"params\\":{\\"prompt\\":null}}"),
  "permEmptyPrompt": reqResult("{\\"op\\":\\"permissions\\",\\"params\\":{\\"prompt\\":\\"\\"}}"),
  "permBogusPrompt": reqResult("{\\"op\\":\\"permissions\\",\\"params\\":{\\"prompt\\":\\"bogus\\"}}"),
  "permNumPrompt": reqResult("{\\"op\\":\\"permissions\\",\\"params\\":{\\"prompt\\":123}}"),
  "permBoolPrompt": reqResult("{\\"op\\":\\"permissions\\",\\"params\\":{\\"prompt\\":true}}"),
]

let data = try! JSONSerialization.data(withJSONObject: results, options: [])
print(String(data: data, encoding: .utf8)!)
`,
      "utf8",
    );

    const outBin = join(scratch, "sec-harness");
    const arch = process.arch === "x64" ? "x86_64" : "arm64";
    const sdkPath = execFileSync("xcrun", ["--show-sdk-path"], { encoding: "utf8", timeout: 5_000 }).trim();
    execFileSync(
      swiftc!,
      [
        "-target", `${arch}-apple-macos13.4`,
        ...(sdkPath ? ["-sdk", sdkPath] : []),
        "-framework", "AppKit", "-framework", "ApplicationServices", "-framework", "CoreGraphics",
        "-framework", "CoreImage", "-framework", "CoreMedia", "-framework", "CoreText",
        "-framework", "ImageIO", "-framework", "ScreenCaptureKit", "-framework", "UniformTypeIdentifiers",
        helperLibPath,
        resolveNativeAssetPath("macos/primitives.swift"),
        resolveNativeAssetPath("macos/uds.swift"),
        driverPath,
        "-o", outBin,
      ],
      { stdio: "pipe", timeout: 90_000 },
    );

    const out = execFileSync(
      outBin,
      [allowedRoot, safeApp, symEscape, symBlocked, spoofedApp, plainFile],
      { encoding: "utf8", timeout: 15_000 },
    ).trim();
    expect(JSON.parse(out)).toEqual({
      oobLow: "invalid_argument",
      oobHigh: "invalid_argument",
      noBounds: "window_not_focused",
      nilEntries: "window_not_focused",
      blocked1p: "app_blocked",
      blockedOut: "app_blocked",
      secPrompt: "security_prompt_blocked",
      foreignWin: "window_not_focused",
      foreignOut: "invalid_argument",
      wrongSibling: "window_not_focused",
      wrongSiblingOut: "invalid_argument",
      samePidPopupIn: "ok",
      samePidMenuOut: "ok",
      transparentSkip: "ok",
      exactMatch: "ok",
      badSlash: "invalid_argument",
      badBackslash: "invalid_argument",
      badTraversal: "invalid_argument",
      badNul: "invalid_argument",
      badNewline: "invalid_argument",
      badHidden: "invalid_argument",
      validBundle: "ok",
      symlinkOutside: "permission_denied",
      symlinkToBlocked: "app_blocked",
      spoofedBundleId: "app_blocked",
      nonAppFile: "permission_denied",
      capNilEntries: "accessibility_error",
      capBlockedOnDisplay: "app_blocked",
      capSecOnDisplay: "security_prompt_blocked",
      capBlockedOtherDisplay: "ok",
      capInvisibleBlockedSkip: "ok",
      capNormalOnly: "ok",
      shotBlocked1pCode: "app_blocked",
      shotBlockedSecCode: "security_prompt_blocked",
      shotBlocked1pPath: "",
      permNoPrompt: "ok",
      permNullPrompt: "ok",
      permEmptyPrompt: "invalid_argument",
      permBogusPrompt: "invalid_argument",
      permNumPrompt: "invalid_argument",
      permBoolPrompt: "invalid_argument",
    });
  });
});
}
