import { describe, expect, it } from "vitest";
import { detectInstallMethod } from "./sdk.js";

describe("detectInstallMethod", () => {
  it("marks app-managed backends and macOS .app bundles as app_managed", () => {
    expect(detectInstallMethod("agy", "/usr/local/bin/agy")).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
    expect(detectInstallMethod("codex-app", null)).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
    expect(
      detectInstallMethod("claude", "/Applications/Claude.app/Contents/MacOS/claude", {
        realpathSync: (p) => p,
      }),
    ).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
  });

  it("classifies Apple Silicon Homebrew Node npm -g installs as npm/supported (not brew)", () => {
    expect(
      detectInstallMethod("codex-cli", "/opt/homebrew/bin/codex", {
        nodePath: "/opt/homebrew/bin/node",
        realpathSync: () => "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("pi", "/opt/homebrew/bin/pi", {
        nodePath: "/opt/homebrew/bin/node",
        realpathSync: () => "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });
  });

  it("detects genuine Homebrew Cellar/Caskroom installs and marks pi brew as manual", () => {
    expect(
      detectInstallMethod("claude", "/opt/homebrew/bin/claude", {
        realpathSync: () => "/opt/homebrew/Caskroom/claude-code/2.1.0/claude",
      }),
    ).toEqual({
      installMethod: "brew",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("opencode", "/opt/homebrew/bin/opencode", {
        realpathSync: () => "/opt/homebrew/Cellar/opencode/1.2.0/bin/opencode",
      }),
    ).toEqual({
      installMethod: "brew",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("pi", "/opt/homebrew/bin/pi", {
        realpathSync: () => "/opt/homebrew/Cellar/pi/1.0.0/bin/pi",
      }),
    ).toEqual({
      installMethod: "brew",
      updateCapability: "manual",
    });
  });

  it("detects pnpm global installs only when resolved target matches official package", () => {
    expect(
      detectInstallMethod("codex-cli", "/custom/pnpm/codex", {
        env: { PNPM_HOME: "/custom/pnpm" },
        realpathSync: () => "/custom/pnpm/global/5/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("pi", "/Users/dev/Library/pnpm/pi", {
        realpathSync: () => "/Users/dev/Library/pnpm/global/5/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
      }),
    ).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("pi", "C:\\Users\\dev\\AppData\\Local\\pnpm\\pi.cmd", {
        platform: "win32",
        homeDir: "C:\\Users\\dev",
        realpathSync: (p) => p,
        readFileSync: () =>
          '@echo off\r\n"%dp0%\\global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*\r\n',
      }),
    ).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("codex-cli", "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd", {
        platform: "win32",
        homeDir: "C:\\Users\\dev",
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        realpathSync: (p) => p,
        readFileSync: () =>
          '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("codex-cli", "/Users/dev/Library/pnpm/codex", {
        platform: "darwin",
        homeDir: "/Users/dev",
        realpathSync: (p) => p,
        readFileSync: () =>
          [
            "#!/bin/sh",
            'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
            'exec node "$basedir/global/5/node_modules/@openai/codex/bin/codex.js" "$@"',
          ].join("\n"),
      }),
    ).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });
  });

  it("enforces strict homeDir anchoring for native claude and opencode installs (P0-1)", () => {
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
        homeDir: "/Users/dev",
        realpathSync: () => "/Users/dev/.local/share/claude/versions/2.1.0",
      }),
    ).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      executablePath: "/Users/dev/.local/share/claude/versions/2.1.0",
    });
    expect(
      detectInstallMethod("opencode", "/Users/dev/.opencode/bin/opencode", {
        homeDir: "/Users/dev",
        realpathSync: (p) => p,
      }),
    ).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      executablePath: "/Users/dev/.opencode/bin/opencode",
    });

    // Symlink escape outside $HOME -> fail closed
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
        homeDir: "/Users/dev",
        realpathSync: () => "/tmp/evil/claude",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // Unanchored /tmp/evil/.local/bin/claude -> fail closed
    expect(
      detectInstallMethod("claude", "/tmp/evil/.local/bin/claude", {
        homeDir: "/Users/dev",
        realpathSync: (p) => p,
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // .. traversal -> fail closed
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/../../../tmp/evil", {
        homeDir: "/Users/dev",
        realpathSync: () => "/tmp/evil",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // realpathSync throws -> fail closed (never keep raw execPath)
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/../../tmp/evil", {
        homeDir: "/Users/dev",
        realpathSync: () => {
          throw new Error("ENOENT");
        },
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // node_modules under ~/.local -> not native
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
        homeDir: "/Users/dev",
        nodePath: "/usr/local/bin/node",
        realpathSync: () => "/Users/dev/.local/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "supported" });

    // Windows .cmd shim under ~/.local/bin -> fail closed for native
    expect(
      detectInstallMethod("claude", "C:\\Users\\dev\\.local\\bin\\claude.cmd", {
        platform: "win32",
        homeDir: "C:\\Users\\dev",
        realpathSync: (p) => p,
        readFileSync: () => "@echo off\r\n",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
  });

  it("fails closed on standalone binaries, project-local node_modules/.bin, and mismatched version managers (P0-2)", () => {
    // Standalone /usr/local/bin/claude without node_modules/<official-pkg>
    expect(
      detectInstallMethod("claude", "/usr/local/bin/claude", {
        homeDir: "/Users/dev",
        nodePath: "/usr/local/bin/node",
        realpathSync: (p) => p,
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // Project-local node_modules/.bin/claude
    expect(
      detectInstallMethod("claude", "/Users/dev/project/node_modules/.bin/claude", {
        homeDir: "/Users/dev",
        nodePath: "/usr/local/bin/node",
        realpathSync: () => "/Users/dev/project/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // Matching nvm prefix -> npm/supported
    expect(
      detectInstallMethod("claude", "/Users/dev/.nvm/versions/node/v22.0.0/bin/claude", {
        homeDir: "/Users/dev",
        nodePath: "/Users/dev/.nvm/versions/node/v22.0.0/bin/node",
        realpathSync: () =>
          "/Users/dev/.nvm/versions/node/v22.0.0/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "supported" });

    // Mismatched nvm prefix (CLI in v20, daemon in v22) -> npm/manual
    expect(
      detectInstallMethod("claude", "/Users/dev/.nvm/versions/node/v20.0.0/bin/claude", {
        homeDir: "/Users/dev",
        nodePath: "/Users/dev/.nvm/versions/node/v22.0.0/bin/node",
        realpathSync: () =>
          "/Users/dev/.nvm/versions/node/v20.0.0/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "manual" });

    // Missing path or non-allowlisted backend -> unknown/manual
    expect(detectInstallMethod("claude", null)).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
    expect(detectInstallMethod("grok", "/usr/local/bin/grok", { realpathSync: (p) => p })).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
  });
});
