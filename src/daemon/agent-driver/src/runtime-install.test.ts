import { describe, expect, it, vi } from "vitest";
import { detectInstallMethod } from "./sdk.js";

describe("detectInstallMethod", () => {
  it("marks app-managed backends and macOS .app bundles as app_managed", () => {
    expect(detectInstallMethod("agy", "/usr/local/bin/agy", { platform: "darwin" })).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
    expect(detectInstallMethod("codex-app", null, { platform: "darwin" })).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
    expect(
      detectInstallMethod("claude", "/Applications/Claude.app/Contents/MacOS/claude", {
        platform: "darwin",
        realpathSync: (p) => p,
      }),
    ).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
  });

  it("allows self-update for claude, opencode, and codex-cli >= 0.126.0 on POSIX and Windows .exe", () => {
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
        platform: "darwin",
        realpathSync: () => "/Users/dev/.local/share/claude/versions/2.1.0",
      }),
    ).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      executablePath: "/Users/dev/.local/bin/claude",
    });
    expect(
      detectInstallMethod("claude", "/opt/homebrew/bin/claude", {
        platform: "darwin",
        realpathSync: () => "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
      executablePath: "/opt/homebrew/bin/claude",
    });
    expect(
      detectInstallMethod("opencode", "/Users/dev/.opencode/bin/opencode", {
        platform: "linux",
        realpathSync: (p) => p,
      }),
    ).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      executablePath: "/Users/dev/.opencode/bin/opencode",
    });
    expect(
      detectInstallMethod("codex-cli", "/usr/local/bin/codex", {
        platform: "darwin",
        version: "codex-cli 0.126.0",
        realpathSync: () => "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
      executablePath: "/usr/local/bin/codex",
    });
    expect(
      detectInstallMethod("claude", "C:\\Users\\dev\\.local\\bin\\claude.exe", {
        platform: "win32",
        realpathSync: (p) => p,
      }),
    ).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      executablePath: "C:\\Users\\dev\\.local\\bin\\claude.exe",
    });
  });

  it("returns manual for brew, WinGet, older codex-cli, pi, project-local, WSL, and Windows shims", () => {
    expect(
      detectInstallMethod("claude", "/opt/homebrew/bin/claude", {
        platform: "darwin",
        realpathSync: () => "/opt/homebrew/Caskroom/claude-code/2.1.0/claude",
      }),
    ).toEqual({ installMethod: "brew", updateCapability: "manual" });
    expect(
      detectInstallMethod("codex-cli", "/opt/homebrew/bin/codex", {
        platform: "darwin",
        version: "0.130.0",
        realpathSync: () => "/opt/homebrew/Cellar/codex/0.130.0/bin/codex",
      }),
    ).toEqual({ installMethod: "brew", updateCapability: "manual" });
    expect(
      detectInstallMethod("claude", "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\claude\\claude.exe", {
        platform: "win32",
        realpathSync: (p) => p,
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
    expect(
      detectInstallMethod("codex-cli", "/usr/local/bin/codex", {
        platform: "darwin",
        version: "codex-cli 0.125.9",
        realpathSync: () => "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "manual" });
    expect(
      detectInstallMethod("codex-cli", "/usr/local/bin/codex", {
        platform: "darwin",
        version: "0.126.0-alpha.1",
        realpathSync: (p) => p,
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
    expect(
      detectInstallMethod("codex-cli", "/usr/local/bin/codex", {
        platform: "darwin",
        realpathSync: (p) => p,
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
    expect(
      detectInstallMethod("pi", "/usr/local/bin/pi", {
        platform: "darwin",
        realpathSync: () => "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "manual" });
    expect(
      detectInstallMethod("claude", "/Users/dev/proj/node_modules/.bin/claude", {
        platform: "darwin",
        realpathSync: () => "/Users/dev/proj/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
    expect(
      detectInstallMethod("claude", "/mnt/c/Users/dev/claude", {
        platform: "linux",
        realpathSync: (p) => p,
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
    expect(
      detectInstallMethod("codex-cli", "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd", {
        platform: "win32",
        version: "0.130.0",
        realpathSync: (p) => p,
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
        platform: "darwin",
        realpathSync: () => {
          throw new Error("ENOENT");
        },
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
    expect(detectInstallMethod("claude", null, { platform: "darwin" })).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
    expect(
      detectInstallMethod("grok", "/usr/local/bin/grok", { platform: "darwin", realpathSync: (p) => p }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
  });

  it("ignores host process.platform when an explicit platform option is supplied", () => {
    const spy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      expect(
        detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
          platform: "darwin",
          realpathSync: () => "/Users/dev/.local/share/claude/versions/2.1.0",
        }),
      ).toEqual({
        installMethod: "native",
        updateCapability: "supported",
        executablePath: "/Users/dev/.local/bin/claude",
      });
    } finally {
      spy.mockRestore();
    }
  });
});
