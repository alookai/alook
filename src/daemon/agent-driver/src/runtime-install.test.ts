import { describe, expect, it } from "vitest";
import { detectInstallMethod } from "./runtime-install.js";

describe("detectInstallMethod", () => {
  it("marks app-managed backends regardless of executable path", () => {
    expect(detectInstallMethod("agy", "/usr/local/bin/agy")).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
    expect(detectInstallMethod("codex-app", null)).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
    expect(detectInstallMethod("claude", "/Applications/Claude.app/Contents/MacOS/claude")).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
  });

  it("detects Homebrew installs for allowlisted CLIs and marks pi brew as manual", () => {
    expect(detectInstallMethod("claude", "/opt/homebrew/bin/claude", {
      realpathSync: () => "/opt/homebrew/Caskroom/claude-code/2.1.0/claude",
    })).toEqual({
      installMethod: "brew",
      updateCapability: "supported",
    });
    expect(detectInstallMethod("opencode", "/opt/homebrew/Cellar/opencode/1.2.0/bin/opencode")).toEqual({
      installMethod: "brew",
      updateCapability: "supported",
    });
    expect(detectInstallMethod("pi", "/opt/homebrew/Cellar/pi/1.0.0/bin/pi")).toEqual({
      installMethod: "brew",
      updateCapability: "manual",
    });
  });

  it("detects pnpm global installs via PNPM_HOME or standard global directories", () => {
    expect(detectInstallMethod("codex-cli", "/custom/pnpm/codex", {
      env: { PNPM_HOME: "/custom/pnpm" },
    })).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });
    expect(detectInstallMethod("pi", "/Users/dev/Library/pnpm/pi")).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });
  });

  it("detects native claude and opencode installs with resolved executablePath", () => {
    expect(detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
      realpathSync: () => "/Users/dev/.local/share/claude/versions/2.1.0",
    })).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      executablePath: "/Users/dev/.local/share/claude/versions/2.1.0",
    });
    expect(detectInstallMethod("opencode", "/Users/dev/.opencode/bin/opencode", {
      realpathSync: (p) => p,
    })).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      executablePath: "/Users/dev/.opencode/bin/opencode",
    });
  });

  it("defaults allowlisted CLIs on standard paths to npm and non-allowlisted or missing paths to manual", () => {
    expect(detectInstallMethod("claude", "/Users/dev/.nvm/versions/node/v22.0.0/bin/claude", {
      realpathSync: (p) => p,
    })).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });
    expect(detectInstallMethod("claude", null)).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
    expect(detectInstallMethod("grok", "/usr/local/bin/grok")).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
  });
});
