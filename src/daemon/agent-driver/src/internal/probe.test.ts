import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "child_process";
import {
  assertSafeWindowsShellArgs,
  quoteWindowsShimCommand,
  SAFE_MODEL_ARG_RE,
  extractWindowsShimTargets,
  resolveCommandOnPath,
  resolveClaudeCommand,
  resolveSpawnSpec,
  probeCliRuntime,
  probeCommandOutput,
  probeCommandVersion,
  scrubAgentSpawnEnv,
  scrubbedProbeEnv,
} from "./probe.js";

vi.mock("child_process", () => ({ execFileSync: vi.fn(), spawn: vi.fn() }));

/**
 * `resolveSpawnSpec` is what makes Cursor/OpenCode/Codex spawnable on Windows
 * when the CLI resolves to a
 * `.cmd`/`.bat` shim, which `child_process.spawn` can only exec through a
 * shell.
 */
describe("resolveSpawnSpec", () => {
  it("sets shell: true on win32 when the resolved binary is a .cmd shim", () => {
    const spec = resolveSpawnSpec(
      "cursor-agent",
      ["--print"],
      undefined,
      { which: () => "C:\\Users\\me\\AppData\\Roaming\\npm\\cursor-agent.cmd" },
      "win32",
    );
    expect(spec).toEqual({
      command: "C:\\Users\\me\\AppData\\Roaming\\npm\\cursor-agent.cmd",
      args: ["--print"],
      shell: true,
    });
  });

  it("sets shell: true on win32 when the resolved binary is a .bat shim", () => {
    const spec = resolveSpawnSpec("opencode", [], undefined, { which: () => "C:\\tools\\opencode.bat" }, "win32");
    expect(spec.shell).toBe(true);
  });

  it("does not set shell when the resolved binary is a native .exe on win32", () => {
    const spec = resolveSpawnSpec("codex", [], undefined, { which: () => "C:\\tools\\codex.exe" }, "win32");
    expect(spec.shell).toBe(false);
  });

  it("never sets shell on POSIX, even for a path that looks like a shim", () => {
    const spec = resolveSpawnSpec("opencode", [], undefined, { which: () => "/usr/local/bin/opencode.cmd" }, "darwin");
    expect(spec.shell).toBe(false);
  });

  it("falls back to the bare command name when PATH resolution fails, without a shell on POSIX", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "probe-empty-home-"));
    try {
      const spec = resolveSpawnSpec("opencode", ["serve"], undefined, { which: () => null, homeDir }, "linux");
      expect(spec).toEqual({ command: "opencode", args: ["serve"], shell: false });
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("honors an absolute-path override without re-resolving via PATH", () => {
    const which = vi.fn(() => "/should/not/be/called");
    const spec = resolveSpawnSpec("codex", ["run"], "/custom/bin/codex", { which }, "linux");
    expect(spec.command).toBe("/custom/bin/codex");
    expect(which).not.toHaveBeenCalled();
  });

  it("resolves a bare-name override via PATH (so a user can point at a differently-named binary)", () => {
    const which = vi.fn(() => "/opt/opencode-custom/bin/opencode-alt");
    const spec = resolveSpawnSpec("opencode", [], "opencode-alt", { which }, "linux");
    expect(spec.command).toBe("/opt/opencode-custom/bin/opencode-alt");
    expect(which).toHaveBeenCalledWith("opencode-alt");
  });

  it("treats empty or whitespace-only override as absent (falls back to command)", () => {
    const which = vi.fn(() => "/usr/local/bin/codex");
    const spec = resolveSpawnSpec("codex", [], "   ", { which }, "linux");
    expect(spec.command).toBe("/usr/local/bin/codex");
    expect(which).toHaveBeenCalledWith("codex");
  });
});

describe("resolveClaudeCommand", () => {
  it("finds the Windows native installer entry even when the inherited PATH is stale", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "claude native home with spaces-"));
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const executable = join(homeDir, ".local", "bin", "claude.exe");
    mkdirSync(join(executable, ".."), { recursive: true });
    writeFileSync(executable, "");
    vi.stubEnv("USERPROFILE", homeDir);
    vi.stubEnv("HOME", join(homeDir, "different Bash home"));
    try {
      expect(resolveClaudeCommand({ which: () => null })).toBe(executable);
      expect(resolveClaudeCommand({ homeDir, which: () => "C:/selected/claude.cmd" })).toBe("C:/selected/claude.cmd");
    } finally {
      platform.mockRestore();
      vi.unstubAllEnvs();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("keeps a missing Windows native installation unresolved", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "claude-missing-home-"));
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      expect(resolveClaudeCommand({ homeDir, which: () => null })).toBeNull();
    } finally {
      platform.mockRestore();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("finds ~/.local/bin/claude on Linux when PATH has no Claude binary", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "claude-linux-home-"));
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    try {
      const executable = join(homeDir, ".local", "bin", "claude");
      mkdirSync(join(executable, ".."), { recursive: true });
      writeFileSync(executable, "#!/bin/sh\nexit 0\n");
      chmodSync(executable, 0o755);
      expect(resolveClaudeCommand({ homeDir, which: () => null })).toBe(executable);
    } finally {
      platform.mockRestore();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("uses the macOS per-user app fallback when PATH has no Claude binary", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "claude-probe-home-"));
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    try {
      const executable = join(
        homeDir,
        "Applications/Claude Code URL Handler.app/Contents/MacOS/claude",
      );
      mkdirSync(join(executable, ".."), { recursive: true });
      writeFileSync(executable, "");
      expect(resolveClaudeCommand({
        homeDir,
        which: () => null,
      })).toBe(executable);
    } finally {
      platform.mockRestore();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

/**
 * Regression tests: `probeCommandVersion` — used by every non-Pi driver's
 * `probe()` via `probeCliRuntime`/`probeCommandVersionAsync` — must agree with
 * `resolveSpawnSpec` about whether a resolved binary needs a shell. Before
 * this fix, a `.cmd`/`.bat` shim spawned fine (via `resolveSpawnSpec`) but
 * still failed its own health probe on Windows (`execFileSync` with no
 * `shell` option can't exec a `.cmd`/`.bat` directly), which reported the
 * runtime as `unhealthy` and hid it from the UI even though it actually
 * worked.
 */
describe("probeCommandVersion — Windows shim shell parity with resolveSpawnSpec", () => {
  it("runs .cmd shims through a shell on win32", () => {
    vi.mocked(execFileSync).mockReturnValue("1.2.3\n");

    probeCommandVersion("C:\\Users\\me\\AppData\\Roaming\\npm\\cursor-agent.cmd", [], {}, "win32");

    expect(execFileSync).toHaveBeenCalledWith(
      "C:\\Users\\me\\AppData\\Roaming\\npm\\cursor-agent.cmd",
      ["--version"],
      expect.objectContaining({ shell: true }),
    );
  });

  it("runs .bat shims through a shell on win32", () => {
    vi.mocked(execFileSync).mockReturnValue("1.2.3\n");

    probeCommandVersion("C:\\tools\\opencode.bat", [], {}, "win32");

    expect(execFileSync).toHaveBeenCalledWith("C:\\tools\\opencode.bat", ["--version"], expect.objectContaining({ shell: true }));
  });

  it("does not use a shell for a native .exe on win32", () => {
    vi.mocked(execFileSync).mockReturnValue("1.2.3\n");

    probeCommandVersion("C:\\tools\\codex.exe", [], {}, "win32");

    expect(execFileSync).toHaveBeenCalledWith("C:\\tools\\codex.exe", ["--version"], expect.objectContaining({ shell: false }));
  });

  it("never uses a shell on POSIX, even for a path that looks like a shim", () => {
    vi.mocked(execFileSync).mockReturnValue("1.2.3\n");

    probeCommandVersion("/usr/local/bin/opencode.cmd", [], {}, "darwin");

    expect(execFileSync).toHaveBeenCalledWith("/usr/local/bin/opencode.cmd", ["--version"], expect.objectContaining({ shell: false }));
  });
});

/**
 * Version-shape validation + non-interactive spawn. An installation prompt has
 * no version token, so it must be rejected as
 * `invalid_version_output` rather than surfacing as a bogus "version". These
 * assert on the RETURNED result (the older tests only assert call args), so the
 * validation is actually covered.
 */
describe("probeCommandVersion — version validation + non-interactive spawn", () => {
  it("rejects an interactive install prompt (exit 0, no version token)", () => {
    vi.mocked(execFileSync).mockReturnValue("Install runtime CLI? ['y/N'] ");

    const result = probeCommandVersion("runtime-cli", [], {}, "darwin");

    expect(result).toEqual({ ok: false, error: "invalid_version_output" });
  });

  it("rejects a non-version first line", () => {
    vi.mocked(execFileSync).mockReturnValue("Cannot find runtime CLI\n");

    expect(probeCommandVersion("runtime-cli", [], {}, "darwin")).toEqual({
      ok: false,
      error: "invalid_version_output",
    });
  });

  it("returns empty_version_output for blank output", () => {
    vi.mocked(execFileSync).mockReturnValue("\n");

    expect(probeCommandVersion("runtime-cli", [], {}, "darwin")).toEqual({
      ok: false,
      error: "empty_version_output",
    });
  });

  it("accepts a plain semver", () => {
    vi.mocked(execFileSync).mockReturnValue("1.2.3\n");

    expect(probeCommandVersion("claude", [], {}, "darwin")).toEqual({ ok: true, version: "1.2.3" });
  });

  it("accepts a v-prefixed version and keeps the whole line", () => {
    vi.mocked(execFileSync).mockReturnValue("codex v0.4\n");

    expect(probeCommandVersion("codex", [], {}, "darwin")).toEqual({ ok: true, version: "codex v0.4" });
  });

  it("spawns non-interactively: empty stdin + CI env, stdout still piped", () => {
    vi.mocked(execFileSync).mockReturnValue("1.2.3\n");
    vi.stubEnv("ALOOK_MACHINE_KEY", "cmk_probe_secret");
    vi.stubEnv("ALOOK_PROXY_TOKEN_FILE", "/tmp/probe-voucher");
    vi.stubEnv("ALOOK_PROXY_CONFIG", "/tmp/probe-proxy-config.json");
    vi.stubEnv("npm_config_package", "@alook/daemon@latest");

    probeCommandVersion("opencode", [], {}, "darwin");
    vi.unstubAllEnvs();

    expect(execFileSync).toHaveBeenCalledWith(
      "opencode",
      ["--version"],
      expect.objectContaining({
        input: "",
        encoding: "utf8",
        env: expect.objectContaining({ CI: "1" }),
      }),
    );
    const env = (vi.mocked(execFileSync).mock.lastCall?.[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env;
    for (const k of ["ALOOK_MACHINE_KEY", "ALOOK_PROXY_TOKEN_FILE", "ALOOK_PROXY_CONFIG", "npm_config_package"]) expect(env).not.toHaveProperty(k);
  });

  it("scrubs ALOOK_PROXY_CONFIG case-insensitively in scrubAgentSpawnEnv for both explicit and default env", () => {
    const scrubbed = scrubAgentSpawnEnv({
      PATH: "/usr/bin",
      ALOOK_PROXY_CONFIG: "/tmp/cfg.json",
      alook_proxy_config: "/tmp/cfg2.json",
      ALOOK_MACHINE_KEY: "cmk_secret",
    });
    expect(scrubbed).toEqual({ PATH: "/usr/bin" });

    vi.stubEnv("ALOOK_PROXY_CONFIG", "/tmp/inherited-cfg.json");
    const omitted = scrubAgentSpawnEnv();
    vi.unstubAllEnvs();
    expect(omitted).not.toHaveProperty("ALOOK_PROXY_CONFIG");
  });

  it("appends dirname(process.execPath) as a trailing PATH fallback during command probes while letting host PATH win", () => {
    vi.mocked(execFileSync).mockReturnValue("codex 1.2.3\n");
    const nodeDir = dirname(process.execPath);
    const delimiter = process.platform === "win32" ? ";" : ":";
    const hostDir = process.platform === "win32" ? "C:\\HostNode" : "/custom/host-node/bin";
    const res = probeCommandVersion("codex", [], { env: { PATH: hostDir } }, process.platform);
    expect(res).toEqual({ ok: true, version: "codex 1.2.3" });
    const env = (vi.mocked(execFileSync).mock.lastCall?.[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env ?? {};
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    const parts = (env[pathKey] ?? "").split(delimiter);
    expect(parts[0]).toBe(hostDir);
    expect(parts.at(-1)).toBe(nodeDir);
  });
});

describe("probeCliRuntime command override", () => {
  it("probes the explicit command without resolving the default binary", () => {
    vi.mocked(execFileSync).mockReturnValue("custom v6.0.0\n");
    const which = vi.fn(() => "/default/runtime");

    expect(probeCliRuntime("default-runtime", { which }, "/custom/runtime")).toEqual({
      status: "healthy",
      version: "custom v6.0.0",
    });
    expect(which).not.toHaveBeenCalled();
    expect(execFileSync).toHaveBeenCalledWith(
      "/custom/runtime",
      ["--version"],
      expect.any(Object),
    );
  });
});

describe("probeCommandOutput", () => {
  it("runs the exact command and args with bounded, non-interactive options", () => {
    vi.mocked(execFileSync).mockReturnValue("provider/model\n");

    expect(probeCommandOutput("/custom/opencode", ["models", "--pure"], "darwin"))
      .toEqual({ ok: true, output: "provider/model\n" });
    expect(execFileSync).toHaveBeenCalledWith(
      "/custom/opencode",
      ["models", "--pure"],
      expect.objectContaining({
        timeout: 5000,
        maxBuffer: 1024 * 1024,
        input: "",
        shell: false,
        env: expect.objectContaining({ CI: "1" }),
      }),
    );
  });

  it("uses a shell for Windows shims and converts failures to a non-throwing result", () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      const error = new Error("timed out") as NodeJS.ErrnoException;
      error.code = "ETIMEDOUT";
      throw error;
    });

    expect(probeCommandOutput("C:\\tools\\cursor-agent.cmd", ["--list-models"], "win32"))
      .toEqual({ ok: false, error: "ETIMEDOUT" });
    expect(execFileSync).toHaveBeenCalledWith(
      "C:\\tools\\cursor-agent.cmd",
      ["--list-models"],
      expect.objectContaining({ shell: true, timeout: 10_000 }),
    );
  });

  it("uses a 10s cold-start probe timeout on Windows and 5s on POSIX", () => {
    vi.mocked(execFileSync).mockReturnValue("1.5.9\n");

    expect(probeCommandVersion("C:\\agy\\agy.exe", [], {}, "win32")).toEqual({ ok: true, version: "1.5.9" });
    expect(execFileSync).toHaveBeenLastCalledWith(
      "C:\\agy\\agy.exe",
      ["--version"],
      expect.objectContaining({ timeout: 10_000, shell: false }),
    );

    expect(probeCommandVersion("/usr/local/bin/agy", [], {}, "darwin")).toEqual({ ok: true, version: "1.5.9" });
    expect(execFileSync).toHaveBeenLastCalledWith(
      "/usr/local/bin/agy",
      ["--version"],
      expect.objectContaining({ timeout: 5_000, shell: false }),
    );
  });
});


describe("Windows npm PATH resolution", () => {
  it.each(["codex", "opencode", "claude", "cursor-agent", "grok", "pi"])("probes %s via its .cmd instead of the npm POSIX shim without spawning where.exe", (binary) => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const root = "C:\\Users\\me\\AppData\\Roaming\\npm";
    const shim = `${root}\\${binary}.cmd`;
    const deps = {
      env: { Path: root, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      existsSync: (candidate: string) =>
        candidate === `${root}\\${binary}` || candidate === `${root}\\${binary}.ps1` || candidate === shim,
    };
    vi.mocked(execFileSync).mockReset();
    vi.mocked(execFileSync).mockImplementation((command) => {
      if (command === shim) return "1.2.3\r\n";
      throw Object.assign(new Error("not a Windows executable"), { code: "EINVAL" });
    });
    try {
      expect(probeCliRuntime(binary, deps)).toEqual({ status: "healthy", version: "1.2.3" });
      expect(resolveSpawnSpec(binary, ["serve"], undefined, deps, "win32")).toEqual({ command: shim, args: ["serve"], shell: true });
      expect(vi.mocked(execFileSync)).not.toHaveBeenCalledWith("where", expect.anything(), expect.anything());
    } finally {
      platform.mockRestore();
    }
  });

  it.each(["CMD", "bat", "exe", "com"])("keeps the first runnable .%s entry in PATH order", (extension) => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const first = `C:\\first\\runtime.${extension}`;
    const existing = new Set([
      "C:\\first\\runtime",
      "C:\\first\\runtime.ps1",
      first,
      "C:\\second\\runtime.cmd",
    ]);
    vi.mocked(execFileSync).mockReset();
    try {
      expect(resolveCommandOnPath("runtime", {
        env: { PATH: "C:\\first;C:\\second", PATHEXT: `.${extension};.COM;.EXE;.BAT;.CMD` },
        existsSync: (candidate) => existing.has(candidate),
      })).toBe(first);
      expect(vi.mocked(execFileSync)).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  it.each([
    { pathValue: "", existing: [] as string[] },
    { pathValue: "C:\\npm", existing: ["C:\\npm\\codex", "C:\\npm\\codex.ps1"] },
  ])("rejects lookup when PATH has no runnable Windows entry: %j", ({ pathValue, existing }) => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(execFileSync).mockReset();
    try {
      expect(probeCliRuntime("codex", {
        env: { PATH: pathValue, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        existsSync: (candidate) => existing.includes(candidate),
      })).toEqual({ status: "unhealthy", lastError: "not_on_path" });
      expect(vi.mocked(execFileSync)).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")("resolves POSIX extensionless commands directly from PATH without spawning which", () => {
    const dir = mkdtempSync(join(tmpdir(), "probe-linux-path-"));
    const binDir = join(dir, "bin");
    const nonExecDir = join(dir, "non-exec");
    const dirNamedBin = join(nonExecDir, "codex-dir");
    const linkDir = join(dir, "links");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(nonExecDir, { recursive: true });
    mkdirSync(dirNamedBin, { recursive: true });
    mkdirSync(linkDir, { recursive: true });
    const nonExec = join(nonExecDir, "codex");
    const execFile = join(binDir, "codex");
    const execLink = join(linkDir, "codex-link");
    writeFileSync(nonExec, "#!/bin/sh\nexit 0\n");
    chmodSync(nonExec, 0o644);
    writeFileSync(execFile, "#!/bin/sh\nexit 0\n");
    chmodSync(execFile, 0o755);
    chmodSync(dirNamedBin, 0o755);
    symlinkSync(execFile, execLink);
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.mocked(execFileSync).mockReset();
    try {
      expect(resolveCommandOnPath("codex", { env: { PATH: `${nonExecDir}:${binDir}` } })).toBe(execFile);
      expect(resolveCommandOnPath("codex", { env: { PATH: `:${nonExecDir}:${binDir}` } })).toBe(execFile);
      expect(resolveCommandOnPath("codex-dir", { env: { PATH: nonExecDir } })).toBeNull();
      expect(resolveCommandOnPath("codex-link", { env: { PATH: linkDir } })).toBe(execLink);
      expect(resolveCommandOnPath("codex", { env: { PATH: "" } })).toBeNull();
      expect(resolveCommandOnPath("codex", { env: { PATH: undefined } })).toBeNull();
      expect(resolveCommandOnPath("")).toBeNull();
      expect(resolveCommandOnPath(execFile)).toBe(execFile);
      expect(resolveCommandOnPath(nonExec)).toBeNull();
      vi.stubEnv("PATH", binDir);
      expect(resolveCommandOnPath("codex")).toBe(execFile);
      expect(vi.mocked(execFileSync)).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      platform.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves exact PATH on POSIX and folds colliding-case PATH keys on Windows", () => {
    const scrubbed = scrubbedProbeEnv(
      { path: "/override/bin", REMOVE_ME: undefined },
      {
        Path: "/base/bin",
        remove_me: "1",
        ci: "0",
        ALOOK_SECRET: "drop",
        LD_PRELOAD: "/x.so",
        LD_AUDIT: "/audit.so",
        LD_LIBRARY_PATH: "/lib",
        DYLD_INSERT_LIBRARIES: "/x.dylib",
        DYLD_LIBRARY_PATH: "/dyld",
        NODE_OPTIONS: "--require=/evil.js",
      },
    );
    expect(scrubbed).toEqual({ path: "/override/bin", CI: "1" });

    const nodeDir = dirname(process.execPath);

    // POSIX: lowercase `path` must not wipe uppercase `PATH` or lose dirname(process.execPath)
    // Stub process.env as a plain case-sensitive object so this runs reliably on Windows too.
    const posixEnvSpy = vi.spyOn(process, "env", "get").mockReturnValue({
      PATH: "/real-posix/bin",
      path: "/unrelated-lower/bin",
    });
    vi.mocked(execFileSync).mockReturnValue("codex 1.2.3\n");
    try {
      expect(probeCommandVersion("codex", [], {}, "linux")).toEqual({
        ok: true,
        version: "codex 1.2.3",
      });
      const posixEnv = (vi.mocked(execFileSync).mock.lastCall?.[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env ?? {};
      expect(posixEnv.PATH).toContain("/real-posix/bin");
      if (process.platform !== "win32") expect(posixEnv.PATH).toContain(nodeDir);
      expect(posixEnv.PATH).not.toContain("/unrelated-lower/bin");
    } finally {
      posixEnvSpy.mockRestore();
    }

    // Windows: colliding-case keys in process.env + overrides fold cleanly without stale duplicates
    const winEnvSpy = vi.spyOn(process, "env", "get").mockReturnValue({
      PATH: "C:\\StaleUpper",
      path: "C:\\StaleLower",
    });
    vi.mocked(execFileSync).mockReturnValue("codex 1.2.3\n");
    try {
      expect(probeCommandVersion("codex", [], { env: { Path: "C:\\Winner" } }, "win32")).toEqual({
        ok: true,
        version: "codex 1.2.3",
      });
      const winEnv = (vi.mocked(execFileSync).mock.lastCall?.[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env ?? {};
      const pathKeys = Object.keys(winEnv).filter((k) => k.toUpperCase() === "PATH");
      expect(pathKeys).toHaveLength(1);
      expect(winEnv[pathKeys[0]!]).toContain("C:\\Winner");
      if (process.platform === "win32") expect(winEnv[pathKeys[0]!]).toContain(nodeDir);
      expect(winEnv[pathKeys[0]!]).not.toContain("C:\\StaleUpper");
      expect(winEnv[pathKeys[0]!]).not.toContain("C:\\StaleLower");
    } finally {
      winEnvSpy.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")("finds user-local cursor-agent and opencode binaries on Linux when absent from PATH", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "probe-linux-user-local-"));
    const cursorBin = join(homeDir, ".local", "bin", "cursor-agent");
    const opencodeBin = join(homeDir, ".opencode", "bin", "opencode");
    mkdirSync(join(cursorBin, ".."), { recursive: true });
    mkdirSync(join(opencodeBin, ".."), { recursive: true });
    writeFileSync(cursorBin, "#!/bin/sh\nexit 0\n");
    writeFileSync(opencodeBin, "#!/bin/sh\nexit 0\n");
    chmodSync(cursorBin, 0o755);
    chmodSync(opencodeBin, 0o755);
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.mocked(execFileSync).mockReturnValue("1.2.3\n");
    try {
      expect(probeCliRuntime("cursor-agent", { homeDir, which: () => null })).toEqual({ status: "healthy", version: "1.2.3" });
      expect(resolveSpawnSpec("cursor-agent", ["acp"], undefined, { homeDir, which: () => null }, "linux")).toEqual({
        command: cursorBin,
        args: ["acp"],
        shell: false,
      });
      expect(probeCliRuntime("opencode", { homeDir, which: () => null })).toEqual({ status: "healthy", version: "1.2.3" });
      expect(resolveSpawnSpec("opencode", ["serve"], undefined, { homeDir, which: () => null }, "linux")).toEqual({
        command: opencodeBin,
        args: ["serve"],
        shell: false,
      });
    } finally {
      platform.mockRestore();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});


describe("Windows shim paths with spaces", () => {
  const command = "C:\\Users\\Alook User\\AppData\\Roaming\\npm\\codex.cmd";

  it("quotes the executable for version probes", () => {
    vi.mocked(execFileSync).mockReturnValue("1.2.3\n");
    expect(probeCommandVersion(command, [], {}, "win32")).toEqual({ ok: true, version: "1.2.3" });
    expect(vi.mocked(execFileSync).mock.calls.at(-1)?.[0]).toBe(`"${command}"`);
  });

  it("quotes the executable for model catalog probes", () => {
    vi.mocked(execFileSync).mockReturnValue("provider/model\n");
    expect(probeCommandOutput(command, ["models", "--pure"], "win32")).toEqual({ ok: true, output: "provider/model\n" });
    expect(vi.mocked(execFileSync).mock.calls.at(-1)?.[0]).toBe(`"${command}"`);
  });

  it("extracts Windows npm/pnpm shim targets using both %dp0% and %~dp0 syntax", () => {
    const shimBody = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      'IF EXIST "%dp0%\\node.exe" (',
      '  "%dp0%\\node.exe"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      ") ELSE (",
      '  node  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      ")",
    ].join("\r\n");

    expect(extractWindowsShimTargets(command, () => shimBody)).toEqual([
      "C:\\Users\\Alook User\\AppData\\Roaming\\npm\\node.exe",
      "C:\\Users\\Alook User\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
    ]);

    const opencodeCmd = "C:\\Users\\Alook User\\AppData\\Roaming\\npm\\opencode.cmd";
    const opencodeShim = [
      "@ECHO off",
      '"%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*',
      '"%dp0%/node_modules/opencode-ai/bin/opencode" %*',
    ].join("\r\n");
    expect(extractWindowsShimTargets(opencodeCmd, () => opencodeShim)).toEqual([
      "C:\\Users\\Alook User\\AppData\\Roaming\\npm\\node_modules\\opencode-ai\\bin\\opencode",
    ]);
  });

  it("unwraps Windows npm .cmd shims to node.exe with shell: false and rejects shell metacharacters when shell: true (RedTeam #10)", () => {
    const shimPath = "C:\\Users\\Alook User\\AppData\\Roaming\\npm\\claude.cmd";
    const nodeExe = "C:\\Users\\Alook User\\AppData\\Roaming\\npm\\node.exe";
    const cliJs = "C:\\Users\\Alook User\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
    const shimBody = [
      "@ECHO off",
      'IF EXIST "%dp0%\\node.exe" (',
      '  "%dp0%\\node.exe"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
      ")",
    ].join("\r\n");

    const spec = resolveSpawnSpec(
      "claude",
      ["--model", "opus"],
      undefined,
      {
        which: (cmd) => (cmd === "claude" ? shimPath : null),
        readFileSync: () => shimBody,
        existsSync: (p) => p === nodeExe || p === cliJs,
      },
      "win32",
    );
    expect(spec).toEqual({
      command: nodeExe,
      args: [cliJs, "--model", "opus"],
      shell: false,
    });

    // Electron wrapper .cmd (like Antigravity agy.cmd) must NOT unwrap to node.exe OR fall through to exeTarget!
    const agyCmd = "C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.cmd";
    const agyExe = "C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe";
    const agyCliJs = "C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\resources\\app\\out\\cli.js";
    const agyShimBody = [
      "@echo off",
      "setlocal",
      "set ELECTRON_RUN_AS_NODE=1",
      '"%~dp0..\\Antigravity.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*',
    ].join("\r\n");
    const agySpec = resolveSpawnSpec(
      "agy",
      ["--version"],
      undefined,
      {
        which: (cmd) => (cmd === "agy" ? agyCmd : null),
        readFileSync: () => agyShimBody,
        existsSync: (p) => p === agyExe || p === agyCliJs,
      },
      "win32",
    );
    expect(agySpec).toEqual({
      command: agyCmd,
      args: ["--version"],
      shell: true,
    });

    // Non-node_modules JS wrapper alongside a non-node .exe must also refuse direct unwrapping (no exeTarget fallthrough).
    const customCmd = "C:\\Tools\\MyApp\\bin\\tool.cmd";
    const customExe = "C:\\Tools\\MyApp\\MyApp.exe";
    const customJs = "C:\\Tools\\MyApp\\app\\cli.js";
    const customSpec = resolveSpawnSpec(
      "tool",
      ["--help"],
      undefined,
      {
        which: (cmd) => (cmd === "tool" ? customCmd : null),
        readFileSync: () => '@echo off\r\n"%~dp0..\\MyApp.exe" "%~dp0..\\app\\cli.js" %*\r\n',
        existsSync: (p) => p === customExe || p === customJs,
      },
      "win32",
    );
    expect(customSpec).toEqual({
      command: customCmd,
      args: ["--help"],
      shell: true,
    });

    expect(() => assertSafeWindowsShellArgs("C:\\tools\\claude.cmd", ["--model", "opus&calc.exe"])).toThrow();
    expect(() => assertSafeWindowsShellArgs("C:\\tools\\claude.cmd", ["--gemini-dir", "C:\\tmp\\a|whoami"])).toThrow();
    expect(() => assertSafeWindowsShellArgs("C:\\tools\\claude.cmd", ["--model", 'opus"'])).toThrow();
    expect(SAFE_MODEL_ARG_RE.test("composer-2.5[fast=true]")).toBe(true);
    expect(SAFE_MODEL_ARG_RE.test("grok-4.6[effort=high,fast=true]")).toBe(true);
    expect(SAFE_MODEL_ARG_RE.test("opencode/space-bunny-free#high")).toBe(true);
    expect(SAFE_MODEL_ARG_RE.test("@org/model:v1")).toBe(true);
    for (const bad of ["opus&calc", "opus|id", "opus^x", "%COMSPEC%", "opus\r\ncalc", "-leading-dash", "#leading-hash", "has space", "bad;cmd"]) {
      expect(SAFE_MODEL_ARG_RE.test(bad)).toBe(false);
    }
    expect(() => assertSafeWindowsShellArgs("C:\\tools\\claude.cmd", ["--settings", '{"fastMode":true}'])).not.toThrow();
    expect(quoteWindowsShimCommand("C:\\Program Files\\agy.cmd", "win32")).toBe('"C:\\Program Files\\agy.cmd"');
    expect(quoteWindowsShimCommand("C:\\Tools(x86)\\a;b,c=d\\agy.bat", "win32"))
      .toBe('"C:\\Tools(x86)\\a;b,c=d\\agy.bat"');
    expect(quoteWindowsShimCommand("C:\\tools\\agy.cmd", "win32")).toBe("C:\\tools\\agy.cmd");
    expect(quoteWindowsShimCommand("C:\\Tools(x86)\\agy.exe", "win32")).toBe("C:\\Tools(x86)\\agy.exe");
    expect(quoteWindowsShimCommand("/opt/Tools(x86)/agy.cmd", "linux")).toBe("/opt/Tools(x86)/agy.cmd");
  });

  it("fails closed in probeCommandVersion and probeCommandOutput on win32 .cmd/.bat shims with shell metacharacters", () => {
    vi.mocked(execFileSync).mockReset();

    for (const badArg of ["&calc", "%COMSPEC%", "a^b", "x|whoami", 'foo"bar']) {
      const verRes = probeCommandVersion("C:\\tools\\claude.cmd", [badArg], {}, "win32");
      expect(verRes).toEqual({ ok: false, error: "unsafe_windows_shell_args" });

      const outRes = probeCommandOutput("C:\\tools\\opencode.bat", [badArg], "win32");
      expect(outRes).toEqual({ ok: false, error: "unsafe_windows_shell_args" });
    }

    const badCmdVer = probeCommandVersion("C:\\tools\\a&calc.cmd", [], {}, "win32");
    expect(badCmdVer).toEqual({ ok: false, error: "unsafe_windows_shell_args" });

    const badCmdOut = probeCommandOutput("C:\\tools\\%COMSPEC%.bat", ["--help"], "win32");
    expect(badCmdOut).toEqual({ ok: false, error: "unsafe_windows_shell_args" });

    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("resolves devin user-local fallback paths on POSIX and Windows", () => {
    const winLocal = "C:\\Users\\dev\\AppData\\Local\\devin\\cli\\devin.exe";
    const winHomeBin = "C:\\Users\\dev\\.local\\bin\\devin.exe";
    expect(resolveSpawnSpec("devin", ["acp"], undefined, {
      homeDir: "C:\\Users\\dev",
      env: { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" },
      which: () => null,
      existsSync: (p) => p === winLocal,
    }, "win32")).toEqual({ command: winLocal, args: ["acp"], shell: false });

    expect(resolveSpawnSpec("devin", ["acp"], undefined, {
      homeDir: "C:\\Users\\dev",
      env: {},
      which: () => null,
      existsSync: (p) => p === winHomeBin,
    }, "win32")).toEqual({ command: winHomeBin, args: ["acp"], shell: false });

    expect(resolveSpawnSpec("devin", ["acp"], undefined, {
      homeDir: "/Users/dev",
      env: {},
      which: () => null,
      existsSync: (p) => p === "/Users/dev/.local/bin/devin",
    }, "darwin")).toEqual({ command: "/Users/dev/.local/bin/devin", args: ["acp"], shell: false });
  });
});
