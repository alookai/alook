import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const testSelfHostedDir = await vi.hoisted(async () => {
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  return join(tmpdir(), `alook-migrate-test-${process.pid}`);
});
const mockExecFileSync = vi.fn();
vi.mock("child_process", () => ({ execFileSync: (...a: unknown[]) => mockExecFileSync(...a) }));
vi.mock("../src/lib/constants.js", () => ({ SELF_HOSTED_DIR: testSelfHostedDir }));
vi.mock("../src/lib/wrangler.js", () => ({
  wranglerProcess: (args: string[]) => ({ command: "/node", args: ["/wrangler.js", ...args] }),
}));

import { runMigrations, SELF_HOSTED_PLAN_SQL } from "../src/lib/migrate.js";
import { ensurePrivateDir } from "../src/lib/secrets.js";

let logs: string[];
let errors: string[];
beforeEach(() => {
  vi.clearAllMocks();
  rmSync(testSelfHostedDir, { recursive: true, force: true });
  mkdirSync(testSelfHostedDir, { recursive: true, mode: 0o700 });
  logs = [];
  errors = [];
  vi.spyOn(console, "log").mockImplementation((m?: unknown) => {
    logs.push(String(m));
  });
  vi.spyOn(console, "error").mockImplementation((m?: unknown) => {
    errors.push(String(m));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(testSelfHostedDir, { recursive: true, force: true });
});

describe("runMigrations", () => {
  it("sums applied command counts from wrangler output and seeds the self_hosted default plan", () => {
    mockExecFileSync.mockReturnValue(Buffer.from("3 commands executed successfully\n5 commands executed successfully"));
    runMigrations();
    expect(logs.join("\n")).toContain("8 migration commands applied");
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
    expect(mockExecFileSync).toHaveBeenNthCalledWith(1, "/node", expect.arrayContaining(["d1", "migrations", "apply", "alook-app"]), expect.objectContaining({
      maxBuffer: 32 * 1024 * 1024,
    }));
    expect(mockExecFileSync).toHaveBeenNthCalledWith(2, "/node", expect.arrayContaining([
      "d1",
      "execute",
      "alook-app",
      "--local",
      "--command",
      SELF_HOSTED_PLAN_SQL,
    ]), expect.objectContaining({
      maxBuffer: 32 * 1024 * 1024,
    }));
    expect(SELF_HOSTED_PLAN_SQL).toContain("'self_hosted'");
    expect(SELF_HOSTED_PLAN_SQL).toContain("'bots.max', '1000'");
    expect(SELF_HOSTED_PLAN_SQL).toContain("'machines.max', '100'");
    expect(SELF_HOSTED_PLAN_SQL).toContain("'pages.max', '1000'");
    // Upgrades both 'free' and legacy pre-0098 'house' user plans to 'self_hosted'
    expect(SELF_HOSTED_PLAN_SQL).toContain("WHERE plan_id != 'self_hosted'");
    expect(SELF_HOSTED_PLAN_SQL).not.toContain("WHERE plan_id = 'free'");
  });

  it("reports up-to-date when there is nothing to apply", () => {
    mockExecFileSync.mockReturnValue(Buffer.from("No migrations to apply"));
    runMigrations();
    expect(logs.join("\n")).toContain("Already up to date");
  });

  it("falls back to a generic 'complete' message for unrecognized output", () => {
    mockExecFileSync.mockReturnValue(Buffer.from("some other output"));
    runMigrations();
    expect(logs.join("\n")).toContain("Migrations complete");
  });

  it("creates private 0700 .wrangler and .wrangler/state dirs under umask 0002 before invoking Wrangler", () => {
    if (process.platform === "win32") return;
    const wranglerDir = join(testSelfHostedDir, "web", ".wrangler");
    const persistDir = join(wranglerDir, "state");
    let preWranglerWranglerMode = 0;
    let preWranglerStateMode = 0;
    mockExecFileSync.mockImplementation(() => {
      if (preWranglerStateMode === 0) {
        expect(existsSync(wranglerDir)).toBe(true);
        expect(existsSync(persistDir)).toBe(true);
        preWranglerWranglerMode = statSync(wranglerDir).mode & 0o777;
        preWranglerStateMode = statSync(persistDir).mode & 0o777;
      }
      return Buffer.from("No migrations to apply");
    });

    const previousUmask = process.umask(0o002);
    try {
      runMigrations();
      expect(preWranglerWranglerMode).toBe(0o700);
      expect(preWranglerStateMode).toBe(0o700);
      expect(() => ensurePrivateDir(wranglerDir)).not.toThrow();
      expect(() => ensurePrivateDir(persistDir)).not.toThrow();
    } finally {
      process.umask(previousUmask);
    }
  });

  it("exits on migration failure", () => {
    mockExecFileSync.mockImplementation(() => {
      const e = new Error("fail") as Error & { stderr?: Buffer };
      e.stderr = Buffer.from("D1 error");
      throw e;
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    expect(() => runMigrations()).toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors.join("\n")).not.toContain("vc_redist.x64.exe");
  });

  it("prints the x64 VC++ Redistributable hint on Windows when Wrangler fails with write EOF", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    mockExecFileSync.mockImplementation(() => {
      const e = new Error("Command failed") as Error & { stderr?: Buffer };
      e.stderr = Buffer.from("Error: write EOF");
      throw e;
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);

    expect(() => runMigrations()).toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors.join("\n")).toContain("https://aka.ms/vs/17/release/vc_redist.x64.exe");
  });

  it("does not print the Windows VC++ hint for write EOF on non-Windows platforms", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    mockExecFileSync.mockImplementation(() => {
      const e = new Error("Command failed") as Error & { stderr?: Buffer };
      e.stderr = Buffer.from("Error: write EOF");
      throw e;
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);

    expect(() => runMigrations()).toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors.join("\n")).not.toContain("vc_redist.x64.exe");
  });
});
