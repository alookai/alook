import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import {
  discoverWindowsToolPathDirs,
  mergeFreshPathIntoEnv,
  mergeWindowsToolPathDirs,
  parseShellEnvironment,
  readFreshPathEnvironment,
  readShellEnvironment,
  readWindowsRegistryPath,
  refreshProcessPathFromShell,
  shellEnvironmentCommand,
} from "./shell-environment";

const directories: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "alook-shell-env-"));
  directories.push(dir);
  return dir;
}
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("fresh local shell environment", () => {
  for (const name of ["bash", "zsh", "csh", "tcsh"]) {
    const shell = "/bin/" + name;
    it.runIf(process.platform === "darwin" && existsSync(shell))(`loads native ${name} login and interactive startup configuration`, async () => {
      const dir = fixture();
      if (name === "bash") {
        writeFileSync(join(dir, ".bash_profile"), "export ALOOK_LOGIN_PROFILE=loaded\n. \"$HOME/.bashrc\"\n");
        writeFileSync(join(dir, ".bashrc"), "export ALOOK_INTERACTIVE_RC=loaded\n");
      } else if (name === "zsh") {
        writeFileSync(join(dir, ".zprofile"), "export ALOOK_LOGIN_PROFILE=loaded\n");
        writeFileSync(join(dir, ".zshrc"), "export ALOOK_INTERACTIVE_RC=loaded\n");
      } else {
        writeFileSync(join(dir, ".login"), "setenv ALOOK_LOGIN_PROFILE loaded\n");
        for (const rc of [".cshrc", ".tcshrc"]) writeFileSync(join(dir, rc), "setenv ALOOK_INTERACTIVE_RC loaded\n");
      }
      const fresh = await readShellEnvironment({ env: { ...process.env, HOME: dir, ZDOTDIR: dir, SHELL: shell, ALOOK_REMOVED_EXPORT: "stale" } });
      expect(fresh.ALOOK_LOGIN_PROFILE).toBe("loaded");
      expect(fresh.ALOOK_INTERACTIVE_RC).toBe("loaded");
      expect(fresh.ALOOK_REMOVED_EXPORT).toBeUndefined();
    });
  }
  it.runIf(process.platform !== "win32")("reads changed exports and literal multiline values while dropping deleted inherited exports", async () => {
    const dir = fixture();
    const shell = join(dir, "shell");
    const config = join(dir, "exports");
    writeFileSync(shell, `#!/bin/sh\n. '${config}'\nprintf 'startup banner\\n__ALOOK_ENV_V1__\\000'\nexec /usr/bin/env -0\n`, { mode: 0o700 });
    writeFileSync(config, "export ALOOK_SYNTHETIC_REFRESH='first'\n");
    const input = { ...process.env, HOME: dir, SHELL: shell, OLD_ONLY: "stale-private-value" };
    expect((await readShellEnvironment({ env: input })).ALOOK_SYNTHETIC_REFRESH).toBe("first");
    writeFileSync(config, "export ALOOK_SYNTHETIC_REFRESH='second\n€€=$literal'\n");
    const fresh = await readShellEnvironment({ env: input });
    expect(fresh.ALOOK_SYNTHETIC_REFRESH).toBe("second\n€€=$literal");
    expect(fresh.OLD_ONLY).toBeUndefined();
    expect(input.OLD_ONLY).toBe("stale-private-value");
  });

  it.runIf(process.platform !== "win32")("bounds a stalled shell and never returns raw output in the error", async () => {
    const dir = fixture();
    const shell = join(dir, "shell");
    writeFileSync(shell, "#!/bin/sh\necho secret-environment-value\necho private-stderr >&2\nsleep 60\n", { mode: 0o700 });
    const before = Date.now();
    const capture = readShellEnvironment({ env: { HOME: dir, SHELL: shell }, timeoutMs: 100 });
    await expect(capture).rejects.toThrow(/^environment_unavailable$/);
    await expect(capture).rejects.toHaveProperty("cause", "timeout");
    expect(Date.now() - before).toBeLessThan(3000);
  });

  it("rejects unframed or malformed environments", () => {
    for (const value of ["HOME=/tmp\0PATH=/bin\0", "__ALOOK_ENV_V1__\0bad\0", "__ALOOK_ENV_V1__\0HOME=/tmp\0"]) {
      expect(() => parseShellEnvironment(Buffer.from(value), "darwin")).toThrow();
    }
  });

  it.each([
    { script: "process.stdout.write('PRIVATE_BAD_FRAME')", cause: "parse" },
    {
      script: `process.stdout.write(${JSON.stringify(process.platform === "win32"
        ? '__ALOOK_ENV_V1__{"Path":"C:\\\\Windows","UserProfile":"C:\\\\Users\\\\fixture"}'
        : "__ALOOK_ENV_V1__\0PATH=/bin\0HOME=/fixture\0")}); process.exitCode=7`,
      cause: "exit",
    },
  ])("rejects malformed or unsuccessful child capture without exposing its contents: $cause", async ({ script, cause }) => {
    const spawnProcess = (() => spawn(process.execPath, ["-e", script],
      { stdio: ["ignore", "pipe", "ignore"] })) as unknown as typeof spawn;
    const capture = readShellEnvironment({ spawnProcess });
    await expect(capture).rejects.toThrow(/^environment_unavailable$/);
    await expect(capture).rejects.toHaveProperty("cause", cause);
  });

  it("rejects a missing shell executable without exposing local paths", async () => {
    const dir = fixture();
    const capture = readShellEnvironment({ env: { SystemRoot: dir, USERPROFILE: dir, HOME: dir, SHELL: join(dir, "missing-shell") } });
    await expect(capture).rejects.toThrow(/^environment_unavailable$/);
    await expect(capture).rejects.toHaveProperty("cause", "child_error");
  });

  it("rejects oversized output even when additional buffered chunks arrive after failure", async () => {
    const child = new EventEmitter() as ReturnType<typeof spawn>;
    Object.assign(child, { stdout: new EventEmitter() });
    const capture = readShellEnvironment({ spawnProcess: (() => child) as typeof spawn });
    const pending = expect(capture).rejects.toThrow(/^environment_unavailable$/);
    child.stdout!.emit("data", Buffer.alloc(1024 * 1024 + 1));
    child.stdout!.emit("data", Buffer.from("buffered-after-failure"));
    child.emit("error", new Error("PRIVATE_LATER_CHILD_ERROR"));
    child.emit("close", null);
    await pending;
    await expect(capture).rejects.toHaveProperty("cause", "output_limit");
  });

  it.runIf(process.platform !== "win32")("falls back to terminating only its owned child when group termination fails", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw new Error("fixture group unavailable"); });
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const spawnProcess = (() => { child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"],
        { stdio: ["ignore", "pipe", "ignore"] }); return child; }) as typeof spawn;
      await expect(readShellEnvironment({ spawnProcess, timeoutMs: 100 })).rejects.toThrow(/^environment_unavailable$/);
      expect(kill).toHaveBeenCalledWith(-child!.pid!, "SIGKILL");
      expect(child!.signalCode).toBe("SIGKILL");
    } finally { kill.mockRestore(); child?.kill("SIGKILL"); }
  });

  it("bounds the Windows process-tree cleanup path against its own child", async () => {
    let ownedChild: ReturnType<typeof spawn> | undefined;
    const spawnProcess = (() => {
      ownedChild = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: ["ignore", "pipe", "ignore"] });
      return ownedChild;
    }) as typeof spawn;
    try {
      const capture = readShellEnvironment({ platform: "win32", spawnProcess, timeoutMs: 100 });
      await expect(capture).rejects.toThrow(/^environment_unavailable$/);
      await expect(capture).rejects.toHaveProperty("cause", "timeout");
      expect(ownedChild).toBeDefined();
      expect(ownedChild!.exitCode !== null || ownedChild!.signalCode !== null).toBe(true);
    } finally { ownedChild?.kill("SIGKILL"); }
  });

  it.runIf(process.platform !== "win32")("fills a missing GUI shell from the local account", () => {
    const command = shellEnvironmentCommand({ HOME: "/tmp", SHELL: "" }, process.platform);
    expect(command.file.startsWith("/")).toBe(true);
    expect(command.env.SHELL).toBe(command.file);
  });

  it("normalizes Windows names and rebuilds registry environment before loading profiles", () => {
    const command = shellEnvironmentCommand({ SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\test", USERNAME: "test", USERDOMAIN: "local", SECRET_OLD: "private" }, "win32");
    expect(command.file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(command.env).not.toHaveProperty("SECRET_OLD");
    expect(command.env).toMatchObject({ USERNAME: "test", USERDOMAIN: "local" });
    expect(command.args.join(" ")).toContain("GetEnvironmentVariables('User')");
    expect(command.args.join(" ")).toContain("[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)");
    const fresh = parseShellEnvironment(Buffer.from('__ALOOK_ENV_V1__{"Path":"C:\\\\Windows","UserProfile":"C:\\\\Users\\\\test","Token":"line1\\nline2"}'), "win32");
    expect(fresh.PATH).toBe("C:\\Windows");
    expect(fresh.TOKEN).toBe("line1\nline2");
  });

  it.runIf(process.platform === "win32")("captures real PowerShell profile Unicode through UTF-8 and removes old exports", async () => {
    const dir = fixture();
    const profile = join(dir, "profile.ps1");
    writeFileSync(profile, "\ufeff$env:ALOOK_REFRESH_UNICODE='€€\nline=$literal'\n$env:Path=(Join-Path $env:SystemRoot 'System32')+';'\nWrite-Output 'profile startup banner'\n");
    const quotedProfile = "'" + profile.replaceAll("'", "''") + "'";
    const quotedMissing = "'" + join(dir, "missing.ps1").replaceAll("'", "''") + "'";
    let failure = "unavailable";
    let termination = "not closed";
    const started = Date.now();
    const spawnProcess = ((file, args, options) => {
      const configured = [...(args ?? [])];
      configured[configured.length - 1] = "$PROFILE=[pscustomobject]@{AllUsersAllHosts=" + quotedMissing + ";AllUsersCurrentHost=" + quotedMissing + ";CurrentUserAllHosts=" + quotedProfile + ";CurrentUserCurrentHost=" + quotedMissing + "}; " + configured.at(-1);
      configured[configured.length - 1] = "try { " + configured.at(-1) + " } catch { [Console]::Error.Write('ALOOK_QA_FAILURE='+$_.Exception.GetType().Name+':'+$_.CategoryInfo.Category+':'+$_.InvocationInfo.OffsetInLine); exit 1 }";
      const child = spawn(file, configured, { ...options, stdio: ["ignore", "pipe", "pipe"] });
      child.once("close", (code, signal) => { termination = `exit=${code}, signal=${signal}, elapsedMs=${Date.now() - started}`; });
      child.stderr.on("data", (chunk: Buffer) => {
        const match = chunk.toString("utf8").match(/ALOOK_QA_FAILURE=([A-Za-z]+:[A-Za-z]+:\d+)/);
        if (match) failure = match[1];
      });
      return child;
    }) as typeof spawn;
    const fresh = await readShellEnvironment({ env: { ...process.env, ALOOK_REFRESH_OLD_FIXTURE: "old" }, spawnProcess, timeoutMs: 25_000 }).catch((error: unknown) => {
      const cause = error instanceof Error && typeof error.cause === "string"
        && ["child_error", "timeout", "output_limit", "exit", "parse"].includes(error.cause)
        ? error.cause : "unknown";
      throw new Error(`PowerShell fixture failed (cause=${cause}; ${termination}; diagnostic=${failure})`);
    });
    expect(fresh.ALOOK_REFRESH_UNICODE).toBe("€€\nline=$literal");
    expect(fresh.ALOOK_REFRESH_OLD_FIXTURE).toBeUndefined();
    expect(fresh.USERNAME).toBe(process.env.USERNAME);
    expect(fresh.USERPROFILE).toBe(process.env.USERPROFILE);
    expect(fresh.PATH).not.toMatch(/;$/);
  }, 35_000);
});

describe("mergeFreshPathIntoEnv and refreshProcessPathFromShell", () => {
  it("merges missing Windows Registry Path entries case-insensitively, preserves existing order, and clears empty PATH shadowing", () => {
    const targetEnv: NodeJS.ProcessEnv = {
      PATH: "",
      Path: "C:\\Windows\\System32;\"C:\\Tools\\\";C:\\Existing",
    };
    const freshEnv: NodeJS.ProcessEnv = {
      PATH: "c:\\windows\\system32;C:\\Tools;C:\\Users\\test\\AppData\\Local\\agy\\bin;C:\\Users\\test\\AppData\\Local\\agy\\bin\\",
    };

    expect(mergeFreshPathIntoEnv(targetEnv, freshEnv, "win32")).toBe(true);
    expect(Object.keys(targetEnv).filter((k) => k.toUpperCase() === "PATH")).toEqual(["Path"]);
    expect(targetEnv.Path).toBe(
      "C:\\Windows\\System32;\"C:\\Tools\\\";C:\\Existing;C:\\Users\\test\\AppData\\Local\\agy\\bin",
    );
    expect(mergeFreshPathIntoEnv(targetEnv, freshEnv, "win32")).toBe(false);
  });

  it("merges missing POSIX PATH entries while keeping existing entries first", () => {
    const targetEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
    const freshEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin/:/opt/homebrew/bin:/opt/custom/bin" };

    expect(mergeFreshPathIntoEnv(targetEnv, freshEnv, "darwin")).toBe(true);
    expect(targetEnv.PATH).toBe("/usr/bin:/bin:/opt/homebrew/bin:/opt/custom/bin");
    expect(mergeFreshPathIntoEnv(targetEnv, freshEnv, "darwin")).toBe(false);
  });

  it("refreshes both targetEnv and extraTargetEnv and fails open on error or timeout", async () => {
    const targetEnv: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
    const extraTargetEnv: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
    const merged = await refreshProcessPathFromShell({
      targetEnv,
      extraTargetEnv,
      platform: "win32",
      readEnvironment: async () => ({ PATH: "C:\\Windows\\System32;C:\\Users\\test\\AppData\\Local\\agy\\bin" }),
    });
    expect(merged).toBe(true);
    expect(targetEnv.Path).toBe("C:\\Windows\\System32;C:\\Users\\test\\AppData\\Local\\agy\\bin");
    expect(extraTargetEnv.Path).toBe("C:\\Windows\\System32;C:\\Users\\test\\AppData\\Local\\agy\\bin");

    const unchanged: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
    const failed = await refreshProcessPathFromShell({
      targetEnv: unchanged,
      platform: "win32",
      readEnvironment: async () => {
        throw new Error("environment_unavailable", { cause: "timeout" });
      },
    });
    expect(failed).toBe(false);
    expect(unchanged.Path).toBe("C:\\Windows\\System32");
  });

  it("reads Windows Registry Machine+User PATH via reg.exe fast path with %VAR% expansion, deduplication, and UNC/relative rejection", async () => {
    const spawnedCalls: Array<{ file: string; args: string[] }> = [];
    const spawnProcess = ((file: string, args: readonly string[]) => {
      spawnedCalls.push({ file, args: [...args] });
      const key = args[1] ?? "";
      const out = key.startsWith("HKLM\\")
        ? [
            "",
            "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
            "    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;%SystemRoot%;C:\\Program Files\\nodejs\\;relative\\ignored;C:driveRel;\\\\smb\\share;//smb/share",
            "",
          ].join("\r\n")
        : [
            "",
            "HKEY_CURRENT_USER\\Environment",
            "    Path    REG_SZ    %USERPROFILE%\\.local\\bin;C:\\Program Files\\nodejs",
            "",
          ].join("\r\n");
      const child = new EventEmitter() as ReturnType<typeof spawn>;
      Object.assign(child, { stdout: new EventEmitter() });
      queueMicrotask(() => {
        child.stdout!.emit("data", Buffer.from(out, "utf8"));
        child.emit("close", 0);
      });
      return child;
    }) as typeof spawn;

    const result = await readWindowsRegistryPath({
      env: { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\alice" },
      spawnProcess,
      timeoutMs: 2_000,
    });

    expect(spawnedCalls).toHaveLength(2);
    expect(spawnedCalls.every((c) => c.file === "C:\\Windows\\System32\\reg.exe")).toBe(true);
    expect(result).toBe(
      "C:\\Windows\\system32;C:\\Windows;C:\\Program Files\\nodejs\\;C:\\Users\\alice\\.local\\bin",
    );
  });

  it("falls back cleanly (returns null) from reg.exe on partial hive failure, non-UTF-8 bytes, or unexpanded %VAR%", async () => {
    const makeRegSpawner = (
      hklm: { code: number; buf: Buffer },
      hkcu: { code: number; buf: Buffer },
    ) => ((_file: string, args: readonly string[]) => {
      const target = (args[1] ?? "").startsWith("HKLM\\") ? hklm : hkcu;
      const child = new EventEmitter() as ReturnType<typeof spawn>;
      Object.assign(child, { stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }) });
      queueMicrotask(() => {
        child.stdout!.emit("data", target.buf);
        child.emit("close", target.code);
      });
      return child;
    }) as typeof spawn;

    const validHklm = Buffer.from(
      "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\r\n    Path    REG_SZ    C:\\Windows\\System32\r\n",
      "utf8",
    );
    const validHkcu = Buffer.from(
      "HKEY_CURRENT_USER\\Environment\r\n    Path    REG_SZ    C:\\Users\\alice\\.local\\bin\r\n",
      "utf8",
    );

    // 1) Partial hive failure (HKLM succeeds, HKCU fails) -> null (fallback to PowerShell).
    expect(await readWindowsRegistryPath({
      env: { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\alice" },
      spawnProcess: makeRegSpawner({ code: 0, buf: validHklm }, { code: 1, buf: Buffer.alloc(0) }),
    })).toBeNull();

    // 2) Invalid non-UTF-8 bytes in reg.exe output -> null (fallback to PowerShell).
    const invalidUtf8 = Buffer.concat([
      Buffer.from("HKEY_CURRENT_USER\\Environment\r\n    Path    REG_SZ    C:\\Users\\", "utf8"),
      Buffer.from([0xff, 0xfe, 0x80]),
      Buffer.from("\\bin\r\n", "utf8"),
    ]);
    expect(await readWindowsRegistryPath({
      env: { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\alice" },
      spawnProcess: makeRegSpawner({ code: 0, buf: validHklm }, { code: 0, buf: invalidUtf8 }),
    })).toBeNull();

    // 3) Unexpanded %CUSTOM_REG_VAR% remaining after expansion -> null (fallback to PowerShell).
    const unexpanded = Buffer.from(
      "HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %CUSTOM_REG_VAR%\\bin\r\n",
      "utf8",
    );
    expect(await readWindowsRegistryPath({
      env: { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\alice" },
      spawnProcess: makeRegSpawner({ code: 0, buf: validHklm }, { code: 0, buf: unexpanded }),
    })).toBeNull();

    // Sanity: both valid -> returns joined path.
    expect(await readWindowsRegistryPath({
      env: { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\alice" },
      spawnProcess: makeRegSpawner({ code: 0, buf: validHklm }, { code: 0, buf: validHkcu }),
    })).toBe("C:\\Windows\\System32;C:\\Users\\alice\\.local\\bin");
  });

  it("pins System32\\taskkill.exe, destroys stdio, falls back to child.kill() on non-zero taskkill exit, and settles within teardown grace if close never fires", async () => {
    const killerCalls: Array<{ file: string; args: readonly string[] }> = [];
    const stdoutDestroy = vi.fn();
    const childKill = vi.fn(() => true);
    const spawnProcess = (() => Object.assign(new EventEmitter(), {
      pid: 5432,
      stdout: Object.assign(new EventEmitter(), { destroy: stdoutDestroy }),
      stderr: { destroy: vi.fn() },
      stdin: { destroy: vi.fn() },
      kill: childKill,
    }) as unknown as ReturnType<typeof spawn>) as typeof spawn;
    const spawnKiller = ((file: string, args: readonly string[]) => {
      killerCalls.push({ file, args });
      const killer = new EventEmitter() as unknown as ReturnType<typeof spawn>;
      queueMicrotask(() => killer.emit("exit", 1, null));
      return killer;
    }) as typeof spawn;

    const started = Date.now();
    await expect(
      readShellEnvironment({
        env: { SystemRoot: "E:\\Win", USERPROFILE: "C:\\Users\\alice" },
        platform: "win32",
        timeoutMs: 40,
        teardownGraceMs: 80,
        spawnProcess,
        spawnKiller,
      }),
    ).rejects.toThrow(/^environment_unavailable$/);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(killerCalls).toEqual([{
      file: "E:\\Win\\System32\\taskkill.exe",
      args: ["/pid", "5432", "/T", "/F"],
    }]);
    expect(stdoutDestroy).toHaveBeenCalled();
    expect(childKill).toHaveBeenCalled();
  });

  it("skips taskkill when root process already exited and kills a hung taskkill helper after its bounded timeout in shell and registry queries", async () => {
    // 1) Already-exited root in readShellEnvironment -> skips taskkill completely, destroys stdio, settles via teardown grace.
    const exitedShellKiller = vi.fn();
    const exitedShellStdoutDestroy = vi.fn();
    await expect(
      readShellEnvironment({
        env: { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\alice" },
        platform: "win32",
        timeoutMs: 30,
        teardownGraceMs: 60,
        spawnProcess: (() => Object.assign(new EventEmitter(), {
          pid: 7100,
          exitCode: 0,
          signalCode: null,
          stdout: Object.assign(new EventEmitter(), { destroy: exitedShellStdoutDestroy }),
          stderr: { destroy: vi.fn() },
          stdin: { destroy: vi.fn() },
          kill: vi.fn(() => true),
        }) as unknown as ReturnType<typeof spawn>) as typeof spawn,
        spawnKiller: exitedShellKiller as unknown as typeof spawn,
      }),
    ).rejects.toThrow(/^environment_unavailable$/);
    expect(exitedShellKiller).not.toHaveBeenCalled();
    expect(exitedShellStdoutDestroy).toHaveBeenCalled();

    // 2) Hung taskkill helper in readShellEnvironment -> killed by bounded taskkillTimeoutMs + falls back to child.kill().
    const shellKillerKill = vi.fn(() => true);
    const shellChildKill = vi.fn(() => true);
    await expect(
      readShellEnvironment({
        env: { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\alice" },
        platform: "win32",
        timeoutMs: 25,
        teardownGraceMs: 80,
        taskkillTimeoutMs: 40,
        spawnProcess: (() => Object.assign(new EventEmitter(), {
          pid: 7101,
          exitCode: null,
          signalCode: null,
          stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
          stderr: { destroy: vi.fn() },
          stdin: { destroy: vi.fn() },
          kill: shellChildKill,
        }) as unknown as ReturnType<typeof spawn>) as typeof spawn,
        spawnKiller: (() => Object.assign(new EventEmitter(), {
          pid: 7102,
          kill: shellKillerKill,
        }) as unknown as ReturnType<typeof spawn>) as typeof spawn,
      }),
    ).rejects.toThrow(/^environment_unavailable$/);
    await new Promise((r) => setTimeout(r, 60));
    expect(shellKillerKill).toHaveBeenCalled();
    expect(shellChildKill).toHaveBeenCalled();

    // 3) Already-exited root in readWindowsRegistryPath -> skips taskkill completely and returns null.
    const exitedRegKiller = vi.fn();
    expect(await readWindowsRegistryPath({
      env: { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\alice" },
      timeoutMs: 30,
      teardownGraceMs: 60,
      spawnProcess: (() => Object.assign(new EventEmitter(), {
        pid: 7103,
        exitCode: 0,
        signalCode: null,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: { destroy: vi.fn() },
        stdin: { destroy: vi.fn() },
        kill: vi.fn(() => true),
      }) as unknown as ReturnType<typeof spawn>) as typeof spawn,
      spawnKiller: exitedRegKiller as unknown as typeof spawn,
    })).toBeNull();
    expect(exitedRegKiller).not.toHaveBeenCalled();

    // 4) Hung taskkill helper in readWindowsRegistryPath -> killed by bounded taskkillTimeoutMs.
    const regKillerKill = vi.fn(() => true);
    const regChildKill = vi.fn(() => true);
    expect(await readWindowsRegistryPath({
      env: { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\alice" },
      timeoutMs: 25,
      teardownGraceMs: 80,
      taskkillTimeoutMs: 40,
      spawnProcess: (() => Object.assign(new EventEmitter(), {
        pid: 7104,
        exitCode: null,
        signalCode: null,
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: { destroy: vi.fn() },
        stdin: { destroy: vi.fn() },
        kill: regChildKill,
      }) as unknown as ReturnType<typeof spawn>) as typeof spawn,
      spawnKiller: (() => Object.assign(new EventEmitter(), {
        pid: 7105,
        kill: regKillerKill,
      }) as unknown as ReturnType<typeof spawn>) as typeof spawn,
    })).toBeNull();
    await new Promise((r) => setTimeout(r, 60));
    expect(regKillerKill).toHaveBeenCalled();
    expect(regChildKill).toHaveBeenCalled();
  });

  it("uses reg.exe fast path on win32 before PowerShell and falls back cleanly to PowerShell on error or empty", async () => {
    const targetEnv: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
    const readEnvironment = vi.fn(async () => ({ PATH: "C:\\PowerShell\\Bin" }));
    const fastMerged = await refreshProcessPathFromShell({
      targetEnv,
      platform: "win32",
      readWindowsPath: async () => "C:\\Windows\\System32;C:\\Users\\alice\\AppData\\Roaming\\npm",
      readEnvironment,
    });
    expect(fastMerged).toBe(true);
    expect(targetEnv.Path).toBe("C:\\Windows\\System32;C:\\Users\\alice\\AppData\\Roaming\\npm");
    expect(readEnvironment).not.toHaveBeenCalled();

    // When reg.exe returns null/empty or fails, fall back cleanly to readEnvironment (PowerShell).
    const fallbackEnv: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
    const fallbackMerged = await refreshProcessPathFromShell({
      targetEnv: fallbackEnv,
      platform: "win32",
      readWindowsPath: async () => null,
      readEnvironment,
    });
    expect(fallbackMerged).toBe(true);
    expect(fallbackEnv.Path).toBe("C:\\Windows\\System32;C:\\PowerShell\\Bin");
    expect(readEnvironment).toHaveBeenCalledTimes(1);
  });

  it("discovers static Win32 tool-manager dirs including bounded fnm installations without spawning, rejects unsafe/UNC paths, and preserves zero-PowerShell reg.exe speed", async () => {
    const home = "C:\\Users\\Alice";
    const env: NodeJS.ProcessEnv = {
      USERPROFILE: home,
      APPDATA: `${home}\\AppData\\Roaming`,
      LOCALAPPDATA: `${home}\\AppData\\Local`,
      PNPM_HOME: "D:\\pnpm",
      SCOOP: "D:\\scoop",
      BUN_INSTALL: "D:\\bun",
      VOLTA_HOME: "D:\\volta",
      NVM_SYMLINK: "C:\\nvm4w\\nodejs",
      FNM_MULTISHELL_PATH: "C:\\Users\\Alice\\AppData\\Local\\fnm_multishells\\1234",
      FNM_DIR: "D:\\fnm",
      CARGO_HOME: "D:\\cargo",
    };
    const existingDirs = new Set([
      `${env.APPDATA}\\npm`,
      "D:\\pnpm",
      `${home}\\.opencode\\bin`,
      "D:\\scoop\\shims",
      "D:\\bun\\bin",
      "D:\\volta\\bin",
      "C:\\nvm4w\\nodejs",
      "C:\\Users\\Alice\\AppData\\Local\\fnm_multishells\\1234",
      "D:\\fnm\\aliases\\default",
      "D:\\fnm\\node-versions\\v22.12.0\\installation",
      "D:\\fnm\\node-versions\\v20.9.0\\installation",
      `${home}\\.local\\bin`,
      "D:\\cargo\\bin",
      `${env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links`,
      `${env.LOCALAPPDATA}\\cursor-agent`,
    ]);
    const fnmVersions = [
      ...Array.from({ length: 40 }, (_, i) => `v18.${i}.0`),
      "v20.9.0",
      "v22.12.0",
    ];

    const dirs = discoverWindowsToolPathDirs(env, {
      isDirectory: (d) => existingDirs.has(d),
      readDirEntries: (d) => (d === "D:\\fnm\\node-versions" ? fnmVersions : []),
    });

    expect(dirs).toEqual([
      `${env.APPDATA}\\npm`,
      "D:\\pnpm",
      `${home}\\.opencode\\bin`,
      "D:\\scoop\\shims",
      "D:\\bun\\bin",
      "D:\\volta\\bin",
      "C:\\nvm4w\\nodejs",
      "C:\\Users\\Alice\\AppData\\Local\\fnm_multishells\\1234",
      "D:\\fnm\\aliases\\default",
      "D:\\fnm\\node-versions\\v22.12.0\\installation",
      "D:\\fnm\\node-versions\\v20.9.0\\installation",
      `${home}\\.local\\bin`,
      "D:\\cargo\\bin",
      `${env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links`,
      `${env.LOCALAPPDATA}\\cursor-agent`,
    ]);

    // Unsafe UNC/relative/control-char env vars are rejected.
    const unsafeDirs = discoverWindowsToolPathDirs({
      USERPROFILE: "\\\\evil-smb\\share",
      PNPM_HOME: "relative\\pnpm",
      NVM_SYMLINK: "C:\\bad\npath",
      FNM_MULTISHELL_PATH: "//smb/fnm",
    }, {
      isDirectory: () => true,
      readDirEntries: () => [],
    });
    expect(unsafeDirs).toEqual([]);

    // readFreshPathEnvironment appends static Win32 tool dirs AFTER reg.exe PATH with 0 PowerShell spawns.
    const psSpy = vi.fn(async () => ({ PATH: "C:\\PS\\ShouldNotRun" }));
    const sources: string[] = [];
    const fresh = await readFreshPathEnvironment({
      env,
      platform: "win32",
      readWindowsPath: async () => "C:\\Windows\\System32",
      readEnvironment: psSpy,
      onSource: (s) => sources.push(s),
      windowsToolDirsDeps: {
        isDirectory: (d) => d === `${env.APPDATA}\\npm` || d === `${home}\\.opencode\\bin`,
        readDirEntries: () => [],
      },
    });
    expect(sources).toEqual(["reg"]);
    expect(psSpy).not.toHaveBeenCalled();
    expect(fresh.PATH).toBe(`C:\\Windows\\System32;${env.APPDATA}\\npm;${home}\\.opencode\\bin`);

    // Explicit forceShellEnvironment bypasses reg.exe for bounded last-resort $PROFILE capture.
    const regSpy = vi.fn(async () => "C:\\Windows\\System32");
    const forced = await readFreshPathEnvironment({
      env,
      platform: "win32",
      forceShellEnvironment: true,
      readWindowsPath: regSpy,
      readEnvironment: async () => ({ PATH: "C:\\CustomProfile\\bin" }),
      windowsToolDirsDeps: {
        isDirectory: (d) => d === `${home}\\.opencode\\bin`,
        readDirEntries: () => [],
      },
    });
    expect(regSpy).not.toHaveBeenCalled();
    expect(forced.PATH).toBe(`C:\\CustomProfile\\bin;${home}\\.opencode\\bin`);

    // Default filesystem probes fail closed to [] for nonexistent Windows paths on any OS.
    expect(discoverWindowsToolPathDirs({ USERPROFILE: "Z:\\nonexistent-alook-test-dir-99999" })).toEqual([]);

    // mergeWindowsToolPathDirs merges discovered dirs into both primary and extra envs, and returns false when none exist.
    const primaryWinEnv: NodeJS.ProcessEnv = { USERPROFILE: home, Path: "C:\\Windows\\System32" };
    const extraWinEnv: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
    expect(mergeWindowsToolPathDirs(primaryWinEnv, {
      extraTargetEnv: extraWinEnv,
      deps: { isDirectory: (d) => d === `${home}\\.local\\bin`, readDirEntries: () => [] },
    })).toBe(true);
    expect(primaryWinEnv.Path).toBe(`C:\\Windows\\System32;${home}\\.local\\bin`);
    expect(extraWinEnv.Path).toBe(`C:\\Windows\\System32;${home}\\.local\\bin`);
    expect(mergeWindowsToolPathDirs({ USERPROFILE: "Z:\\nonexistent-alook-test-dir-99999" })).toBe(false);

    // Synchronous spawn throw from reg.exe fails closed to null without throwing.
    expect(await readWindowsRegistryPath({
      env: { SystemRoot: "C:\\Windows" },
      spawnProcess: (() => { throw new Error("spawn reg ENOENT"); }) as unknown as typeof spawn,
    })).toBeNull();
  });
});
