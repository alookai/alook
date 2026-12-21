import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ComputerError } from "../contract.js";
import { createNdjsonProcessHost, resolveNativeAssetPath, type NdjsonProcessHost } from "../host-process.js";
import {
  createMacosComputerProvider,
  findInstalledSwiftc,
  macosCapabilities,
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
    await expect(provider.launchApp({ app: "Notes" })).rejects.toMatchObject({
      code: "accessibility_error",
    });

    expect(seenCalls).toEqual([
      { op: "permissions", replayable: true },
      { op: "action", replayable: false },
      { op: "launchApp", replayable: false },
    ]);
    await provider.dispose();
  });

  it("enables AXManualAccessibility, background /usr/bin/open -g launch, wrapper pruning, click evidence, and JSON hints in main.swift", () => {
    const source = readFileSync(resolveNativeAssetPath("macos/main.swift"), "utf8");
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

      // Read-only listWindows on Finder (or first running app); succeeds if AX granted, or returns clean permission_denied
      const axGranted = perms.find((p) => p.id === "accessibility")?.granted === true;
      const targetApp = apps.find((a) => a.bundleId === "com.apple.finder")?.name ?? apps[0]!.name;
      if (axGranted) {
        const windows = await provider.listWindows({ app: targetApp });
        expect(Array.isArray(windows)).toBe(true);

        // Background launchApp({ activate: false }) creates an immediately observable window without stealing focus
        const frontBefore = apps.find((a) => a.active)?.bundleId;
        const calcWasRunning = apps.some((a) => a.bundleId === "com.apple.calculator");
        try {
          const launched = await provider.launchApp({ app: "Calculator", activate: false });
          expect(launched.pid).toBeGreaterThan(1);
          const calcSnap = await provider.getAppState({ app: "Calculator", noScreenshot: true });
          expect(calcSnap.elementCount).toBeGreaterThan(0);
          expect(calcSnap.treeText).toBeTruthy();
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
});
}
