import { describe, expect, it, vi } from "vitest";
import { detectInstallMethod, detectRuntimeInstallInfo } from "./sdk.js";

describe("detectInstallMethod", () => {
  const idRealpath = (p: string) => p;
  const appManaged = { installMethod: "app_managed", updateCapability: "app_managed" } as const;
  const manual = (installMethod: "unknown" | "brew" | "npm" = "unknown") =>
    ({ installMethod, updateCapability: "manual" }) as const;
  const supported = (installMethod: "native" | "npm", executablePath: string) =>
    ({ installMethod, updateCapability: "supported", executablePath }) as const;

  it("marks app-managed backends and macOS .app bundles as app_managed", () => {
    const cases: Array<Parameters<typeof detectInstallMethod>> = [
      ["codex-app", null, { platform: "darwin" }],
      ["cursor-sdk", null, { platform: "darwin" }],
      ["claude", "/Applications/Claude.app/Contents/MacOS/claude", { platform: "darwin", realpathSync: idRealpath }],
      [
        "cursor",
        "/Applications/Cursor.app/Contents/Resources/app/bin/cursor-agent",
        { platform: "darwin", realpathSync: idRealpath },
      ],
      ["agy", "/Applications/Antigravity.app/Contents/MacOS/agy", { platform: "darwin", realpathSync: idRealpath }],
    ];
    for (const args of cases) {
      expect(detectInstallMethod(...args)).toEqual(appManaged);
    }
  });

  it("allows self-update for claude, opencode, codex-cli >= 0.126.0, agy, grok, and cursor on POSIX and Windows .exe", () => {
    const cases: Array<[Parameters<typeof detectInstallMethod>, "native" | "npm"]> = [
      [
        [
          "claude",
          "/Users/dev/.local/bin/claude",
          { platform: "darwin", realpathSync: () => "/Users/dev/.local/share/claude/versions/2.1.0" },
        ],
        "native",
      ],
      [
        [
          "claude",
          "/opt/homebrew/bin/claude",
          { platform: "darwin", realpathSync: () => "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js" },
        ],
        "npm",
      ],
      [["opencode", "/Users/dev/.opencode/bin/opencode", { platform: "linux", realpathSync: idRealpath }], "native"],
      [
        [
          "codex-cli",
          "/usr/local/bin/codex",
          {
            platform: "darwin",
            version: "codex-cli 0.126.0",
            realpathSync: () => "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
          },
        ],
        "npm",
      ],
      [["claude", "C:\\Users\\dev\\.local\\bin\\claude.exe", { platform: "win32", realpathSync: idRealpath }], "native"],
      [["agy", "/Users/dev/.local/bin/agy", { platform: "darwin", realpathSync: idRealpath }], "native"],
      [["cursor", "/Users/dev/.local/bin/cursor-agent", { platform: "darwin", realpathSync: idRealpath }], "native"],
      [
        [
          "grok",
          "/usr/local/bin/grok",
          { platform: "darwin", realpathSync: () => "/usr/local/lib/node_modules/@xai-official/grok/dist/cli.js" },
        ],
        "npm",
      ],
    ];
    for (const [args, method] of cases) {
      expect(detectInstallMethod(...args)).toEqual(supported(method, args[1]!));
    }
  });

  it("returns manual for brew, WinGet, older codex-cli, pi, project-local, WSL, and Windows shims", () => {
    const cases: Array<[Parameters<typeof detectInstallMethod>, ReturnType<typeof detectInstallMethod>]> = [
      [
        [
          "claude",
          "/opt/homebrew/bin/claude",
          { platform: "darwin", realpathSync: () => "/opt/homebrew/Caskroom/claude-code/2.1.0/claude" },
        ],
        manual("brew"),
      ],
      [
        [
          "codex-cli",
          "/opt/homebrew/bin/codex",
          { platform: "darwin", version: "0.130.0", realpathSync: () => "/opt/homebrew/Cellar/codex/0.130.0/bin/codex" },
        ],
        manual("brew"),
      ],
      [
        [
          "claude",
          "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\claude\\claude.exe",
          { platform: "win32", realpathSync: idRealpath },
        ],
        manual(),
      ],
      [
        [
          "codex-cli",
          "/usr/local/bin/codex",
          {
            platform: "darwin",
            version: "codex-cli 0.125.9",
            realpathSync: () => "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
          },
        ],
        manual("npm"),
      ],
      [["codex-cli", "/usr/local/bin/codex", { platform: "darwin", version: "0.126.0-alpha.1", realpathSync: idRealpath }], manual()],
      [["codex-cli", "/usr/local/bin/codex", { platform: "darwin", realpathSync: idRealpath }], manual()],
      [
        [
          "pi",
          "/usr/local/bin/pi",
          { platform: "darwin", realpathSync: () => "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js" },
        ],
        manual("npm"),
      ],
      [
        [
          "claude",
          "/Users/dev/proj/node_modules/.bin/claude",
          { platform: "darwin", realpathSync: () => "/Users/dev/proj/node_modules/@anthropic-ai/claude-code/cli.js" },
        ],
        manual(),
      ],
      [["claude", "/mnt/c/Users/dev/claude", { platform: "linux", realpathSync: idRealpath }], manual()],
      [
        [
          "codex-cli",
          "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
          { platform: "win32", version: "0.130.0", realpathSync: idRealpath },
        ],
        manual(),
      ],
      [
        [
          "claude",
          "/Users/dev/.local/bin/claude",
          {
            platform: "darwin",
            realpathSync: () => {
              throw new Error("ENOENT");
            },
          },
        ],
        manual(),
      ],
      [["claude", null, { platform: "darwin" }], manual()],
      [["qoder", "/usr/local/bin/qoder", { platform: "darwin", realpathSync: idRealpath }], manual()],
      [
        [
          "devin",
          "/opt/homebrew/bin/devin",
          { platform: "darwin", realpathSync: () => "/opt/homebrew/Caskroom/devin-cli/3000.17.27/devin" },
        ],
        manual("brew"),
      ],
      [["devin", "/Users/dev/.local/bin/devin", { platform: "darwin", realpathSync: idRealpath }], manual()],
      [["devin", "/Applications/Devin.app/Contents/MacOS/devin", { platform: "darwin", realpathSync: idRealpath }], appManaged],
    ];
    for (const [args, expected] of cases) {
      expect(detectInstallMethod(...args)).toEqual(expected);
    }
  });

  it("resolves agy fallback paths on Windows LOCALAPPDATA and POSIX ~/.local/bin", () => {
    const winEnv = { platform: "win32" as const, homeDir: "C:\\Users\\dev", env: { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" } };
    const posixEnv = { platform: "darwin" as const, homeDir: "/Users/dev", env: {} };
    const checkFallback = (
      runtime: Parameters<typeof detectRuntimeInstallInfo>[0],
      envOpts: typeof winEnv | typeof posixEnv,
      binPath: string,
      expected: ReturnType<typeof detectRuntimeInstallInfo>,
    ) => {
      expect(
        detectRuntimeInstallInfo(runtime, {
          ...envOpts,
          which: () => null,
          existsSync: (p) => p === binPath,
          realpathSync: idRealpath,
        }),
      ).toEqual(expected);
    };

    const winExe = "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe";
    const posixBin = "/Users/dev/.local/bin/agy";
    checkFallback("agy", winEnv, winExe, supported("native", winExe));
    checkFallback("agy", posixEnv, posixBin, supported("native", posixBin));
    checkFallback("devin", winEnv, "C:\\Users\\dev\\AppData\\Local\\devin\\cli\\devin.exe", manual());
    checkFallback("devin", posixEnv, "/Users/dev/.local/bin/devin", manual());
  });

  it("ignores host process.platform when an explicit platform option is supplied", () => {
    const spy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      expect(
        detectInstallMethod("claude", "/Users/dev/.local/bin/claude", {
          platform: "darwin",
          realpathSync: () => "/Users/dev/.local/share/claude/versions/2.1.0",
        }),
      ).toEqual(supported("native", "/Users/dev/.local/bin/claude"));
    } finally {
      spy.mockRestore();
    }
  });
});
