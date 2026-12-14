import { describe, expect, it, vi } from "vitest";
import { detectInstallMethod } from "./sdk.js";

const DARWIN_OPTS = {
  platform: "darwin" as const,
  homeDir: "/Users/dev",
  nodePath: "/usr/local/bin/node",
  env: {} as NodeJS.ProcessEnv,
};

const LINUX_OPTS = {
  platform: "linux" as const,
  homeDir: "/home/dev",
  nodePath: "/usr/bin/node",
  env: {} as NodeJS.ProcessEnv,
};

const WIN32_OPTS = {
  platform: "win32" as const,
  homeDir: "C:\\Users\\dev",
  nodePath: "C:\\Program Files\\nodejs\\node.exe",
  env: {} as NodeJS.ProcessEnv,
};

describe("detectInstallMethod", () => {
  it("marks app-managed backends and macOS .app bundles as app_managed", () => {
    expect(detectInstallMethod("agy", "/usr/local/bin/agy", DARWIN_OPTS)).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
    expect(detectInstallMethod("codex-app", null, DARWIN_OPTS)).toEqual({
      installMethod: "app_managed",
      updateCapability: "app_managed",
    });
    expect(
      detectInstallMethod("claude", "/Applications/Claude.app/Contents/MacOS/claude", {
        ...DARWIN_OPTS,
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
        ...DARWIN_OPTS,
        nodePath: "/opt/homebrew/bin/node",
        realpathSync: () => "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("pi", "/opt/homebrew/bin/pi", {
        ...DARWIN_OPTS,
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
        ...DARWIN_OPTS,
        nodePath: "/opt/homebrew/bin/node",
        realpathSync: () => "/opt/homebrew/Caskroom/claude-code/2.1.0/claude",
      }),
    ).toEqual({
      installMethod: "brew",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("opencode", "/opt/homebrew/bin/opencode", {
        ...DARWIN_OPTS,
        nodePath: "/opt/homebrew/bin/node",
        realpathSync: () => "/opt/homebrew/Cellar/opencode/1.2.0/bin/opencode",
      }),
    ).toEqual({
      installMethod: "brew",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("pi", "/opt/homebrew/bin/pi", {
        ...DARWIN_OPTS,
        nodePath: "/opt/homebrew/bin/node",
        realpathSync: () => "/opt/homebrew/Cellar/pi/1.0.0/bin/pi",
      }),
    ).toEqual({
      installMethod: "brew",
      updateCapability: "manual",
    });
    // Homebrew std_npm_args formulae under Cellar/.../libexec/lib/node_modules classify as brew (not npm).
    expect(
      detectInstallMethod("codex-cli", "/opt/homebrew/bin/codex", {
        ...DARWIN_OPTS,
        nodePath: "/opt/homebrew/bin/node",
        realpathSync: () =>
          "/opt/homebrew/Cellar/codex/0.15.0/libexec/lib/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({
      installMethod: "brew",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("pi", "/opt/homebrew/bin/pi", {
        ...DARWIN_OPTS,
        nodePath: "/opt/homebrew/bin/node",
        realpathSync: () =>
          "/opt/homebrew/Cellar/pi/1.0.0/libexec/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
      }),
    ).toEqual({
      installMethod: "brew",
      updateCapability: "manual",
    });
  });

  it("detects pnpm and Windows npm global installs only when resolved target matches official package", () => {
    expect(
      detectInstallMethod("codex-cli", "/custom/pnpm/codex", {
        ...DARWIN_OPTS,
        env: { PNPM_HOME: "/custom/pnpm" },
        realpathSync: () => "/custom/pnpm/global/5/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("pi", "/Users/dev/Library/pnpm/pi", {
        ...DARWIN_OPTS,
        realpathSync: () => "/Users/dev/Library/pnpm/global/5/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
      }),
    ).toEqual({
      installMethod: "pnpm",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("pi", "C:\\Users\\dev\\AppData\\Local\\pnpm\\pi.cmd", {
        ...WIN32_OPTS,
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
        ...WIN32_OPTS,
        realpathSync: (p) => p,
        readFileSync: () =>
          '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });
    // Redirected Windows APPDATA honors active APPDATA case-insensitively and marks mismatched user prefix as manual.
    expect(
      detectInstallMethod("codex-cli", "D:\\Roaming\\npm\\codex.cmd", {
        ...WIN32_OPTS,
        env: { APPDATA: "D:\\Roaming" },
        realpathSync: (p) =>
          p.endsWith(".cmd") ? p : "d:/roaming/npm/node_modules/@openai/codex/bin/codex.js",
        readFileSync: () =>
          '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });
    expect(
      detectInstallMethod("codex-cli", "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd", {
        ...WIN32_OPTS,
        env: { APPDATA: "D:\\Roaming" },
        realpathSync: (p) => p,
        readFileSync: () =>
          '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "manual",
    });
    expect(
      detectInstallMethod("codex-cli", "D:\\custom-npm\\codex.cmd", {
        ...WIN32_OPTS,
        env: { npm_config_prefix: "D:\\custom-npm" },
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
        ...DARWIN_OPTS,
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
    // Linux default ~/.local/share/pnpm without PNPM_HOME set (systemd / non-login daemon).
    expect(
      detectInstallMethod("codex-cli", "/home/dev/.local/share/pnpm/codex", {
        ...LINUX_OPTS,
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
    // Windows extensionless bin inside node_modules (e.g. opencode-ai).
    expect(
      detectInstallMethod("opencode", "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.cmd", {
        ...WIN32_OPTS,
        env: { APPDATA: "C:\\Users\\dev\\AppData\\Roaming" },
        realpathSync: (p) => p,
        readFileSync: () => '@ECHO off\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*\r\n',
      }),
    ).toEqual({
      installMethod: "npm",
      updateCapability: "supported",
    });
  });

  it("enforces strict homeDir anchoring for native claude and opencode installs", () => {
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
        ...DARWIN_OPTS,
        realpathSync: () => "/Users/dev/.local/share/claude/versions/2.1.0",
      }),
    ).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      executablePath: "/Users/dev/.local/share/claude/versions/2.1.0",
    });
    expect(
      detectInstallMethod("opencode", "/Users/dev/.opencode/bin/opencode", {
        ...DARWIN_OPTS,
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
        ...DARWIN_OPTS,
        realpathSync: () => "/tmp/evil/claude",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // Unanchored /tmp/evil/.local/bin/claude -> fail closed
    expect(
      detectInstallMethod("claude", "/tmp/evil/.local/bin/claude", {
        ...DARWIN_OPTS,
        realpathSync: (p) => p,
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // .. traversal -> fail closed
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/../../../tmp/evil", {
        ...DARWIN_OPTS,
        realpathSync: () => "/tmp/evil",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // realpathSync throws -> fail closed (never keep raw execPath)
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/../../tmp/evil", {
        ...DARWIN_OPTS,
        realpathSync: () => {
          throw new Error("ENOENT");
        },
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // Symlink escape to arbitrary $HOME dir (~/Downloads/evil) -> fail closed
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
        ...DARWIN_OPTS,
        realpathSync: (p) => (p === "/Users/dev" ? "/Users/dev" : "/Users/dev/Downloads/evil"),
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // Symlinked home directory (/home/dev -> /mnt/home/dev) stays allowed when both fall in allowed subdirs
    expect(
      detectInstallMethod("claude", "/home/dev/.local/bin/claude", {
        ...LINUX_OPTS,
        realpathSync: (p) =>
          p === "/home/dev"
            ? "/mnt/home/dev"
            : "/mnt/home/dev/.local/share/claude/versions/2.1.0",
      }),
    ).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      executablePath: "/mnt/home/dev/.local/share/claude/versions/2.1.0",
    });

    // node_modules under ~/.local -> npm/manual without matching npm_config_prefix, npm/supported with it
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
        ...DARWIN_OPTS,
        realpathSync: () => "/Users/dev/.local/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "manual" });
    expect(
      detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
        ...DARWIN_OPTS,
        env: { npm_config_prefix: "/Users/dev/.local" },
        realpathSync: () => "/Users/dev/.local/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "supported" });

    // Windows native requires .exe (rejects .cmd / .ps1 / extensionless)
    expect(
      detectInstallMethod("claude", "C:\\Users\\dev\\.local\\bin\\claude.exe", {
        ...WIN32_OPTS,
        realpathSync: (p) => p,
      }),
    ).toEqual({
      installMethod: "native",
      updateCapability: "supported",
      executablePath: "C:\\Users\\dev\\.local\\bin\\claude.exe",
    });
    expect(
      detectInstallMethod("claude", "C:\\Users\\dev\\.local\\bin\\claude.ps1", {
        ...WIN32_OPTS,
        realpathSync: (p) => p,
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
    expect(
      detectInstallMethod("claude", "C:\\Users\\dev\\.local\\bin\\claude.cmd", {
        ...WIN32_OPTS,
        realpathSync: (p) => p,
        readFileSync: () => "@echo off\r\n",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
  });

  it("fails closed on standalone binaries, Yarn/Bun globals, project-local installs, and mismatched Node prefixes", () => {
    // Yarn & Bun global installs -> unknown/manual
    expect(
      detectInstallMethod("codex-cli", "/Users/dev/.bun/bin/codex", {
        ...DARWIN_OPTS,
        realpathSync: () => "/Users/dev/.bun/install/global/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
    expect(
      detectInstallMethod("codex-cli", "/Users/dev/.config/yarn/global/node_modules/.bin/codex", {
        ...DARWIN_OPTS,
        realpathSync: () => "/Users/dev/.config/yarn/global/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });
    expect(
      detectInstallMethod("codex-cli", "/Users/dev/.yarn/bin/codex", {
        ...DARWIN_OPTS,
        realpathSync: () => "/Users/dev/.config/yarn/global/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // Dual-Node prefix mismatches (/usr/bin/node vs /usr/local/lib/node_modules, /usr/local vs /opt/homebrew) -> npm/manual
    expect(
      detectInstallMethod("codex-cli", "/usr/local/bin/codex", {
        ...DARWIN_OPTS,
        nodePath: "/usr/bin/node",
        realpathSync: () => "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "manual" });
    expect(
      detectInstallMethod("codex-cli", "/opt/homebrew/bin/codex", {
        ...DARWIN_OPTS,
        realpathSync: () => "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "manual" });
    // Symlink from ~/bin/claude into a project-local node_modules -> npm/manual
    expect(
      detectInstallMethod("claude", "/Users/dev/bin/claude", {
        ...DARWIN_OPTS,
        realpathSync: () => "/Users/dev/proj/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "manual" });
    // Standalone /usr/local/bin/claude without node_modules/<official-pkg>
    expect(
      detectInstallMethod("claude", "/usr/local/bin/claude", {
        ...DARWIN_OPTS,
        realpathSync: (p) => p,
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // Project-local node_modules/.bin/claude
    expect(
      detectInstallMethod("claude", "/Users/dev/project/node_modules/.bin/claude", {
        ...DARWIN_OPTS,
        realpathSync: () => "/Users/dev/project/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({ installMethod: "unknown", updateCapability: "manual" });

    // Matching nvm prefix -> npm/supported
    expect(
      detectInstallMethod("claude", "/Users/dev/.nvm/versions/node/v22.0.0/bin/claude", {
        ...DARWIN_OPTS,
        nodePath: "/Users/dev/.nvm/versions/node/v22.0.0/bin/node",
        realpathSync: () =>
          "/Users/dev/.nvm/versions/node/v22.0.0/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "supported" });

    // Mismatched nvm prefix (CLI in v20, daemon in v22) -> npm/manual
    expect(
      detectInstallMethod("claude", "/Users/dev/.nvm/versions/node/v20.0.0/bin/claude", {
        ...DARWIN_OPTS,
        nodePath: "/Users/dev/.nvm/versions/node/v22.0.0/bin/node",
        realpathSync: () =>
          "/Users/dev/.nvm/versions/node/v20.0.0/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      }),
    ).toEqual({ installMethod: "npm", updateCapability: "manual" });

    // Missing path or non-allowlisted backend -> unknown/manual
    expect(detectInstallMethod("claude", null, DARWIN_OPTS)).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
    expect(
      detectInstallMethod("grok", "/usr/local/bin/grok", {
        ...DARWIN_OPTS,
        realpathSync: (p) => p,
      }),
    ).toEqual({
      installMethod: "unknown",
      updateCapability: "manual",
    });
  });

  it("stays isolated from host process.platform and host env when explicit options are supplied", () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.stubEnv("APPDATA", "C:\\Users\\runneradmin\\AppData\\Roaming");
    vi.stubEnv("USERPROFILE", "C:\\Users\\runneradmin");
    vi.stubEnv("PNPM_HOME", "C:\\Users\\runneradmin\\AppData\\Local\\pnpm");
    vi.stubEnv("npm_config_prefix", "C:\\host\\leak");
    try {
      expect(
        detectInstallMethod("codex-cli", "/opt/homebrew/bin/codex", {
          ...DARWIN_OPTS,
          nodePath: "/opt/homebrew/bin/node",
          realpathSync: () => "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
        }),
      ).toEqual({ installMethod: "npm", updateCapability: "supported" });
      expect(
        detectInstallMethod("codex-cli", "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd", {
          ...WIN32_OPTS,
          realpathSync: (p) => p,
          readFileSync: () =>
            '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
        }),
      ).toEqual({ installMethod: "npm", updateCapability: "supported" });
      expect(
        detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
          ...DARWIN_OPTS,
          realpathSync: () => "/Users/dev/.local/share/claude/versions/2.1.0",
        }),
      ).toEqual({
        installMethod: "native",
        updateCapability: "supported",
        executablePath: "/Users/dev/.local/share/claude/versions/2.1.0",
      });
      expect(
        detectInstallMethod("claude", "/Users/dev/.nvm/versions/node/v22.0.0/bin/claude", {
          ...DARWIN_OPTS,
          nodePath: "/Users/dev/.nvm/versions/node/v22.0.0/bin/node",
          realpathSync: () =>
            "/Users/dev/.nvm/versions/node/v22.0.0/lib/node_modules/@anthropic-ai/claude-code/cli.js",
        }),
      ).toEqual({ installMethod: "npm", updateCapability: "supported" });
    } finally {
      platformSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
