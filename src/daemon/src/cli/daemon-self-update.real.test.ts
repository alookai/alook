import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { commandShimShell, execPackageManagerSync } from "../test-package-manager.js";
import {
  cleanupDaemonTestBaseDir,
  createRealDaemonCleanupTracker,
  isTestPidAlive as alive,
} from "../test-utils/real-daemon-cleanup.js";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const machineId = "cm_self_update_real_123456";
const credential = "cmk_REAL_SELF_UPDATE_SECRET";
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-self-update-fixtures-"));
const fixtureNpmCache = path.join(fixtureRoot, "npm-cache");
const fixtureCleanups = new Set<Promise<void>>();
const cleanupTracker = createRealDaemonCleanupTracker();
let retainFixtures = false;
let oldTgz = "";
let newTgz = "";
const strippedNpmContextLauncher = path.join(fixtureRoot, "launch-without-npm-context.mjs");

interface ReadyObservation {
  socket: WebSocket;
  frame: { type: "ready"; daemonVersion: string };
}

interface ControlServer {
  serverUrl: string;
  wsUrl: string;
  ready: ReadyObservation[];
  close(): Promise<void>;
}

function packFixture(version: string): string {
  const dir = path.join(fixtureRoot, `fixture-${version}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(path.join(packageRoot, "dist"), path.join(dir, "dist"), { recursive: true });
  const sourcePackage = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "@alook/daemon",
    version,
    type: "module",
    main: "./dist/index.js",
    bin: { "alook-daemon": "dist/cli/index.js" },
    files: ["dist"],
    engines: sourcePackage.engines,
    dependencies: sourcePackage.dependencies,
  }, null, 2));
  const packed = JSON.parse(execFileSync("npm", [
    "pack",
    "--json",
    "--ignore-scripts",
    "--pack-destination",
    fixtureRoot,
  ], {
    cwd: dir,
    encoding: "utf8",
    shell: commandShimShell(),
  })) as Array<{ filename: string }>;
  return path.join(fixtureRoot, packed[0]!.filename);
}

function runNpmPackage(
  tgz: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  withoutNpmExecPath = false,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const packageCommand = withoutNpmExecPath
      ? [process.execPath, strippedNpmContextLauncher]
      : ["alook-daemon"];
    cleanupTracker.trackChild(execFile("npm", ["exec", "--yes", "--no-audit", `--package=${tgz}`, "--", ...packageCommand, ...args], {
      env: { ...process.env, npm_config_cache: fixtureNpmCache, ...env },
      maxBuffer: 10 * 1024 * 1024,
      shell: commandShimShell(),
    }, (error, stdout, stderr) => {
      if (error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code !== "number") {
        reject(error);
        return;
      }
      resolve({
        code: error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
          ? (error as unknown as { code: number }).code
          : 0,
        output: `${stdout}${stderr}`,
      });
    }));
  });
}

async function createControlServer(): Promise<ControlServer> {
  const ready: ReadyObservation[] = [];
  const sockets = new Set<WebSocket>();
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((request, response) => {
    response.statusCode = 200;
    response.setHeader("content-type", "application/json");
    if (request.url?.includes("/api/community/daemon/bots")) {
      response.end(JSON.stringify({ bots: [] }));
      return;
    }
    if (request.url?.includes("/api/community/daemon/wakes/resync")) {
      response.end(JSON.stringify({ attempted: 0 }));
      return;
    }
    response.end(JSON.stringify({}));
  });
  server.on("upgrade", (request, socket, head) => {
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  });
  wss.on("connection", (socket, request) => {
    expect(request.headers.authorization).toBe(`Bearer ${credential}`);
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as { type?: string; daemonVersion?: string };
      if (frame.type === "ready" && typeof frame.daemonVersion === "string") {
        ready.push({ socket, frame: frame as ReadyObservation["frame"] });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("control server did not bind");
  return {
    serverUrl: `http://127.0.0.1:${address.port}`,
    wsUrl: `ws://127.0.0.1:${address.port}/control`,
    ready,
    close: async () => {
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeBaseDir(control: ControlServer, latestPath: string): string {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-self-update-real-"));
  cleanupTracker.trackDir(baseDir);
  const daemons = path.join(baseDir, "daemons");
  const daemonDir = path.join(daemons, machineId);
  fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(daemons, `${machineId}.credential.json`),
    JSON.stringify({ credential, machineId }),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(daemonDir, "update-package-map.json"),
    JSON.stringify({ latest: latestPath, "9.9.0": oldTgz }),
    { mode: 0o600 },
  );
  fs.writeFileSync(path.join(baseDir, "control.json"), JSON.stringify(control), { mode: 0o600 });
  return baseDir;
}

function pidfile(baseDir: string): string {
  return path.join(baseDir, "daemons", machineId, "daemon.pid");
}

function daemonDir(baseDir: string): string {
  return path.dirname(pidfile(baseDir));
}

function readOwner(baseDir: string): { pid: number; machineId: string; startedAt: string; ownerToken: string } {
  const parsed = JSON.parse(fs.readFileSync(pidfile(baseDir), "utf8")) as {
    pid: number;
    machineId: string;
    startedAt: string;
    ownerToken: string;
  };
  cleanupTracker.recordPid(baseDir, parsed.pid);
  return parsed;
}

async function waitFor<T>(read: () => T | undefined | false, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("self-update condition timed out");
}

async function startOld(
  baseDir: string,
  control: ControlServer,
  withoutNpmExecPath = false,
): Promise<ReadyObservation> {
  const result = await runNpmPackage(oldTgz, [
    "daemon", "start",
    "--machine-key", credential,
    "--server-url", control.serverUrl,
    "--ws-url", control.wsUrl,
    "--base-dir", baseDir,
  ], { NODE_ENV: "test", npm_config_prefer_offline: "true" }, withoutNpmExecPath);
  expect(result.code).toBe(0);
  expect(result.output).toContain("started in background");
  return await waitFor(() => control.ready.find((entry) => entry.frame.daemonVersion === "9.9.0"));
}

async function terminateCurrent(baseDir: string): Promise<void> {
  await cleanupDaemonTestBaseDir(baseDir, {
    extraPids: cleanupTracker.pidsFor(baseDir),
    removeDir: false,
  });
}

function updateEvents(baseDir: string): string[] {
  const logPath = path.join(daemonDir(baseDir), "update.log");
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).flatMap((line) => {
    try {
      const parsed = JSON.parse(line) as { event?: string };
      return parsed.event ? [parsed.event] : [];
    } catch {
      return [];
    }
  });
}

async function waitForUpdateSettled(baseDir: string, timeoutMs = 45_000): Promise<void> {
  const intent = path.join(daemonDir(baseDir), "update-intent.json");
  const lock = path.join(daemonDir(baseDir), "daemon.replace.lock");
  try {
    await waitFor(() => !fs.existsSync(intent) && !fs.existsSync(lock), timeoutMs);
  } catch {
    throw new Error(JSON.stringify({
      error: "self-update helper did not settle",
      intentPresent: fs.existsSync(intent),
      replacementLockPresent: fs.existsSync(lock),
      events: updateEvents(baseDir),
      pidfilePresent: fs.existsSync(pidfile(baseDir)),
    }));
  }
}

beforeAll(() => {
  fs.writeFileSync(strippedNpmContextLauncher, [
    'import { spawnSync } from "node:child_process";',
    "const env = { ...process.env };",
    "delete env.npm_execpath;",
    'const executable = process.platform === "win32" ? "alook-daemon.cmd" : "alook-daemon";',
    'const result = spawnSync(executable, process.argv.slice(2), { env, stdio: "inherit", shell: process.platform === "win32" });',
    "if (result.error) throw result.error;",
    "process.exit(result.status ?? 1);",
    "",
  ].join("\n"), { mode: 0o600 });
  execPackageManagerSync(["run", "build"], { cwd: packageRoot, stdio: "pipe" });
  oldTgz = packFixture("9.9.0");
  newTgz = packFixture("9.9.1");
  fs.mkdirSync(fixtureNpmCache, { recursive: true });
  execFileSync("npm", [
    "exec",
    "--yes",
    "--no-audit",
    `--package=${oldTgz}`,
    "--",
    "alook-daemon",
    "--version",
  ], {
    env: { ...process.env, npm_config_cache: fixtureNpmCache },
    shell: commandShimShell(),
    stdio: "pipe",
  });
}, 120_000);

async function withFixture(
  latestPath: string,
  run: (baseDir: string, control: ControlServer) => Promise<void>,
): Promise<void> {
  const control = await createControlServer();
  let baseDir: string | undefined;
  let failure: unknown;
  try {
    baseDir = makeBaseDir(control, latestPath);
    await run(baseDir, control);
  } catch (error) {
    failure = error;
  } finally {
    const directory = baseDir;
    const cleanup = (async () => {
      let cleanupFailure: unknown;
      let helperSettled = false;
      if (directory) {
        try { await waitForUpdateSettled(directory); helperSettled = true; }
        catch (error) { cleanupFailure = error; retainFixtures = true; }
        try { await terminateCurrent(directory); } catch (error) { cleanupFailure ??= error; }
      }
      try { await control.close(); } catch (error) { cleanupFailure ??= error; }
      if (directory) {
        const owner = fs.existsSync(pidfile(directory)) ? readOwner(directory) : undefined;
        if (owner && alive(owner.pid)) {
          retainFixtures = true;
          cleanupFailure ??= new Error("self-update fixture daemon remained alive after cleanup");
        } else if (helperSettled) {
          cleanupTracker.untrackDir(directory);
          fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
      }
      if (cleanupFailure) throw cleanupFailure;
    })();
    fixtureCleanups.add(cleanup);
    try { await cleanup; } catch (error) { failure ??= error; }
    finally { fixtureCleanups.delete(cleanup); }
  }
  if (failure) throw failure;
}

afterEach(() => cleanupTracker.cleanupAll({ removeDirs: !retainFixtures }));

afterAll(async () => {
  await Promise.allSettled([...fixtureCleanups]);
  await cleanupTracker.cleanupAll({ removeDirs: !retainFixtures });
  if (!retainFixtures) fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe("daemon self-update real package/process handoff", () => {
  it("upgrades 9.9.0 to 9.9.1 with a new PID and the same local identity", async () => {
    await withFixture(newTgz, async (baseDir, control) => {
      const firstReady = await startOld(baseDir, control);
      const oldOwner = readOwner(baseDir);

      firstReady.socket.send(JSON.stringify({ type: "machine:update" }));

      const nextReady = await waitFor(() => control.ready.find((entry) => entry.frame.daemonVersion === "9.9.1"));
      expect(nextReady.frame.daemonVersion).toBe("9.9.1");
      const newOwner = await waitFor(() => {
        if (!fs.existsSync(pidfile(baseDir))) return false;
        const owner = readOwner(baseDir);
        return owner.pid !== oldOwner.pid ? owner : false;
      });
      expect(alive(oldOwner.pid)).toBe(false);
      cleanupTracker.untrackPid(baseDir, oldOwner.pid);
      expect(alive(newOwner.pid)).toBe(true);
      expect(newOwner.machineId).toBe(oldOwner.machineId);
      const record = JSON.parse(fs.readFileSync(path.join(baseDir, "daemons", `${machineId}.credential.json`), "utf8"));
      expect(record).toMatchObject({
        schemaVersion: 1,
        credential,
        machineId,
        serverUrl: control.serverUrl,
        wsUrl: control.wsUrl,
        daemonVersion: "9.9.1",
      });
      await waitFor(() => updateEvents(baseDir).includes("replacement_ready"));
      expect(updateEvents(baseDir)).toContain("replacement_ready");
      expect(fs.readFileSync(path.join(daemonDir(baseDir), "update.log"), "utf8")).not.toContain(credential);
    });
  }, 120_000);

  it("upgrades through PATH when the running daemon has no npm_execpath", async () => {
    await withFixture(newTgz, async (baseDir, control) => {
      const firstReady = await startOld(baseDir, control, true);
      const oldOwner = readOwner(baseDir);

      firstReady.socket.send(JSON.stringify({ type: "machine:update" }));

      const nextReady = await waitFor(() => control.ready.find((entry) => entry.frame.daemonVersion === "9.9.1"));
      const newOwner = await waitFor(() => {
        if (!fs.existsSync(pidfile(baseDir))) return false;
        const owner = readOwner(baseDir);
        return owner.pid !== oldOwner.pid ? owner : false;
      });
      expect(nextReady.frame.daemonVersion).toBe("9.9.1");
      expect(alive(oldOwner.pid)).toBe(false);
      cleanupTracker.untrackPid(baseDir, oldOwner.pid);
      expect(alive(newOwner.pid)).toBe(true);
      expect(newOwner.machineId).toBe(oldOwner.machineId);
      await waitFor(() => updateEvents(baseDir).includes("replacement_ready"));
      expect(updateEvents(baseDir)).toContain("replacement_ready");
    });
  }, 120_000);

  it("retries automatically after replacement_not_newer and upgrades once latest propagates to 9.9.1", async () => {
    await withFixture(oldTgz, async (baseDir, control) => {
      const firstReady = await startOld(baseDir, control);
      const oldOwner = readOwner(baseDir);

      firstReady.socket.send(JSON.stringify({ type: "machine:update" }));

      await waitFor(() => updateEvents(baseDir).includes("helper_retry_scheduled"));
      fs.writeFileSync(
        path.join(daemonDir(baseDir), "update-package-map.json"),
        JSON.stringify({ latest: newTgz, "9.9.0": oldTgz }),
        { mode: 0o600 },
      );

      const nextReady = await waitFor(() => control.ready.find((entry) => entry.frame.daemonVersion === "9.9.1"));
      expect(nextReady.frame.daemonVersion).toBe("9.9.1");
      const newOwner = await waitFor(() => {
        if (!fs.existsSync(pidfile(baseDir))) return false;
        const owner = readOwner(baseDir);
        return owner.pid !== oldOwner.pid ? owner : false;
      });
      expect(alive(oldOwner.pid)).toBe(false);
      expect(alive(newOwner.pid)).toBe(true);
      await waitFor(() => updateEvents(baseDir).includes("replacement_ready"));
      const events = updateEvents(baseDir);
      expect(events).toContain("replacement_not_newer");
      expect(events).toContain("helper_retry_scheduled");
      expect(events).toContain("replacement_ready");
    });
  }, 120_000);

  it("keeps the old PID and socket live when latest maps to a missing tgz", async () => {
    await withFixture(path.join(fixtureRoot, "missing-latest.tgz"), async (baseDir, control) => {
      const firstReady = await startOld(baseDir, control);
      const owner = readOwner(baseDir);

      firstReady.socket.send(JSON.stringify({ type: "machine:update" }));

      await waitFor(() => updateEvents(baseDir).includes("helper_spawn_requested"));
      await waitForUpdateSettled(baseDir);
      expect(readOwner(baseDir)).toEqual(owner);
      expect(alive(owner.pid)).toBe(true);
      expect(firstReady.socket.readyState).toBe(WebSocket.OPEN);
      expect(control.ready.filter((entry) => entry.frame.daemonVersion === "9.9.1")).toHaveLength(0);
    });
  }, 120_000);

  it("rolls back exactly once to 9.9.0 when the new daemon cannot start", async () => {
    await withFixture(newTgz, async (baseDir, control) => {
      const firstReady = await startOld(baseDir, control);
      const oldOwner = readOwner(baseDir);
      fs.writeFileSync(path.join(daemonDir(baseDir), "test-fail-start-9.9.1"), "1", { mode: 0o600 });

      firstReady.socket.send(JSON.stringify({ type: "machine:update" }));

      await waitFor(() => {
        const events = updateEvents(baseDir);
        if (events.includes("replacement_terminal_failure") || events.includes("replacement_aborted")) {
          throw new Error(`rollback failed early: ${JSON.stringify(events)}`);
        }
        return events.includes("rollback_ready");
      });
      const rollbackReady = await waitFor(() => control.ready.filter((entry) => entry.frame.daemonVersion === "9.9.0")[1]);
      expect(rollbackReady.frame.daemonVersion).toBe("9.9.0");
      const rollbackOwner = readOwner(baseDir);
      expect(rollbackOwner.pid).not.toBe(oldOwner.pid);
      expect(alive(oldOwner.pid)).toBe(false);
      cleanupTracker.untrackPid(baseDir, oldOwner.pid);
      expect(alive(rollbackOwner.pid)).toBe(true);
      expect(updateEvents(baseDir).filter((event) => event === "replacement_start_failed")).toHaveLength(1);
      expect(updateEvents(baseDir).filter((event) => event === "rollback_ready")).toHaveLength(1);
    });
  }, 120_000);

  it("bounds rollback to one attempt when both new start and rollback fail", async () => {
    await withFixture(newTgz, async (baseDir, control) => {
      const firstReady = await startOld(baseDir, control);
      const oldOwner = readOwner(baseDir);
      fs.writeFileSync(path.join(daemonDir(baseDir), "test-fail-start-9.9.1"), "1", { mode: 0o600 });
      fs.writeFileSync(path.join(daemonDir(baseDir), "test-fail-start-9.9.0"), "1", { mode: 0o600 });

      firstReady.socket.send(JSON.stringify({ type: "machine:update" }));

      await waitFor(() => updateEvents(baseDir).includes("replacement_terminal_failure"));
      await waitFor(() => !fs.existsSync(path.join(daemonDir(baseDir), "daemon.replace.lock")));
      expect(alive(oldOwner.pid)).toBe(false);
      cleanupTracker.untrackPid(baseDir, oldOwner.pid);
      expect(fs.existsSync(pidfile(baseDir))).toBe(false);
      expect(updateEvents(baseDir).filter((event) => event === "replacement_start_failed")).toHaveLength(1);
      expect(updateEvents(baseDir).filter((event) => event === "replacement_terminal_failure")).toHaveLength(1);
      expect(control.ready.filter((entry) => entry.frame.daemonVersion === "9.9.1")).toHaveLength(0);
      expect(new Set(control.ready.filter((entry) => entry.frame.daemonVersion === "9.9.0").map((entry) => entry.socket)).size).toBe(1);
    });
  }, 120_000);
});
