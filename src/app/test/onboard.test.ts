import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertInstallationComplete: vi.fn(),
  checkNodeVersion: vi.fn(),
  checkPorts: vi.fn(),
  createInterface: vi.fn(),
  ensurePrivateDir: vi.fn(),
  ensureSecrets: vi.fn(),
  getMissingInstallFiles: vi.fn(() => ["queue-worker/wrangler.toml"]),
  installBundled: vi.fn(),
  isInstalled: vi.fn(() => false),
  isRunning: vi.fn(() => false),
  patchWranglerConfigs: vi.fn(),
  runMigrations: vi.fn(),
  spawn: vi.fn<() => { unref: ReturnType<typeof vi.fn>; on?: ReturnType<typeof vi.fn> }>(() => ({ unref: vi.fn() })),
  startServices: vi.fn(),
  waitForServer: vi.fn(),
  writeSavedPorts: vi.fn(),
}));

vi.mock("child_process", () => ({ execFileSync: vi.fn(), execSync: vi.fn(), spawn: mocks.spawn }));
vi.mock("readline", () => ({ createInterface: mocks.createInterface }));
vi.mock("../src/lib/checks.js", () => ({
  checkNodeVersion: mocks.checkNodeVersion,
  checkPorts: mocks.checkPorts,
}));
vi.mock("../src/lib/install.js", () => ({
  assertInstallationComplete: mocks.assertInstallationComplete,
  getMissingInstallFiles: mocks.getMissingInstallFiles,
  installBundled: mocks.installBundled,
  isInstalled: mocks.isInstalled,
}));
vi.mock("../src/lib/secrets.js", () => ({
  ensurePrivateDir: mocks.ensurePrivateDir,
  ensureSecrets: mocks.ensureSecrets,
  writeSavedPorts: mocks.writeSavedPorts,
}));
vi.mock("../src/lib/migrate.js", () => ({ runMigrations: mocks.runMigrations }));
vi.mock("../src/lib/services.js", () => ({
  isRunning: mocks.isRunning,
  startServices: mocks.startServices,
}));
vi.mock("../src/lib/register.js", () => ({ waitForServer: mocks.waitForServer }));
vi.mock("../src/lib/wrangler-config.js", () => ({ patchWranglerConfigs: mocks.patchWranglerConfigs }));
vi.mock("../src/lib/daemon.js", () => ({ pairAndStartDaemon: vi.fn() }));

import { copyToClipboard, onboardCommand } from "../src/commands/onboard.js";

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.ALOOK_PROJECT_ROOT;
  mocks.getMissingInstallFiles.mockReturnValue(["queue-worker/wrangler.toml"]);
  mocks.isInstalled.mockReturnValue(false);
  mocks.isRunning.mockReturnValue(false);
  mocks.createInterface.mockReturnValue({
    close: vi.fn(),
    question: vi.fn((_prompt: string, callback: () => void) => callback()),
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("onboard command installation repair", () => {
  it("repairs and verifies an incomplete installation before patching configs", async () => {
    await onboardCommand().parseAsync(["--skip-register"], { from: "user" });

    expect(mocks.installBundled).toHaveBeenCalledOnce();
    expect(mocks.assertInstallationComplete).toHaveBeenCalledOnce();
    expect(mocks.installBundled.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.assertInstallationComplete.mock.invocationCallOrder[0],
    );
    expect(mocks.assertInstallationComplete.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.patchWranglerConfigs.mock.invocationCallOrder[0],
    );
  });

  it("does not copy the bundle when the installation is complete", async () => {
    mocks.isInstalled.mockReturnValue(true);
    mocks.getMissingInstallFiles.mockReturnValue([]);

    await onboardCommand().parseAsync(["--skip-register"], { from: "user" });

    expect(mocks.installBundled).not.toHaveBeenCalled();
    expect(mocks.assertInstallationComplete).toHaveBeenCalledOnce();
    expect(mocks.patchWranglerConfigs).toHaveBeenCalledOnce();
  });

  it("copies email to clipboard via shell-free execFileSync stdin even with $(...) metacharacters (RedTeam P2-A)", () => {
    const email = "a$(touch /tmp/pwned)`id`;echo@example.com";
    const macRunner = vi.fn();
    expect(copyToClipboard(email, "darwin", macRunner as never)).toBe(true);
    expect(macRunner).toHaveBeenCalledWith("pbcopy", [], {
      input: email,
      stdio: ["pipe", "ignore", "ignore"],
      env: expect.any(Object),
    });

    const linuxRunner = vi.fn();
    expect(copyToClipboard(email, "linux", linuxRunner as never)).toBe(true);
    expect(linuxRunner).toHaveBeenCalledWith("xclip", ["-selection", "clipboard"], {
      input: email,
      stdio: ["pipe", "ignore", "ignore"],
      env: expect.any(Object),
    });

    const winRunner = vi.fn();
    expect(copyToClipboard(email, "win32", winRunner as never)).toBe(true);
    expect(winRunner).toHaveBeenCalledWith("clip", [], {
      input: email,
      stdio: ["pipe", "ignore", "ignore"],
      env: expect.any(Object),
    });
  });

  it("skips browser prompt on headless Linux and swallows async spawn errors when opening", async () => {
    mocks.isInstalled.mockReturnValue(true);
    mocks.getMissingInstallFiles.mockReturnValue([]);

    const origTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.stubEnv("DISPLAY", "");
    vi.stubEnv("WAYLAND_DISPLAY", "");
    try {
      await onboardCommand().parseAsync(["--skip-register"], { from: "user" });
      expect(mocks.createInterface).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();

      vi.stubEnv("DISPLAY", ":0");
      const handlers: Record<string, (...args: unknown[]) => void> = {};
      mocks.spawn.mockReturnValueOnce({
        on: vi.fn((event: string, fn: (...args: unknown[]) => void) => { handlers[event] = fn; }),
        unref: vi.fn(),
      });
      await onboardCommand().parseAsync(["--skip-register"], { from: "user" });
      expect(mocks.spawn).toHaveBeenCalledWith("xdg-open", expect.any(Array), expect.any(Object));
      expect(typeof handlers.error).toBe("function");
      expect(() => handlers.error?.(Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" }))).not.toThrow();
    } finally {
      vi.unstubAllEnvs();
      if (origTty) Object.defineProperty(process.stdin, "isTTY", origTty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });
});
