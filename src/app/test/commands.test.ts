import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  checkPorts: vi.fn(),
  ensureSecrets: vi.fn(),
  isInstalled: vi.fn(() => true),
  isRunning: vi.fn(() => false),
  patchWranglerConfigs: vi.fn(),
  prepareSelfHosted: vi.fn(),
  readSavedPorts: vi.fn<() => { web: number; api: number; emailWorker: number; wsDo: number; queueWorker: number } | null>(() => null),
  runEmbeddedDaemon: vi.fn(),
  startSavedDaemons: vi.fn<() => { started: string[]; failed: string[] }>(() => ({ started: [], failed: [] })),
  startServices: vi.fn(),
  stopSavedDaemons: vi.fn<() => { stopped: string[]; failed: string[] }>(() => ({ stopped: [], failed: [] })),
  stopServices: vi.fn(),
  waitForServer: vi.fn(),
  writeSavedPorts: vi.fn(),
}));

vi.mock("../src/lib/checks.js", () => ({ checkPorts: mocks.checkPorts }));
vi.mock("../src/lib/install.js", () => ({ isInstalled: mocks.isInstalled }));
vi.mock("../src/lib/secrets.js", () => ({
  ensureSecrets: mocks.ensureSecrets,
  readSavedPorts: mocks.readSavedPorts,
  writeSavedPorts: mocks.writeSavedPorts,
}));
vi.mock("../src/lib/wrangler-config.js", () => ({ patchWranglerConfigs: mocks.patchWranglerConfigs }));
vi.mock("../src/lib/prepare-self-hosted.js", () => ({ prepareSelfHosted: mocks.prepareSelfHosted }));
vi.mock("../src/lib/services.js", () => ({
  isRunning: mocks.isRunning,
  startServices: mocks.startServices,
  stopServices: mocks.stopServices,
}));
vi.mock("../src/lib/register.js", () => ({ waitForServer: mocks.waitForServer }));
vi.mock("../src/lib/daemon.js", () => ({
  runEmbeddedDaemon: mocks.runEmbeddedDaemon,
  startSavedDaemons: mocks.startSavedDaemons,
  stopSavedDaemons: mocks.stopSavedDaemons,
}));

import { daemonCommand } from "../src/commands/daemon.js";
import { startCommand } from "../src/commands/start.js";
import { stopCommand } from "../src/commands/stop.js";
import { updateCommand } from "../src/commands/update.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isInstalled.mockReturnValue(true);
  mocks.isRunning.mockReturnValue(false);
  mocks.readSavedPorts.mockReturnValue(null);
  mocks.runEmbeddedDaemon.mockReturnValue({ ok: true, stdout: "", stderr: "" });
  mocks.startSavedDaemons.mockReturnValue({ started: [], failed: [] });
  mocks.stopSavedDaemons.mockReturnValue({ stopped: [], failed: [] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("daemon command", () => {
  it.each([
    [["start", "--machine-key", "cmt_pair"], ["start", "--machine-key", "cmt_pair"]],
    [["stop", "cm_machine"], ["stop", "cm_machine"]],
    [["list", "--json"], ["list", "--json"]],
    [["status", "cm_machine"], ["status", "cm_machine"]],
  ])("delegates %j to the embedded daemon", async (cliArgs, daemonArgs) => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
      throw new Error(`exit:${code}`);
    }) as typeof process.exit);

    await expect(daemonCommand().parseAsync(cliArgs, { from: "user" })).rejects.toThrow("exit:0");
    expect(mocks.runEmbeddedDaemon).toHaveBeenCalledWith(daemonArgs);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits non-zero when the embedded daemon fails", async () => {
    mocks.runEmbeddedDaemon.mockReturnValue({ ok: false, stdout: "", stderr: "failed" });
    vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
      throw new Error(`exit:${code}`);
    }) as typeof process.exit);

    await expect(daemonCommand().parseAsync(["list"], { from: "user" })).rejects.toThrow("exit:1");
  });
});

describe("start command", () => {
  it("starts services, waits for web, and restarts saved daemons with all ports", async () => {
    mocks.startSavedDaemons.mockReturnValue({ started: [], failed: ["cm_failed"] });

    await startCommand().parseAsync([
      "--port-web", "15210",
      "--port-api", "15214",
      "--port-email", "15211",
      "--port-ws", "15212",
      "--port-wake", "15213",
    ], { from: "user" });

    const ports = { web: 15210, api: 15214, emailWorker: 15211, wsDo: 15212, queueWorker: 15213 };
    expect(mocks.checkPorts).toHaveBeenCalledWith(ports);
    expect(mocks.startServices).toHaveBeenCalledWith(ports, { foreground: false });
    expect(mocks.waitForServer).toHaveBeenCalledWith("http://localhost:15210");
    expect(mocks.startSavedDaemons).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledWith("Could not start daemon(s): cm_failed");
  });

  it("only restarts daemons when services are already running", async () => {
    mocks.isRunning.mockReturnValue(true);

    await startCommand().parseAsync([], { from: "user" });

    expect(mocks.checkPorts).not.toHaveBeenCalled();
    expect(mocks.startServices).not.toHaveBeenCalled();
    expect(mocks.waitForServer).not.toHaveBeenCalled();
    expect(mocks.startSavedDaemons).toHaveBeenCalledOnce();
  });

  it("reuses saved custom ports when no CLI port flags are passed and re-patches when overridden", async () => {
    const saved = { web: 16210, api: 16214, emailWorker: 16211, wsDo: 16212, queueWorker: 16213 };
    mocks.readSavedPorts.mockReturnValue(saved);

    await startCommand().parseAsync([], { from: "user" });
    expect(mocks.startServices).toHaveBeenCalledWith(saved, { foreground: false });
    expect(mocks.patchWranglerConfigs).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mocks.isInstalled.mockReturnValue(true);
    mocks.isRunning.mockReturnValue(false);
    mocks.readSavedPorts.mockReturnValue(saved);
    mocks.startSavedDaemons.mockReturnValue({ started: [], failed: [] });

    await startCommand().parseAsync(["--port-web", "17210"], { from: "user" });
    const updated = { ...saved, web: 17210 };
    expect(mocks.ensureSecrets).toHaveBeenCalledWith(17210);
    expect(mocks.patchWranglerConfigs).toHaveBeenCalledWith(updated);
    expect(mocks.writeSavedPorts).toHaveBeenCalledWith(updated);
    expect(mocks.startServices).toHaveBeenCalledWith(updated, { foreground: false });
  });
});

describe("update command", () => {
  it("stops daemons before services, preserves saved custom ports, waits for server, and restarts saved daemons", async () => {
    const saved = { web: 16210, api: 16214, emailWorker: 16211, wsDo: 16212, queueWorker: 16213 };
    mocks.readSavedPorts.mockReturnValue(saved);
    mocks.isRunning.mockReturnValue(true);
    mocks.stopSavedDaemons.mockReturnValue({ stopped: ["cm_ok"], failed: ["cm_stop_fail"] });
    mocks.startSavedDaemons.mockReturnValue({ started: ["cm_ok"], failed: ["cm_start_fail"] });

    await updateCommand().parseAsync([], { from: "user" });

    expect(mocks.stopSavedDaemons).toHaveBeenCalledOnce();
    expect(mocks.stopServices).toHaveBeenCalledOnce();
    expect(mocks.prepareSelfHosted).toHaveBeenCalledWith(saved, true);
    expect(mocks.startServices).toHaveBeenCalledWith(saved);
    expect(mocks.waitForServer).toHaveBeenCalledWith("http://localhost:16210");
    expect(mocks.startSavedDaemons).toHaveBeenCalledOnce();

    expect(mocks.stopSavedDaemons.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.stopServices.mock.invocationCallOrder[0],
    );
    expect(mocks.stopServices.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.prepareSelfHosted.mock.invocationCallOrder[0],
    );
    expect(mocks.prepareSelfHosted.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.startServices.mock.invocationCallOrder[0],
    );
    expect(mocks.startServices.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.waitForServer.mock.invocationCallOrder[0],
    );
    expect(mocks.waitForServer.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.startSavedDaemons.mock.invocationCallOrder[0],
    );
    expect(console.warn).toHaveBeenCalledWith("Could not stop daemon(s): cm_stop_fail");
    expect(console.warn).toHaveBeenCalledWith("Could not start daemon(s): cm_start_fail");
  });

  it("still stops running daemons and skips service restart when services were stopped", async () => {
    mocks.isRunning.mockReturnValue(false);

    await updateCommand().parseAsync([], { from: "user" });

    expect(mocks.stopSavedDaemons).toHaveBeenCalledOnce();
    expect(mocks.stopServices).not.toHaveBeenCalled();
    expect(mocks.prepareSelfHosted).toHaveBeenCalledOnce();
    expect(mocks.startServices).not.toHaveBeenCalled();
    expect(mocks.waitForServer).not.toHaveBeenCalled();
    expect(mocks.startSavedDaemons).not.toHaveBeenCalled();
  });
});

describe("stop command", () => {
  it("stops app-owned daemons and services and reports daemon failures", async () => {
    mocks.stopSavedDaemons.mockReturnValue({ stopped: [], failed: ["cm_failed"] });

    await stopCommand().parseAsync([], { from: "user" });

    expect(mocks.stopSavedDaemons).toHaveBeenCalledOnce();
    expect(mocks.stopServices).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledWith("Could not stop daemon(s): cm_failed");
  });
});
