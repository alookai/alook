import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectBuiltinBackendInstallProvenance } from "../runtime-install.js";
import { detectRuntimeInstallProvenance } from "./runtime-provenance.js";

const tempDirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-provenance-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("detectRuntimeInstallProvenance", () => {
  it("classifies verified POSIX global npm installs as npm + supported", () => {
    const root = mkTmp();
    const pkgDir = path.join(root, "lib", "node_modules", "@anthropic-ai", "claude-code");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: "2.1.0" }));
    const entry = path.join(pkgDir, "cli.js");
    fs.writeFileSync(entry, "#!/usr/bin/env node\n");
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const binPath = path.join(binDir, "claude");
    fs.symlinkSync(entry, binPath);

    expect(detectRuntimeInstallProvenance("claude", binPath, {
      platform: "darwin",
      nodePath: path.join(root, "bin", "node"),
      env: {},
    })).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });
  });

  it("classifies Apple Silicon Homebrew Node npm -g installs as npm + supported while keeping Cellar formulas brew + manual", () => {
    const pkgJsonPath = "/opt/homebrew/lib/node_modules/@openai/codex/package.json";
    expect(
      detectRuntimeInstallProvenance("codex-cli", "/opt/homebrew/bin/codex", {
        platform: "darwin",
        nodePath: "/opt/homebrew/bin/node",
        env: {},
        realpathSync: (p) =>
          p === "/opt/homebrew/bin/codex"
            ? "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js"
            : p === "/opt/homebrew/bin/node"
              ? "/opt/homebrew/Cellar/node/22.14.0/bin/node"
              : p,
        existsSync: (p) => p === pkgJsonPath,
        readFileSync: (p) => (p === pkgJsonPath ? JSON.stringify({ name: "@openai/codex" }) : ""),
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });

    // A Homebrew Cellar formula that bundles its own node_modules still fails closed as brew + manual.
    const cellarPkgJson = "/opt/homebrew/Cellar/codex/0.12.0/libexec/lib/node_modules/@openai/codex/package.json";
    expect(
      detectRuntimeInstallProvenance("codex-cli", "/opt/homebrew/bin/codex", {
        platform: "darwin",
        nodePath: "/opt/homebrew/bin/node",
        env: {},
        realpathSync: () => "/opt/homebrew/Cellar/codex/0.12.0/libexec/lib/node_modules/@openai/codex/bin/codex.js",
        existsSync: (p) => p === cellarPkgJson,
        readFileSync: (p) => (p === cellarPkgJson ? JSON.stringify({ name: "@openai/codex" }) : ""),
      }),
    ).toEqual({
      installMethod: "brew",
      updateCapability: "manual",
    });
  });

  it("classifies verified POSIX global pnpm installs as pnpm + supported", () => {
    const root = mkTmp();
    const pnpmHome = path.join(root, "pnpm-home");
    const pkgDir = path.join(pnpmHome, "global", "5", "node_modules", "opencode-ai");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "opencode-ai", version: "2.0.0" }));
    const entry = path.join(pkgDir, "bin", "opencode");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, "#!/usr/bin/env node\n");
    const binPath = path.join(pnpmHome, "opencode");
    fs.symlinkSync(entry, binPath);

    expect(
      detectRuntimeInstallProvenance("opencode", binPath, {
        platform: "linux",
        env: { PNPM_HOME: pnpmHome },
      }),
    ).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });
  });

  it("classifies verified Windows global npm .cmd shims as npm + supported and rejects unrelated .exe next to stale node_modules", () => {
    const npmDir = "C:\\Users\\alice\\AppData\\Roaming\\npm";
    const binPath = `${npmDir}\\codex.cmd`;
    const pkgJsonPath = `${npmDir}\\node_modules\\@openai\\codex\\package.json`;

    const result = detectRuntimeInstallProvenance("codex-cli", binPath, {
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
      realpathSync: (p) => p,
      existsSync: (p) => p === pkgJsonPath,
      readFileSync: (p) => {
        if (p === binPath) {
          return `@ECHO off\r\n"%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;
        }
        if (p === pkgJsonPath) {
          return JSON.stringify({ name: "@openai/codex" });
        }
        return "";
      },
    });

    expect(result).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });

    // Standalone .exe sitting alongside a stale node_modules dir must NOT be classified as npm.
    expect(
      detectRuntimeInstallProvenance("codex-cli", `${npmDir}\\codex.exe`, {
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
        realpathSync: (p) => p,
        existsSync: (p) => p === pkgJsonPath,
        readFileSync: (p) => (p === pkgJsonPath ? JSON.stringify({ name: "@openai/codex" }) : ""),
      }),
    ).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
  });

  it("classifies verified Windows global pnpm .cmd shims as pnpm + supported", () => {
    const pnpmHome = "C:\\Users\\alice\\AppData\\Local\\pnpm";
    const binPath = `${pnpmHome}\\pi.cmd`;
    const pkgJsonPath = `${pnpmHome}\\global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\package.json`;

    const result = detectRuntimeInstallProvenance("pi", binPath, {
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: { PNPM_HOME: pnpmHome },
      realpathSync: (p) => p,
      existsSync: (p) => p === pkgJsonPath,
      readFileSync: (p) => {
        if (p === binPath) {
          return `@ECHO off\r\n"%~dp0\\global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*\r\n`;
        }
        if (p === pkgJsonPath) {
          return JSON.stringify({ name: "@earendil-works/pi-coding-agent" });
        }
        return "";
      },
    });

    expect(result).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });
  });

  it("fails closed to unknown/manual when package.json name does not match official package", () => {
    const root = mkTmp();
    const pkgDir = path.join(root, "lib", "node_modules", "@anthropic-ai", "claude-code");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@evil/fork-claude", version: "1.0.0" }));
    const entry = path.join(pkgDir, "cli.js");
    fs.writeFileSync(entry, "#!/usr/bin/env node\n");

    expect(detectRuntimeInstallProvenance("claude", entry, { platform: "darwin", env: {} })).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
  });

  it("fails closed to unknown/manual for local project node_modules installs", () => {
    const root = mkTmp();
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "my-local-project" }));
    const pkgDir = path.join(root, "node_modules", "@openai", "codex");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@openai/codex" }));
    const entry = path.join(pkgDir, "bin.js");
    fs.writeFileSync(entry, "#!/usr/bin/env node\n");
    const localBinDir = path.join(root, "node_modules", ".bin");
    fs.mkdirSync(localBinDir, { recursive: true });
    const localBin = path.join(localBinDir, "codex");
    fs.symlinkSync(entry, localBin);

    expect(detectRuntimeInstallProvenance("codex-cli", localBin, { platform: "darwin", env: {} })).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
  });

  it("classifies verified official native claude and opencode installs as native + supported", () => {
    const home = mkTmp();
    const claudeVersionsDir = path.join(home, ".local", "share", "claude", "versions");
    fs.mkdirSync(claudeVersionsDir, { recursive: true });
    const claudeReal = path.join(claudeVersionsDir, "2.1.10");
    fs.writeFileSync(claudeReal, "binary");
    const claudeBinDir = path.join(home, ".local", "bin");
    fs.mkdirSync(claudeBinDir, { recursive: true });
    const claudeBin = path.join(claudeBinDir, "claude");
    fs.symlinkSync(claudeReal, claudeBin);

    expect(
      detectRuntimeInstallProvenance("claude", claudeBin, { platform: "darwin", homeDir: home, env: {} }),
    ).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      verifiedNativeExecutablePath: fs.realpathSync(claudeReal),
    });

    const opencodeDir = path.join(home, ".opencode", "bin");
    fs.mkdirSync(opencodeDir, { recursive: true });
    const opencodeBin = path.join(opencodeDir, "opencode");
    fs.writeFileSync(opencodeBin, "binary");

    expect(
      detectRuntimeInstallProvenance("opencode", opencodeBin, { platform: "linux", homeDir: home, env: {} }),
    ).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      verifiedNativeExecutablePath: fs.realpathSync(opencodeBin),
    });
  });

  it("allows verified Windows native .exe installs but fails closed on .cmd native shims", () => {
    const exePath = "C:\\Users\\alice\\.local\\bin\\claude.exe";
    expect(
      detectRuntimeInstallProvenance("claude", exePath, {
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: {},
        realpathSync: (p) => p,
        existsSync: () => false,
        statSync: () => ({ isFile: () => true }),
      }),
    ).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      verifiedNativeExecutablePath: exePath,
    });

    const cmdPath = "C:\\Users\\alice\\.local\\bin\\claude.cmd";
    expect(
      detectRuntimeInstallProvenance("claude", cmdPath, {
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: {},
        realpathSync: (p) => p,
        existsSync: () => false,
        statSync: () => ({ isFile: () => true }),
      }),
    ).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
  });

  it("fails closed for Homebrew installs as brew + manual", () => {
    expect(
      detectRuntimeInstallProvenance("codex-cli", "/opt/homebrew/bin/codex", {
        platform: "darwin",
        env: {},
        realpathSync: () => "/opt/homebrew/Cellar/codex/0.12.0/bin/codex",
      }),
    ).toEqual({
      installMethod: "brew",
      updateCapability: "manual",
    });

    expect(
      detectRuntimeInstallProvenance("claude", "/usr/local/Caskroom/claude-code/2.0.0/claude", {
        platform: "darwin",
        env: {},
        realpathSync: (p) => p,
      }),
    ).toEqual({
      installMethod: "brew",
      updateCapability: "manual",
    });
  });

  it("fails closed for IDE/app-managed runtimes and macOS .app bundles", () => {
    for (const id of ["agy", "cursor", "codex-app", "cursor-sdk"] as const) {
      expect(detectRuntimeInstallProvenance(id, "/usr/local/bin/anything")).toEqual({
        installMethod: "app_managed",
        updateCapability: "app_managed",
      });
    }

    expect(
      detectRuntimeInstallProvenance("claude", "/Applications/Claude Code URL Handler.app/Contents/MacOS/claude", {
        platform: "darwin",
        env: {},
        realpathSync: (p) => p,
      }),
    ).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
  });

  it("fails closed when realpathSync throws, path uses '..' traversal, or npm prefix mismatches active node", () => {
    expect(
      detectRuntimeInstallProvenance("claude", "/home/u/.local/bin/claude", {
        platform: "linux",
        homeDir: "/home/u",
        env: {},
        realpathSync: () => {
          throw new Error("EACCES");
        },
      }),
    ).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });

    expect(
      detectRuntimeInstallProvenance("claude", "/home/u/.local/bin/../../evil/claude", {
        platform: "linux",
        homeDir: "/home/u",
        env: {},
        realpathSync: (p) => p,
        statSync: () => ({ isFile: () => true }),
      }),
    ).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });

    // Custom isolated npm prefix that does NOT match active nodePath or npm_config_prefix -> fail closed.
    const customPkgJson = "/home/u/.npm-global/lib/node_modules/@openai/codex/package.json";
    expect(
      detectRuntimeInstallProvenance("codex-cli", "/home/u/.npm-global/bin/codex", {
        platform: "linux",
        homeDir: "/home/u",
        nodePath: "/usr/local/bin/node",
        env: {},
        realpathSync: (p) =>
          p === "/home/u/.npm-global/bin/codex"
            ? "/home/u/.npm-global/lib/node_modules/@openai/codex/bin/codex.js"
            : p,
        existsSync: (p) => p === customPkgJson,
        readFileSync: (p) => (p === customPkgJson ? JSON.stringify({ name: "@openai/codex" }) : ""),
      }),
    ).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
  });

  it("fails closed to manual for nvm/asdf/mise/fnm/volta version-manager installs", () => {
    const managers = [
      "/Users/alice/.nvm/versions/node/v22.14.0/lib/node_modules/@openai/codex/bin/codex.js",
      "/Users/alice/.asdf/installs/nodejs/22.0.0/lib/node_modules/@openai/codex/bin/codex.js",
      "/Users/alice/.local/share/mise/installs/node/22/lib/node_modules/@openai/codex/bin/codex.js",
      "/Users/alice/.fnm/node-versions/v22/installation/lib/node_modules/@openai/codex/bin/codex.js",
      "/Users/alice/.volta/tools/image/packages/@openai/codex/lib/node_modules/@openai/codex/bin/codex.js",
    ];
    for (const entryPath of managers) {
      const pkgJson = entryPath.replace(/\/bin\/codex\.js$/, "/package.json");
      const result = detectRuntimeInstallProvenance("codex-cli", entryPath, {
        platform: "darwin",
        env: {},
        realpathSync: (p) => p,
        existsSync: (p) => p === pkgJson,
        readFileSync: (p) => (p === pkgJson ? JSON.stringify({ name: "@openai/codex" }) : ""),
      });
      expect(result).toEqual({
        installMethod: "npm",
        updateCapability: "manual",
      });
    }
  });

  it("fails closed to unknown/manual for custom non-standard binary paths", () => {
    const root = mkTmp();
    const customBin = path.join(root, "custom-claude");
    fs.writeFileSync(customBin, "binary");

    expect(
      detectRuntimeInstallProvenance("claude", customBin, { platform: "darwin", homeDir: "/Users/alice", env: {} }),
    ).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
  });

  it("keeps inspectBuiltinBackendInstallProvenance aligned with piggyback for Windows pnpm pi.cmd and ~/.claude/local/claude", () => {
    // Case A: Windows pnpm global pi.cmd shim -> inspectBuiltinBackendInstallProvenance resolves package via shim target.
    const pnpmHome = "C:\\Users\\alice\\AppData\\Local\\pnpm";
    const piCmd = `${pnpmHome}\\pi.cmd`;
    const piPkgJson = `${pnpmHome}\\global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\package.json`;
    let whichCalls = 0;
    const piProvenance = inspectBuiltinBackendInstallProvenance("pi", {
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: { PNPM_HOME: pnpmHome },
      which: (cmd) => {
        whichCalls += 1;
        return cmd === "pi" ? piCmd : null;
      },
      realpathSync: (p) => p,
      existsSync: (p) => p === piPkgJson,
      readFileSync: (p) => {
        if (p === piCmd) {
          return `@ECHO off\r\n"%~dp0\\global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*\r\n`;
        }
        if (p === piPkgJson) {
          return JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.92.0" });
        }
        return "";
      },
    });
    expect(whichCalls).toBe(1);
    expect(piProvenance).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });

    // Case B: ~/.claude/local/claude native install resolves cleanly without PATH.
    if (process.platform !== "win32") {
      const home = mkTmp();
      const claudeLocalDir = path.join(home, ".claude", "local");
      fs.mkdirSync(claudeLocalDir, { recursive: true });
      const claudeLocalBin = path.join(claudeLocalDir, "claude");
      fs.writeFileSync(claudeLocalBin, "#!/bin/sh\n", { mode: 0o755 });

      const claudeProvenance = inspectBuiltinBackendInstallProvenance("claude", {
        platform: process.platform,
        homeDir: home,
        env: { PATH: "" },
        which: () => null,
      });
      expect(claudeProvenance).toEqual({
        installMethod: "native",
        updateCapability: "supported",
        verifiedNativeExecutablePath: fs.realpathSync(claudeLocalBin),
      });
    }

    // Case C: cross-platform claude fallback honors options.platform and injected fs hooks.
    const winClaudeExe = "C:\\Users\\alice\\.local\\bin\\claude.exe";
    const winClaudeProvenance = inspectBuiltinBackendInstallProvenance("claude", {
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: {},
      which: () => null,
      realpathSync: (p) => p,
      existsSync: (p) => p === winClaudeExe,
      statSync: () => ({ isFile: () => true }),
    });
    expect(winClaudeProvenance).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      verifiedNativeExecutablePath: winClaudeExe,
    });
  });

  it("handles Windows-formatted temp paths cleanly even when testing darwin/linux platform provenance rules", () => {
    const shortRoot = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\alook-prov-1";
    const longRoot = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\alook-prov-1";
    const npmBin = `${shortRoot}\\bin\\claude`;
    const npmReal = `${longRoot}\\lib\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
    const npmPkgJson = `${longRoot}\\lib\\node_modules\\@anthropic-ai\\claude-code\\package.json`;

    expect(
      detectRuntimeInstallProvenance("claude", npmBin, {
        platform: "darwin",
        nodePath: `${shortRoot}\\bin\\node`,
        env: {},
        realpathSync: (p) => {
          if (p === npmBin) return npmReal;
          if (p === `${shortRoot}\\bin`) return `${longRoot}\\bin`;
          throw new Error("ENOENT");
        },
        existsSync: (p) => p === npmPkgJson,
        readFileSync: (p) => (p === npmPkgJson ? JSON.stringify({ name: "@anthropic-ai/claude-code" }) : ""),
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });

    const pnpmHome = `${shortRoot}\\pnpm-home`;
    const pnpmBin = `${pnpmHome}\\opencode`;
    const pnpmReal = `${longRoot}\\pnpm-home\\global\\5\\node_modules\\opencode-ai\\bin\\opencode`;
    const pnpmPkgJson = `${longRoot}\\pnpm-home\\global\\5\\node_modules\\opencode-ai\\package.json`;

    expect(
      detectRuntimeInstallProvenance("opencode", pnpmBin, {
        platform: "linux",
        env: { PNPM_HOME: pnpmHome },
        realpathSync: (p) => (p === pnpmBin ? pnpmReal : p),
        existsSync: (p) => p === pnpmPkgJson,
        readFileSync: (p) => (p === pnpmPkgJson ? JSON.stringify({ name: "opencode-ai" }) : ""),
      }),
    ).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });
  });
});
