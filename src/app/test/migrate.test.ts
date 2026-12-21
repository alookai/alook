import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockExecFileSync = vi.fn();
vi.mock("child_process", () => ({ execFileSync: (...a: unknown[]) => mockExecFileSync(...a) }));
vi.mock("../src/lib/constants.js", () => ({ SELF_HOSTED_DIR: "/tmp/alook-test" }));
vi.mock("../src/lib/wrangler.js", () => ({
  wranglerProcess: (args: string[]) => ({ command: "/node", args: ["/wrangler.js", ...args] }),
}));

import { runMigrations, SELF_HOSTED_PLAN_SQL } from "../src/lib/migrate.js";

let logs: string[];
beforeEach(() => {
  vi.clearAllMocks();
  logs = [];
  vi.spyOn(console, "log").mockImplementation((m?: unknown) => { logs.push(String(m)); });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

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

  it("exits on migration failure", () => {
    mockExecFileSync.mockImplementation(() => { const e = new Error("fail") as Error & { stderr?: Buffer }; e.stderr = Buffer.from("D1 error"); throw e; });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    expect(() => runMigrations()).toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);
  });
});
