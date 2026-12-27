import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import { mkdirSync, existsSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const testDir = join(tmpdir(), `alook-test-services-${process.pid}`);
const childMocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  spawn: vi.fn(),
  wranglerProcess: vi.fn((args: string[]) => ({ command: "wrangler", args })),
}));

vi.mock("child_process", () => ({
  execFileSync: childMocks.execFileSync,
  spawn: childMocks.spawn,
}));

vi.mock("../src/lib/wrangler.js", () => ({
  wranglerProcess: childMocks.wranglerProcess,
}));

vi.mock("../src/lib/constants.js", () => ({
  SELF_HOSTED_DIR: testDir,
  PID_FILE: join(testDir, ".pids.json"),
  DEFAULT_PORTS: { web: 3000, api: 8791, emailWorker: 8787, wsDo: 8789, queueWorker: 8790 },
  WEB_URL: (port: number) => `http://localhost:${port}`,
}));

describe("services", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalProjectRoot = process.env.ALOOK_PROJECT_ROOT;

  function fakeChild(pid?: number) {
    return {
      pid,
      stderr: { on: vi.fn() },
      stdout: { on: vi.fn() },
      unref: vi.fn(),
    };
  }

  function mockChildren(pids: Array<number | undefined> = [101, 102, 103, 104, 105]) {
    const children = pids.map(fakeChild);
    childMocks.spawn.mockImplementation(() => children.shift()!);
    return children;
  }

  function expectTerminatedPids(pids: number[], platform: "linux" | "win32") {
    if (platform === "win32") {
      expect(process.kill).not.toHaveBeenCalled();
      expect(childMocks.execFileSync).toHaveBeenCalledTimes(pids.length);
      for (const [index, pid] of pids.entries()) {
        expect(childMocks.execFileSync).toHaveBeenNthCalledWith(
          index + 1,
          "taskkill",
          ["/F", "/T", "/PID", String(pid)],
          expect.objectContaining({ stdio: "ignore", env: expect.any(Object) }),
        );
      }
      return;
    }

    expect(childMocks.execFileSync).not.toHaveBeenCalled();
    expect(process.kill).toHaveBeenCalledTimes(pids.length);
    for (const [index, pid] of pids.entries()) {
      expect(process.kill).toHaveBeenNthCalledWith(index + 1, -pid, "SIGTERM");
    }
  }

  // Windows CI can spend >15s on the cold Vitest transform of services.ts
  // (pulls @alook/shared). Warm the graph once so per-test dynamic imports
  // hit the transform cache instead of timing out.
  beforeAll(async () => {
    await import("../src/lib/pid.js");
    await import("../src/lib/services.js");
    vi.resetModules();
  }, 60_000);

  beforeEach(() => {
    mkdirSync(testDir, { recursive: true });
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalProjectRoot === undefined) delete process.env.ALOOK_PROJECT_ROOT;
    else process.env.ALOOK_PROJECT_ROOT = originalProjectRoot;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  describe("isRunning", () => {
    it("returns false when no pid file exists", async () => {
      const { isRunning } = await import("../src/lib/services.js");
      expect(isRunning()).toBe(false);
    });

    it("returns false when all pids are dead", async () => {
      const { writePids } = await import("../src/lib/pid.js");
      writePids({ web: 999999, emailWorker: 999998, wsDo: 999997 });
      const { isRunning } = await import("../src/lib/services.js");
      expect(isRunning()).toBe(false);
    });

    it("returns true when any service pid is alive", async () => {
      const { writePids } = await import("../src/lib/pid.js");
      // Use current process pid as a live process
      writePids({ web: 999999, emailWorker: process.pid, wsDo: 999997 });
      const { isRunning } = await import("../src/lib/services.js");
      expect(isRunning()).toBe(true);
    });

    it("returns true when only web is alive (backward compat)", async () => {
      const { writePids } = await import("../src/lib/pid.js");
      writePids({ web: process.pid, emailWorker: 999998, wsDo: 999997 });
      const { isRunning } = await import("../src/lib/services.js");
      expect(isRunning()).toBe(true);
    });
  });

  describe("stopServices", () => {
    it("clears pid file even when no services are running", async () => {
      const { writePids } = await import("../src/lib/pid.js");
      const { stopServices } = await import("../src/lib/services.js");
      const { PID_FILE } = await import("../src/lib/constants.js");

      writePids({ web: 999999 });
      expect(existsSync(PID_FILE)).toBe(true);

      stopServices();
      expect(existsSync(PID_FILE)).toBe(false);
    });

    it("ignores invalid pids (-1, 0, 1) in .pids.json without invoking process.kill", async () => {
      const { writeFileSync } = await import("fs");
      const { PID_FILE } = await import("../src/lib/constants.js");
      const { stopServices } = await import("../src/lib/services.js");
      writeFileSync(PID_FILE, JSON.stringify({ web: -1, api: 0, wsDo: 1 }));
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      try {
        stopServices();
        expect(killSpy).not.toHaveBeenCalled();
        expect(childMocks.execFileSync).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
      }
    });
  });

  describe("startServices", () => {
    it("early-returns without spawning when a service pid is already alive", async () => {
      const { writePids } = await import("../src/lib/pid.js");
      const { startServices } = await import("../src/lib/services.js");

      // current process pid is guaranteed alive → the anyAlive guard short-circuits
      writePids({ web: process.pid });
      const logs: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((m?: unknown) => { logs.push(String(m)); });

      await startServices({ web: 3000, api: 8791, emailWorker: 8787, wsDo: 8789, queueWorker: 8790 });
      expect(logs.join("\n")).toContain("already running");
      spy.mockRestore();
    });

    it("spawns all five development services from the project tree", async () => {
      process.env.NODE_ENV = "development";
      process.env.ALOOK_PROJECT_ROOT = "/test/project";
      vi.resetModules();
      mockChildren();
      vi.spyOn(console, "log").mockImplementation(() => {});
      const { startServices } = await import("../src/lib/services.js");

      await startServices(
        { web: 3000, api: 8791, emailWorker: 8787, wsDo: 8789, queueWorker: 8790 },
        { waitForPort: vi.fn(async () => {}) },
      );

      expect(childMocks.spawn).toHaveBeenCalledTimes(5);
      expect(childMocks.spawn).toHaveBeenNthCalledWith(
        4,
        "npx",
        expect.arrayContaining(["wrangler", "dev", "--port", "8790"]),
        expect.objectContaining({
          cwd: join("/test/project", "src", "queue-worker"),
          detached: true,
          env: expect.objectContaining({ NODE_ENV: "development" }),
          stdio: ["ignore", expect.any(Number), expect.any(Number)],
        }),
      );
    });

    it("staggers shared-state Workers in dependency order (api -> ws-do -> queue-worker -> web) while spawning email-worker without waiting", async () => {
      process.env.NODE_ENV = "production";
      delete process.env.ALOOK_PROJECT_ROOT;
      vi.resetModules();
      const events: string[] = [];
      let nextPid = 200;
      childMocks.spawn.mockImplementation((_cmd: string, _args: string[], opts: { cwd: string }) => {
        const name = opts.cwd.split(/[\\/]/).at(-1)!;
        events.push(`spawn:${name}`);
        return fakeChild(++nextPid);
      });
      const waitForPort = vi.fn(async (port: number) => {
        events.push(`wait:${port}`);
      });
      vi.spyOn(console, "log").mockImplementation(() => {});
      const { startServices } = await import("../src/lib/services.js");

      await startServices(
        { web: 15210, api: 15214, emailWorker: 15211, wsDo: 15212, queueWorker: 15213 },
        { waitForPort },
      );

      expect(events).toEqual([
        "spawn:email-worker",
        "spawn:api",
        "wait:15214",
        "spawn:ws-do",
        "wait:15212",
        "spawn:queue-worker",
        "wait:15213",
        "spawn:web",
      ]);
      expect(waitForPort).toHaveBeenCalledTimes(3);
    });

    it("spawns all five packaged services from generated Wrangler commands", async () => {
      const secrets = ["ALOOK_MACHINE_KEY", "alook_machine_key", "ALOOK_ACCESS_CODE", "ALOOK_PROXY_TOKEN_FILE", "ALOOK_LOCAL_BRIDGE_TOKEN_PATH", "npm_config_package"];
      for (const key of secrets) vi.stubEnv(key, `secret_${key}`);
      process.env.NODE_ENV = "production";
      delete process.env.ALOOK_PROJECT_ROOT;
      vi.resetModules();
      mockChildren();
      vi.spyOn(console, "log").mockImplementation(() => {});
      const { startServices } = await import("../src/lib/services.js");

      await startServices(
        { web: 3000, api: 8791, emailWorker: 8787, wsDo: 8789, queueWorker: 8790 },
        { waitForPort: vi.fn(async () => {}) },
      );

      expect(childMocks.wranglerProcess).toHaveBeenCalledTimes(5);
      expect(childMocks.wranglerProcess).toHaveBeenNthCalledWith(
        4,
        expect.arrayContaining(["dev", "--port", "8790"]),
      );
      for (const call of childMocks.wranglerProcess.mock.calls) {
        expect(call[0]).not.toContain("--inspector-port");
      }
      expect(childMocks.wranglerProcess).toHaveBeenNthCalledWith(
        1,
        expect.arrayContaining(["--persist-to", join(testDir, "email-worker", ".wrangler", "state")]),
      );
      expect(childMocks.wranglerProcess).toHaveBeenNthCalledWith(
        2,
        expect.arrayContaining(["--persist-to", join(testDir, "web", ".wrangler", "state")]),
      );
      expect(childMocks.spawn).toHaveBeenNthCalledWith(
        4,
        "wrangler",
        expect.arrayContaining(["dev", "--port", "8790"]),
        expect.objectContaining({
          cwd: join(testDir, "queue-worker"),
          detached: true,
          env: expect.objectContaining({ NODE_ENV: "development" }),
          stdio: ["ignore", expect.any(Number), expect.any(Number)],
        }),
      );
      for (const call of childMocks.spawn.mock.calls) {
        const env = (call[2] as { env?: NodeJS.ProcessEnv }).env;
        expect(env?.WRANGLER_REGISTRY_PATH).toBe(join(testDir, ".wrangler-registry"));
        for (const key of secrets) expect(env).not.toHaveProperty(key);
      }
    });

    it.each(["linux", "win32"] as const)(
      "terminates already-started children when one service has no pid on %s",
      async (platform) => {
        vi.spyOn(process, "platform", "get").mockReturnValue(platform);
        process.env.NODE_ENV = "production";
        vi.resetModules();
        mockChildren([101, undefined, 103, 104, 105]);
        vi.spyOn(process, "kill").mockImplementation(() => true);
        const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
          throw new Error(`exit:${code}`);
        }) as never);
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        const { startServices } = await import("../src/lib/services.js");

        await expect(startServices({
          web: 3000,
          api: 8791,
          emailWorker: 8787,
          wsDo: 8789,
          queueWorker: 8790,
        })).rejects.toThrow("exit:1");
        expect(childMocks.spawn).toHaveBeenCalledTimes(5);
        expectTerminatedPids([101, 103, 104, 105], platform);
        expect(exit).toHaveBeenCalledOnce();
        expect(exit).toHaveBeenCalledWith(1);
      },
    );

    it("captures async process.nextTick spawn errors with service name, command, cwd, and cleans up listeners", async () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      process.env.NODE_ENV = "production";
      vi.resetModules();

      const failedChild = Object.assign(new EventEmitter(), {
        pid: undefined,
        stderr: { on: vi.fn() },
        stdout: { on: vi.fn() },
        unref: vi.fn(),
      });
      const children = [fakeChild(101), failedChild, fakeChild(103), fakeChild(104), fakeChild(105)];
      childMocks.spawn.mockImplementation(() => {
        const next = children.shift()!;
        if (next === failedChild) {
          process.nextTick(() => {
            failedChild.emit("error", Object.assign(new Error("spawn wrangler ENOENT"), { code: "ENOENT" }));
          });
        }
        return next;
      });

      vi.spyOn(process, "kill").mockImplementation(() => true);
      const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
        throw new Error(`exit:${code}`);
      }) as never);
      vi.spyOn(console, "log").mockImplementation(() => {});
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((m?: unknown) => { errors.push(String(m)); });
      const { startServices } = await import("../src/lib/services.js");

      await expect(startServices({
        web: 3000,
        api: 8791,
        emailWorker: 8787,
        wsDo: 8789,
        queueWorker: 8790,
      })).rejects.toThrow("exit:1");

      const output = errors.join("\n");
      expect(output).toContain("Error: failed to start one or more services.");
      expect(output).toContain("API");
      expect(output).toContain("wrangler dev --local --port 8791");
      expect(output).toContain(`cwd=${join(testDir, "api")}`);
      expect(output).toContain("spawn wrangler ENOENT");
      expect(failedChild.listenerCount("error")).toBe(0);
      expect(failedChild.listenerCount("spawn")).toBe(0);
      expectTerminatedPids([101, 103, 104, 105], "linux");
      expect(exit).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledWith(1);
    });

    it("falls back to 'process did not start' and cleans up listeners when a failed child emits no event", async () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      process.env.NODE_ENV = "production";
      vi.resetModules();

      const silentChild = Object.assign(new EventEmitter(), {
        pid: undefined,
        stderr: { on: vi.fn() },
        stdout: { on: vi.fn() },
        unref: vi.fn(),
      });
      const children = [fakeChild(101), silentChild, fakeChild(103), fakeChild(104), fakeChild(105)];
      childMocks.spawn.mockImplementation(() => children.shift()!);

      vi.spyOn(process, "kill").mockImplementation(() => true);
      const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
        throw new Error(`exit:${code}`);
      }) as never);
      vi.spyOn(console, "log").mockImplementation(() => {});
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((m?: unknown) => { errors.push(String(m)); });
      const { startServices } = await import("../src/lib/services.js");

      await expect(startServices({
        web: 3000,
        api: 8791,
        emailWorker: 8787,
        wsDo: 8789,
        queueWorker: 8790,
      })).rejects.toThrow("exit:1");

      const output = errors.join("\n");
      expect(output).toContain("API");
      expect(output).toContain("wrangler dev --local --port 8791");
      expect(output).toContain(`cwd=${join(testDir, "api")}`);
      expect(output).toContain("process did not start");
      expect(silentChild.listenerCount("error")).toBe(0);
      expect(silentChild.listenerCount("spawn")).toBe(0);
      expectTerminatedPids([101, 103, 104, 105], "linux");
      expect(exit).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledWith(1);
    });

    it.each(["linux", "win32"] as const)(
      "cleans up every foreground child on SIGINT exactly once on %s",
      async (platform) => {
        vi.spyOn(process, "platform", "get").mockReturnValue(platform);
        process.env.NODE_ENV = "development";
        process.env.ALOOK_PROJECT_ROOT = "/test/project";
        vi.resetModules();
        mockChildren();
        vi.spyOn(process, "kill").mockImplementation(() => true);
        const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
          throw new Error(`exit:${code}`);
        }) as never);
        const handlers = new Map<string, () => void>();
        vi.spyOn(process, "on").mockImplementation(((event: string, handler: () => void) => {
          handlers.set(event, handler);
          return process;
        }) as never);
        vi.spyOn(console, "log").mockImplementation(() => {});
        const { startServices } = await import("../src/lib/services.js");

        vi.stubEnv("ALOOK_MACHINE_KEY", "cmk_fg_secret");
        vi.stubEnv("ALOOK_PROXY_TOKEN_FILE", "/tmp/fg-voucher");
        await startServices(
          { web: 3000, api: 8791, emailWorker: 8787, wsDo: 8789, queueWorker: 8790 },
          { foreground: true },
        );
        for (const call of childMocks.spawn.mock.calls) {
          const env = (call[2] as { env?: NodeJS.ProcessEnv }).env;
          expect(env).not.toHaveProperty("ALOOK_MACHINE_KEY");
          expect(env).not.toHaveProperty("ALOOK_PROXY_TOKEN_FILE");
        }
        const { PID_FILE } = await import("../src/lib/constants.js");
        expect(existsSync(PID_FILE)).toBe(true);
        expect(() => handlers.get("SIGINT")!()).toThrow("exit:0");
        expect(handlers.get("SIGINT")!()).toBeUndefined();

        expect(childMocks.spawn).toHaveBeenCalledTimes(5);
        expectTerminatedPids([101, 102, 103, 104, 105], platform);
        expect(existsSync(PID_FILE)).toBe(false);
        expect(exit).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenCalledWith(0);
      },
    );
  });
});
