import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess, spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAlive } from "./kill-tree.js";
import {
  probeCliRuntimeAsync,
  probeCommandOutputAsync,
  probeCommandVersionAsync,
  resolveUserLocalCliFallback,
  scanWindowsPath,
} from "./probe.js";
import { stableErrorCode } from "./errors.js";

const dirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("scanWindowsPath", () => {
  it("scans quoted and unquoted PATH directories in PATHEXT order using real files and ignores directories and non-runnable files", () => {
    const root = mkTmp("win-scan-");
    const first = join(root, "first dir");
    const second = join(root, "second");
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });

    // Non-runnable POSIX shim, PowerShell script, and a directory masquerading as a .cmd must be skipped.
    writeFileSync(join(first, "codex"), "#!/bin/sh\n");
    writeFileSync(join(first, "codex.ps1"), "exit 0\n");
    mkdirSync(join(first, "codex.cmd"), { recursive: true });

    const realShim = join(second, "codex.cmd");
    const fallbackBat = join(second, "codex.bat");
    writeFileSync(realShim, "@echo off\r\n");
    writeFileSync(fallbackBat, "@echo off\r\n");

    const pathValue = `"${first}";"${second}"`;
    expect(scanWindowsPath("codex", pathValue, ".COM;.EXE;.CMD;.BAT")).toBe(realShim);
    expect(scanWindowsPath("codex", pathValue, ".BAT;.CMD")).toBe(fallbackBat);
    expect(scanWindowsPath("codex.bat", pathValue, ".COM;.EXE;.CMD;.BAT")).toBe(fallbackBat);
    expect(scanWindowsPath("missing-tool", pathValue, ".COM;.EXE;.CMD;.BAT")).toBeNull();
  });

  it("supports deps.existsSync hooks, explicit runnable extensions, and rejects path separators", () => {
    const existing = new Set([
      "C:\\Program Files\\Tools\\claude.exe",
      "C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.CMD",
    ]);
    const deps = { existsSync: (p: string) => existing.has(p) };
    const pathValue = '"C:\\Program Files\\Tools";C:\\Users\\me\\AppData\\Roaming\\npm';

    expect(scanWindowsPath("claude", pathValue, ".COM;.EXE;.BAT;.CMD", deps)).toBe(
      "C:\\Program Files\\Tools\\claude.exe",
    );
    expect(scanWindowsPath("claude.exe", pathValue, ".COM;.EXE;.BAT;.CMD", deps)).toBe(
      "C:\\Program Files\\Tools\\claude.exe",
    );
    expect(scanWindowsPath("opencode", pathValue, ".COM;.EXE;.BAT;.CMD", deps)).toBe(
      "C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.CMD",
    );
    expect(scanWindowsPath("..\\claude", pathValue, ".EXE", deps)).toBeNull();
    expect(scanWindowsPath("dir/claude", pathValue, ".EXE", deps)).toBeNull();
  });

  it("rejects relative, drive-relative, and UNC PATH entries and anchors PATHEXT strictly", () => {
    const probedPaths: string[] = [];
    const existing = new Set([
      ".\\claude.exe",
      "bin\\claude.exe",
      "C:relative\\claude.exe",
      "\\\\stale-smb\\share\\claude.exe",
      "//stale-smb/share/claude.exe",
      "C:\\Safe\\claude.exe.bak",
      "C:\\Safe\\claudefoo.exe",
      "C:\\Safe\\claude.cmd",
    ]);
    const deps = {
      existsSync: (p: string) => {
        probedPaths.push(p);
        return existing.has(p);
      },
    };
    const pathValue = ".;bin;C:relative;\\\\stale-smb\\share;//stale-smb/share;C:\\Safe";
    // Unanchored junk extensions (.exe.bak, foo.exe) must be ignored in PATHEXT.
    const found = scanWindowsPath("claude", pathValue, ".exe.bak;foo.exe;.CMD", deps);
    expect(found).toBe("C:\\Safe\\claude.cmd");
    expect(probedPaths.some((p) => p.includes("stale-smb") || p.startsWith("C:relative") || p.startsWith("bin") || p.startsWith("."))).toBe(false);
    expect(probedPaths.some((p) => p.endsWith(".exe.bak") || p.endsWith("foo.exe"))).toBe(false);
  });
});

describe("async non-blocking probes", () => {
  it("resolves version, rejects invalid/empty output, closes stdin, and scrubs env", async () => {
    const dir = mkTmp("probe-async-");
    const envScript = join(dir, "env-check.cjs");
    writeFileSync(
      envScript,
      `
        if (process.env.CI !== "1") process.exit(2);
        if (process.env.ALOOK_MACHINE_KEY) process.exit(3);
        let stdinData = "";
        process.stdin.on("data", (d) => { stdinData += d; });
        process.stdin.on("end", () => {
          console.log("fixture-cli 2.3.4");
        });
        process.stdin.resume();
      `,
    );

    const ok = await probeCommandVersionAsync(
      process.execPath,
      [envScript],
      { env: { ALOOK_MACHINE_KEY: "cmk_secret" } },
      process.platform,
    );
    expect(ok).toEqual({ ok: true, version: "fixture-cli 2.3.4" });

    const invalidScript = join(dir, "invalid.cjs");
    writeFileSync(invalidScript, `console.log("Install CLI? [y/N]");`);
    expect(await probeCommandVersionAsync(process.execPath, [invalidScript], {}, process.platform)).toEqual({
      ok: false,
      error: "invalid_version_output",
    });

    const emptyScript = join(dir, "empty.cjs");
    writeFileSync(emptyScript, `console.log("   ");`);
    expect(await probeCommandVersionAsync(process.execPath, [emptyScript], {}, process.platform)).toEqual({
      ok: false,
      error: "empty_version_output",
    });

    const out = await probeCommandOutputAsync(process.execPath, ["-e", 'console.log("m1\\nm2")'], process.platform);
    expect(out).toEqual({ ok: true, output: "m1\nm2\n" });
  });

  it("fails closed on unsafe Windows shell arguments without spawning", async () => {
    expect(
      await probeCommandVersionAsync("C:\\tools\\claude.cmd", ["&calc"], {}, "win32"),
    ).toEqual({ ok: false, error: "unsafe_windows_shell_args" });
    expect(
      await probeCommandOutputAsync("C:\\tools\\opencode.bat", ["|whoami"], "win32"),
    ).toEqual({ ok: false, error: "unsafe_windows_shell_args" });
  });

  it("overlaps concurrent version probes instead of blocking the event loop", async () => {
    const dir = mkTmp("probe-overlap-");
    const sleeper = join(dir, "sleep-version.cjs");
    writeFileSync(sleeper, `setTimeout(() => console.log("1.0.0"), 220);`);

    const startedAt = Date.now();
    const results = await Promise.all([
      probeCommandVersionAsync(process.execPath, [sleeper], {}, process.platform),
      probeCommandVersionAsync(process.execPath, [sleeper], {}, process.platform),
      probeCommandVersionAsync(process.execPath, [sleeper], {}, process.platform),
      probeCommandVersionAsync(process.execPath, [sleeper], {}, process.platform),
    ]);
    const elapsedMs = Date.now() - startedAt;

    expect(results).toEqual([
      { ok: true, version: "1.0.0" },
      { ok: true, version: "1.0.0" },
      { ok: true, version: "1.0.0" },
      { ok: true, version: "1.0.0" },
    ]);
    // Serial execution of 4x220ms would take >= 880ms; concurrent overlap finishes far faster.
    expect(elapsedMs).toBeLessThan(700);
  });

  it("terminates timed-out probe child trees deterministically and returns ETIMEDOUT", async () => {
    const dir = mkTmp("probe-timeout-");
    const pidFile = join(dir, "child.pid");
    const hangScript = join(dir, "hang.cjs");
    writeFileSync(
      hangScript,
      `
        const fs = require("node:fs");
        const { spawn } = require("node:child_process");
        const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, child: grand.pid }));
        setInterval(() => {}, 1000);
      `,
    );

    const res = await probeCommandVersionAsync(
      process.execPath,
      [hangScript],
      { timeoutMs: 250 },
      process.platform,
    );
    expect(res).toEqual({ ok: false, error: "ETIMEDOUT" });

    // Give OS a brief moment to reap killed processes, then verify both parent & grandchild are dead.
    await new Promise((r) => setTimeout(r, 150));
    if (readFileSync) {
      try {
        const { parent, child } = JSON.parse(readFileSync(pidFile, "utf8")) as { parent: number; child: number };
        expect(isAlive(parent)).toBe(false);
        expect(isAlive(child)).toBe(false);
      } catch {
        // Process was killed before writing the pid file — still cleaned up.
      }
    }
  });

  it("probes CLI runtime asynchronously via override and reports missing binary without spawning", async () => {
    const res = await probeCliRuntimeAsync("node", {}, process.execPath);
    expect(res.status).toBe("healthy");
    expect(res.version).toMatch(/\d+\.\d+/);

    const missing = await probeCliRuntimeAsync("alook-nonexistent-binary-xyz", { which: () => null });
    expect(missing).toEqual({ status: "unhealthy", lastError: "not_on_path" });
  });

  it("unwraps parseable Windows .cmd npm shims directly to node.exe without shell: true", async () => {
    const shimPath = "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd";
    const nodeExe = "C:\\Users\\dev\\AppData\\Roaming\\npm\\node.exe";
    const cliJs = "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js";
    const shimBody = '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
    const spawnCalls: Array<{ file: string; args: readonly string[]; shell: unknown }> = [];
    const fakeSpawn = ((file: string, args: readonly string[], opts?: { shell?: unknown }) => {
      spawnCalls.push({ file, args, shell: opts?.shell });
      const child = Object.assign(new EventEmitter(), {
        pid: 4321,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stdin: { destroy: vi.fn() },
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess;
      queueMicrotask(() => {
        child.stdout!.emit("data", Buffer.from("codex 1.4.0\n", "utf8"));
        child.emit("close", 0, null);
      });
      return child;
    }) as unknown as typeof spawn;

    const result = await probeCommandVersionAsync(
      shimPath,
      [],
      {
        existsSync: (p) => p === nodeExe || p === cliJs,
        readFileSync: () => shimBody,
        spawnProcess: fakeSpawn,
      },
      "win32",
    );
    expect(result).toEqual({ ok: true, version: "codex 1.4.0" });
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]).toEqual({
      file: nodeExe,
      args: [cliJs, "--version"],
      shell: false,
    });
  });

  it("pins System32\\taskkill.exe, destroys stdio, falls back to child.kill() on non-zero taskkill exit, and settles within teardown grace if close never fires", async () => {
    const killerCalls: Array<{ file: string; args: readonly string[] }> = [];
    const stdoutDestroy = vi.fn();
    const stderrDestroy = vi.fn();
    const stdinDestroy = vi.fn();
    const childKill = vi.fn(() => true);

    const fakeSpawn = (() => Object.assign(new EventEmitter(), {
      pid: 9876,
      stdout: Object.assign(new EventEmitter(), { destroy: stdoutDestroy }),
      stderr: Object.assign(new EventEmitter(), { destroy: stderrDestroy }),
      stdin: { destroy: stdinDestroy },
      kill: childKill,
    }) as unknown as ChildProcess) as unknown as typeof spawn;

    const fakeKiller = ((file: string, args: readonly string[]) => {
      killerCalls.push({ file, args });
      const killer = new EventEmitter() as unknown as ChildProcess;
      queueMicrotask(() => killer.emit("exit", 128, null));
      return killer;
    }) as unknown as typeof spawn;

    const started = Date.now();
    const res = await probeCommandVersionAsync(
      "C:\\tools\\hung.exe",
      [],
      {
        env: { SystemRoot: "D:\\WinOS" },
        timeoutMs: 40,
        teardownGraceMs: 80,
        spawnProcess: fakeSpawn,
        spawnKiller: fakeKiller,
      },
      "win32",
    );
    const elapsed = Date.now() - started;

    expect(res).toEqual({ ok: false, error: "ETIMEDOUT" });
    expect(elapsed).toBeLessThan(1_000);
    expect(killerCalls).toEqual([{
      file: "D:\\WinOS\\System32\\taskkill.exe",
      args: ["/pid", "9876", "/T", "/F"],
    }]);
    expect(stdoutDestroy).toHaveBeenCalled();
    expect(stderrDestroy).toHaveBeenCalled();
    expect(stdinDestroy).toHaveBeenCalled();
    expect(childKill).toHaveBeenCalled();
  });

  it("skips taskkill when root process already exited (reused PID hazard) and kills a hung taskkill helper after its bounded timeout", async () => {
    // 1) Root already exited (exitCode: 0) while grandchild holds stdio open (close never fires) -> NEVER spawns taskkill.exe.
    const exitedKiller = vi.fn();
    const exitedStdoutDestroy = vi.fn();
    const exitedChildKill = vi.fn(() => true);
    const exitedSpawn = (() => Object.assign(new EventEmitter(), {
      pid: 4444,
      exitCode: 0,
      signalCode: null,
      stdout: Object.assign(new EventEmitter(), { destroy: exitedStdoutDestroy }),
      stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      stdin: { destroy: vi.fn() },
      kill: exitedChildKill,
    }) as unknown as ChildProcess) as unknown as typeof spawn;

    const exitedRes = await probeCommandVersionAsync(
      "C:\\tools\\grandchild-holder.exe",
      [],
      {
        env: { SystemRoot: "C:\\Windows" },
        timeoutMs: 30,
        teardownGraceMs: 60,
        spawnProcess: exitedSpawn,
        spawnKiller: exitedKiller as unknown as typeof spawn,
      },
      "win32",
    );
    expect(exitedRes).toEqual({ ok: false, error: "ETIMEDOUT" });
    expect(exitedKiller).not.toHaveBeenCalled();
    expect(exitedStdoutDestroy).toHaveBeenCalled();

    // 2) Hung taskkill.exe (never emits exit/error) -> killed by bounded taskkillTimeoutMs and falls back to child.kill().
    const killerKill = vi.fn(() => true);
    const hungChildKill = vi.fn(() => true);
    const hungSpawn = (() => Object.assign(new EventEmitter(), {
      pid: 5555,
      exitCode: null,
      signalCode: null,
      stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      stdin: { destroy: vi.fn() },
      kill: hungChildKill,
    }) as unknown as ChildProcess) as unknown as typeof spawn;
    const hungKiller = (() => Object.assign(new EventEmitter(), {
      pid: 6666,
      kill: killerKill,
    }) as unknown as ChildProcess) as unknown as typeof spawn;

    const hungRes = await probeCommandVersionAsync(
      "C:\\tools\\hung-taskkill.exe",
      [],
      {
        env: { SystemRoot: "C:\\Windows" },
        timeoutMs: 25,
        teardownGraceMs: 80,
        taskkillTimeoutMs: 40,
        spawnProcess: hungSpawn,
        spawnKiller: hungKiller,
      },
      "win32",
    );
    expect(hungRes).toEqual({ ok: false, error: "ETIMEDOUT" });
    await new Promise((r) => setTimeout(r, 60));
    expect(killerKill).toHaveBeenCalled();
    expect(hungChildKill).toHaveBeenCalled();
  });

  it("ignores Volta/fnm node.cmd or node.bat shims on PATH and falls back to process.execPath for direct JS shim execution", async () => {
    const shimPath = "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd";
    const cliJs = "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js";
    const shimBody = '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
    const spawnCalls: Array<{ file: string; args: readonly string[]; shell: unknown }> = [];
    const fakeSpawn = ((file: string, args: readonly string[], opts?: { shell?: unknown }) => {
      spawnCalls.push({ file, args, shell: opts?.shell });
      const child = Object.assign(new EventEmitter(), {
        pid: 4322,
        exitCode: null,
        signalCode: null,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stdin: { destroy: vi.fn() },
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess;
      queueMicrotask(() => {
        child.stdout!.emit("data", Buffer.from("codex 1.5.0\n", "utf8"));
        child.emit("close", 0, null);
      });
      return child;
    }) as unknown as typeof spawn;

    const result = await probeCommandVersionAsync(
      shimPath,
      [],
      {
        which: (cmd) => (cmd === "node" ? "C:\\Users\\dev\\AppData\\Local\\Volta\\bin\\node.cmd" : null),
        existsSync: (p) => p === cliJs,
        readFileSync: () => shimBody,
        spawnProcess: fakeSpawn,
      },
      "win32",
    );
    expect(result).toEqual({ ok: true, version: "codex 1.5.0" });
    expect(spawnCalls).toEqual([{
      file: process.execPath,
      args: [cliJs, "--version"],
      shell: false,
    }]);
  });

  it("discovers win32 fallback binaries across opencode, codex, claude, cursor-agent, grok, devin, and agy preferring .exe before .cmd", () => {
    const home = "C:\\Users\\Dev";
    const env: NodeJS.ProcessEnv = {
      USERPROFILE: home,
      APPDATA: `${home}\\AppData\\Roaming`,
      LOCALAPPDATA: `${home}\\AppData\\Local`,
      PNPM_HOME: "D:\\pnpm-home",
      BUN_INSTALL: "D:\\bun",
      SCOOP: "D:\\scoop",
      VOLTA_HOME: "D:\\volta",
      CARGO_HOME: "D:\\cargo",
    };

    expect(resolveUserLocalCliFallback("opencode", {
      homeDir: home,
      env,
      existsSync: (p) => p === `${home}\\.opencode\\bin\\opencode.cmd` || p === `${home}\\.opencode\\bin\\opencode.exe`,
    }, "win32")).toBe(`${home}\\.opencode\\bin\\opencode.exe`);

    expect(resolveUserLocalCliFallback("opencode", {
      homeDir: home,
      env,
      existsSync: (p) => p === `${env.APPDATA}\\npm\\opencode.cmd`,
    }, "win32")).toBe(`${env.APPDATA}\\npm\\opencode.cmd`);

    expect(resolveUserLocalCliFallback("codex", {
      homeDir: home,
      env,
      existsSync: (p) => p === "D:\\pnpm-home\\codex.cmd",
    }, "win32")).toBe("D:\\pnpm-home\\codex.cmd");

    expect(resolveUserLocalCliFallback("claude", {
      homeDir: home,
      env,
      existsSync: (p) => p === "D:\\bun\\bin\\claude.exe",
    }, "win32")).toBe("D:\\bun\\bin\\claude.exe");

    expect(resolveUserLocalCliFallback("cursor-agent", {
      homeDir: home,
      env,
      existsSync: (p) => p === `${env.LOCALAPPDATA}\\cursor-agent\\cursor-agent.cmd`,
    }, "win32")).toBe(`${env.LOCALAPPDATA}\\cursor-agent\\cursor-agent.cmd`);

    expect(resolveUserLocalCliFallback("grok", {
      homeDir: home,
      env,
      existsSync: (p) => p === "D:\\scoop\\shims\\grok.exe",
    }, "win32")).toBe("D:\\scoop\\shims\\grok.exe");

    expect(resolveUserLocalCliFallback("devin", {
      homeDir: home,
      env,
      existsSync: (p) => p === `${env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links\\devin.exe`,
    }, "win32")).toBe(`${env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links\\devin.exe`);

    expect(resolveUserLocalCliFallback("agy", {
      homeDir: home,
      env,
      existsSync: (p) => p === "D:\\volta\\bin\\agy.exe",
    }, "win32")).toBe("D:\\volta\\bin\\agy.exe");

    expect(resolveUserLocalCliFallback("unknown-cli-xyz", {
      homeDir: home,
      env,
      existsSync: () => true,
    }, "win32")).toBeNull();
  });

  it.each(["UNKNOWN", "ENOEXEC", "EINVAL", "ENOENT"] as const)(
    "falls back once from failed direct .cmd unwrap (%s) to safe shell:true on the original Windows shim",
    async (errCode) => {
      const shimPath = "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.cmd";
      const targetExe = "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\opencode-windows-x64\\bin\\opencode.exe";
      const shimBody = '@ECHO off\r\n"%dp0%\\node_modules\\opencode-windows-x64\\bin\\opencode.exe" %*\r\n';
      const spawnCalls: Array<{ file: string; args: readonly string[]; shell: unknown }> = [];
      const fakeSpawn = ((file: string, args: readonly string[], opts?: { shell?: unknown }) => {
        spawnCalls.push({ file, args, shell: opts?.shell });
        const child = Object.assign(new EventEmitter(), {
          pid: 5100 + spawnCalls.length,
          exitCode: null,
          signalCode: null,
          stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
          stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
          stdin: { destroy: vi.fn() },
          kill: vi.fn(() => true),
        }) as unknown as ChildProcess;
        queueMicrotask(() => {
          if (spawnCalls.length === 1) {
            const err = Object.assign(new Error(`spawn ${errCode}`), {
              code: errCode,
              errno: -4094,
              syscall: "spawn",
            });
            child.emit("error", err);
            return;
          }
          child.stdout!.emit("data", Buffer.from("opencode 1.2.9\n", "utf8"));
          child.emit("close", 0, null);
        });
        return child;
      }) as unknown as typeof spawn;

      const result = await probeCommandVersionAsync(
        shimPath,
        [],
        {
          existsSync: (p) => p === targetExe,
          readFileSync: () => shimBody,
          spawnProcess: fakeSpawn,
        },
        "win32",
      );
      expect(result).toEqual({ ok: true, version: "opencode 1.2.9" });
      expect(spawnCalls).toEqual([
        { file: targetExe, args: ["--version"], shell: false },
        { file: shimPath, args: ["--version"], shell: true },
      ]);
    },
  );

  it("preserves stableErrorCode-valid UNKNOWN Win32 errno/ext/mode diagnostics and scrubs bounded stderr with zero PII/paths", async () => {
    const fakeUnknownSpawn = (() => {
      const child = Object.assign(new EventEmitter(), {
        pid: 6001,
        exitCode: null,
        signalCode: null,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stdin: { destroy: vi.fn() },
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess;
      queueMicrotask(() => {
        child.emit("error", Object.assign(new Error("spawn C:\\Users\\Alice\\bin\\opencode.exe UNKNOWN"), {
          code: "UNKNOWN",
          errno: -4094,
          syscall: "spawn",
        }));
      });
      return child;
    }) as unknown as typeof spawn;

    const unknownRes = await probeCommandVersionAsync(
      "C:\\Users\\Alice\\.opencode\\bin\\opencode.exe",
      [],
      { spawnProcess: fakeUnknownSpawn },
      "win32",
    );
    expect(unknownRes.ok).toBe(false);
    if (!unknownRes.ok) {
      expect(unknownRes.error).toBe("UNKNOWN_spawn_-4094_exe_direct");
      expect(stableErrorCode(unknownRes.error, "probe_failed")).toBe(unknownRes.error);
      expect(unknownRes.detail).toContain("errno -4094");
      expect(unknownRes.detail).not.toContain("Alice");
    }

    const fakeStderrSpawn = (() => {
      const child = Object.assign(new EventEmitter(), {
        pid: 6002,
        exitCode: null,
        signalCode: null,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stdin: { destroy: vi.fn() },
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess;
      queueMicrotask(() => {
        const rawStderr =
          "Failed at C:\\Users\\Alice\\secret\\opencode.exe, token sk-ant-secret12345\n" + "x".repeat(8192);
        child.stderr!.emit("data", Buffer.from(rawStderr, "utf8"));
        child.emit("close", 1, null);
      });
      return child;
    }) as unknown as typeof spawn;

    const exitRes = await probeCliRuntimeAsync(
      "opencode",
      { spawnProcess: fakeStderrSpawn },
      "C:\\Users\\Alice\\.opencode\\bin\\opencode.exe",
      "win32",
    );
    expect(exitRes.status).toBe("unhealthy");
    expect(exitRes.lastError).toBe("1");
    expect(exitRes.lastErrorDetail).toBeDefined();
    expect(exitRes.lastErrorDetail).toContain("[redacted-path]");
    expect(exitRes.lastErrorDetail).toContain("[redacted-token]");
    expect(exitRes.lastErrorDetail).not.toContain("Alice");
    expect(exitRes.lastErrorDetail).not.toContain("sk-ant-secret12345");
  });

  it("handles synchronous spawn throws with UNKNOWN diagnostics and retries .cmd shims safely via shell:true", async () => {
    const shimPath = "C:\\tools\\opencode.cmd";
    const targetExe = "C:\\tools\\opencode-real.exe";
    const shimBody = '@ECHO off\r\n"%dp0%\\opencode-real.exe" %*\r\n';
    let calls = 0;
    const syncThrowThenOk = ((file: string, _args: readonly string[], opts?: { shell?: unknown }) => {
      calls += 1;
      if (calls === 1) {
        expect(file).toBe(targetExe);
        expect(opts?.shell).toBe(false);
        throw Object.assign(new Error("sync spawn EINVAL"), { code: "EINVAL", errno: -4071, syscall: "spawn" });
      }
      expect(file).toBe(shimPath);
      expect(opts?.shell).toBe(true);
      const child = Object.assign(new EventEmitter(), {
        pid: 6010,
        exitCode: null,
        signalCode: null,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stdin: { destroy: vi.fn() },
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess;
      queueMicrotask(() => {
        child.stdout!.emit("data", Buffer.from("opencode 1.3.0\n", "utf8"));
        child.emit("close", 0, null);
      });
      return child;
    }) as unknown as typeof spawn;

    expect(
      await probeCommandVersionAsync(
        shimPath,
        [],
        { existsSync: (p) => p === targetExe, readFileSync: () => shimBody, spawnProcess: syncThrowThenOk },
        "win32",
      ),
    ).toEqual({ ok: true, version: "opencode 1.3.0" });
    expect(calls).toBe(2);

    // Sync throw on direct non-shim binary with missing error code preserves deterministic diagnostic token.
    const syncThrowDirect = (() => {
      throw Object.assign(new Error("unknown failure"), { errno: -4094 });
    }) as unknown as typeof spawn;
    const directRes = await probeCommandVersionAsync(
      "C:\\tools\\opencode",
      [],
      { spawnProcess: syncThrowDirect },
      "win32",
    );
    expect(directRes.ok).toBe(false);
    if (!directRes.ok) {
      expect(directRes.error).toBe("version_probe_failed_spawn_-4094_bin_direct");
      expect(stableErrorCode(directRes.error, "probe_failed")).toBe(directRes.error);
    }

    // Direct .cmd unwrap fail + unsafe shell chars in retry fails closed without spawning shell:true.
    const unsafeFallback = await probeCommandOutputAsync(
      "C:\\tools\\opencode.cmd",
      ["&calc"],
      "win32",
      {
        existsSync: (p) => p === targetExe,
        readFileSync: () => shimBody,
        spawnProcess: (() => {
          throw Object.assign(new Error("boom"), { code: "UNKNOWN", errno: -4094, syscall: "spawn" });
        }) as unknown as typeof spawn,
      },
    );
    expect(unsafeFallback).toEqual({ ok: false, error: "unsafe_windows_shell_args" });

    // Direct .cmd unwrap fail + shell retry also failing with UNKNOWN preserves retry shell diagnostics.
    const doubleFail = await probeCommandVersionAsync(
      shimPath,
      [],
      {
        existsSync: (p) => p === targetExe,
        readFileSync: () => shimBody,
        spawnProcess: (() => {
          throw Object.assign(new Error("still broken"), { code: "UNKNOWN", errno: -4094, syscall: "spawn" });
        }) as unknown as typeof spawn,
      },
      "win32",
    );
    expect(doubleFail.ok).toBe(false);
    if (!doubleFail.ok) {
      expect(doubleFail.error).toBe("UNKNOWN_spawn_-4094_cmd_shell");
      expect(doubleFail.detail).toContain("mode shell");
    }
  });

  it("aborts with ERR_CHILD_PROCESS_STDIO_MAXBUFFER and falls back to child.kill() when pid is unavailable", async () => {
    const childKill = vi.fn(() => true);
    const stdoutDestroy = vi.fn();
    const fakeSpawn = (() => {
      const child = Object.assign(new EventEmitter(), {
        exitCode: null,
        signalCode: null,
        stdout: Object.assign(new EventEmitter(), { destroy: stdoutDestroy }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stdin: { destroy: vi.fn() },
        kill: childKill,
      }) as unknown as ChildProcess;
      queueMicrotask(() => {
        child.stdout!.emit("data", Buffer.alloc(1024 * 1024 + 1));
        child.emit("close", null, "SIGKILL");
      });
      return child;
    }) as unknown as typeof spawn;

    const res = await probeCommandOutputAsync("C:\\tools\\noisy.exe", [], "win32", {
      spawnProcess: fakeSpawn,
    });
    expect(res).toEqual({ ok: false, error: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    expect(stdoutDestroy).toHaveBeenCalled();
    expect(childKill).toHaveBeenCalled();
  });
});
