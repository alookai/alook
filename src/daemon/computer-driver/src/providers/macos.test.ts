import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ComputerError } from "../contract.js";
import { createNdjsonProcessHost, type NdjsonProcessHost } from "../host-process.js";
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
    expect(compileCount).toBe(1);
  });

  it("declares truthful capabilities, sets replayable flags, and maps helper errors cleanly", async () => {
    const caps = macosCapabilities();
    expect(caps.platform).toBe("macos");
    expect(caps.actions.click).toBe(true);
    expect(caps.observation.screenshots).toBe(true);
    expect(caps.background).toEqual({ semanticActions: true, pointer: false, keyboard: false });

    const seenCalls: Array<{ method: string; replayable?: boolean }> = [];
    const provider = createMacosComputerProvider(
      { helperPaths: { macos: "/fake/bin" } },
      {
        isExecutable: () => true,
        createHost: () => ({
          isRunning: true,
          pid: 9999,
          async call(req: unknown, opts) {
            const payload = req as { id: number; method: string; params: Record<string, unknown> };
            seenCalls.push({ method: payload.method, replayable: opts?.replayable });
            if (payload.method === "permissions") {
              return { id: payload.id, ok: true, result: [{ id: "accessibility", granted: true, status: "granted" }] } as never;
            }
            if (payload.method === "action") {
              return {
                id: payload.id,
                ok: false,
                error: {
                  code: "background_unavailable",
                  message: "Window not focused.",
                  hint: "Pass --restore-window.",
                  details: { active: false },
                },
              } as never;
            }
            return {
              id: payload.id,
              ok: false,
              error: { code: "unknown_weird_code", message: "Unexpected helper issue." },
            } as never;
          },
          async dispose() {},
        }),
      },
    );

    const perms = await provider.permissions();
    expect(perms).toHaveLength(1);
    await expect(provider.action("click", { app: "Notes", x: 1, y: 2 })).rejects.toMatchObject({
      code: "background_unavailable",
      hint: "Pass --restore-window.",
      details: { active: false },
    });
    await expect(provider.launchApp({ app: "Notes" })).rejects.toMatchObject({
      code: "accessibility_error",
    });

    expect(seenCalls).toEqual([
      { method: "permissions", replayable: true },
      { method: "action", replayable: false },
      { method: "launchApp", replayable: false },
    ]);
    await provider.dispose();
  });
});

const hasMacosSwiftc = process.platform === "darwin" && findInstalledSwiftc() !== null;

describe.skipIf(!hasMacosSwiftc)("macOS live Swift helper integration", () => {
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
        createHost: (bin, opts) => {
          activeHost = createNdjsonProcessHost({
            command: bin,
            args: ["--serve"],
            env: opts.env,
            idleTimeoutMs: opts.idleTimeoutMs,
            requestTimeoutMs: opts.requestTimeoutMs,
          });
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
      await expect(provider.listWindows({ app: "1Password" })).rejects.toMatchObject({
        code: "app_blocked",
      });

      // Read-only listWindows on Finder (or first running app); succeeds if AX granted, or returns clean permission_denied
      const axGranted = perms.find((p) => p.id === "accessibility")?.granted === true;
      const targetApp = apps.find((a) => a.bundleId === "com.apple.finder")?.name ?? apps[0]!.name;
      if (axGranted) {
        const windows = await provider.listWindows({ app: targetApp });
        expect(Array.isArray(windows)).toBe(true);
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
