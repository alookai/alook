import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { buildManagedSlot } from "../scripts/build-managed-slot.mjs";
import { runManagedSlotSmoke } from "../scripts/smoke-managed-slot.mjs";
import { ALOOK_INSTALL_SOURCE_ENV } from "./cli/daemon-install-source.js";
import {
  daemonDirById,
  pidfilePathById,
  readDaemonLaunchRecord,
  readPidFile,
} from "./cli/daemon-state.js";
import { writePrivateJsonAtomic } from "./cli/private-json-file.js";
import {
  cleanupDaemonTestBaseDir,
  createRealDaemonCleanupTracker,
  isTestPidAlive,
} from "./test-utils/real-daemon-cleanup.js";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const packageVersion = (JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
  version: string;
}).version;
const cleanupTracker = createRealDaemonCleanupTracker();
const tempDirs: string[] = [];
const activeServers: Array<() => Promise<void>> = [];
const activeBaseDirs: string[] = [];

afterEach(async () => {
  await cleanupTracker.cleanupAll();
  for (const baseDir of activeBaseDirs.splice(0)) {
    await cleanupDaemonTestBaseDir(baseDir);
  }
  await Promise.all(activeServers.splice(0).map((close) => close()));
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runNodeCli(
  cliPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    cleanupTracker.trackChild(
      execFile(
        process.execPath,
        [cliPath, ...args],
        {
          env,
          maxBuffer: 10 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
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
        },
      ),
    );
  });
}

async function createMockControlServer(machineId: string, credential: string) {
  const readyVersions: string[] = [];
  const sockets = new Set<WebSocket>();
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((req, res) => {
    if (req.url === "/api/community/daemon/identity" && req.headers.authorization === `Bearer ${credential}`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ machineId, ownerUserId: "usr_managed_slot_test" }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.on("message", (raw) => {
        try {
          const frame = JSON.parse(String(raw)) as {
            type?: string;
            daemonVersion?: string;
          };
          if (frame.type === "ready" && typeof frame.daemonVersion === "string") {
            readyVersions.push(frame.daemonVersion);
          }
        } catch {
          // ignore non-json test frames
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock control server did not bind");
  const close = async () => {
    for (const ws of sockets) ws.terminate();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  activeServers.push(close);
  return {
    serverUrl: `http://127.0.0.1:${address.port}`,
    wsUrl: `ws://127.0.0.1:${address.port}/ws/daemon`,
    readyVersions,
  };
}

async function waitFor<T>(check: () => T | null | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val !== null && val !== undefined) return val;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for condition");
}

describe("managed ESM slot tarball & zero-npm no-replace guard", () => {
  it("packs universal zero-node_modules tarball and passes full external smoke outside repo", { timeout: 120_000 }, () => {
    const outDir = makeTempDir("alook-managed-pack-out-");
    const outPath = path.join(outDir, `alook-daemon-${packageVersion}.tar.gz`);
    const built = buildManagedSlot({ outPath });
    expect(built.version).toBe(packageVersion);
    expect(built.fileCount).toBeGreaterThan(10);
    expect(built.fileCount).toBeLessThanOrEqual(128);
    expect(built.sizeBytes).toBeLessThan(12 * 1024 * 1024);

    const smoke = runManagedSlotSmoke({
      tarball: outPath,
      expectedVersion: packageVersion,
    });
    expect(smoke.ok).toBe(true);
    expect(smoke.probe.pngBytes).toBeGreaterThan(0);
    expect(smoke.probe.jpegBytes).toBeGreaterThan(0);
    expect(smoke.probe.webpBytes).toBeGreaterThan(0);
  });

  it("starts packed managed-slot daemon with npm stripped from PATH and handles same-version daemon replace cleanly without npm", { timeout: 120_000 }, async () => {
    const workRoot = makeTempDir("alook-managed-guard-test-");
    const slotDir = path.join(workRoot, "slot");
    const baseDir = path.join(workRoot, "daemon-data");
    activeBaseDirs.push(baseDir);
    const emptyBinDir = path.join(workRoot, "empty-bin");
    fs.mkdirSync(slotDir, { recursive: true });
    fs.mkdirSync(emptyBinDir, { recursive: true });

    const v1 = "0.1.990";
    const tar1 = buildManagedSlot({ version: v1, outPath: path.join(workRoot, `alook-daemon-${v1}.tar.gz`) });
    execFileSync("tar", ["-xzf", tar1.outPath, "-C", slotDir], { stdio: "pipe" });
    const cliEntryPath = path.join(slotDir, "dist", "cli", "index.js");

    const machineId = "cm_managed_guard_123456";
    const credential = "cmk_MANAGED_GUARD_TEST_SECRET";
    const server = await createMockControlServer(machineId, credential);

    const zeroNpmEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "test",
      PATH: emptyBinDir,
      ALOOK_DATA_DIR: baseDir,
      [ALOOK_INSTALL_SOURCE_ENV]: "managed-slot",
    };

    const startRes = await runNodeCli(
      cliEntryPath,
      [
        "daemon",
        "start",
        "--machine-key",
        credential,
        "--server-url",
        server.serverUrl,
        "--ws-url",
        server.wsUrl,
        "--base-dir",
        baseDir,
        "--install-source",
        "managed-slot",
      ],
      zeroNpmEnv,
    );
    expect(startRes.code, startRes.output).toBe(0);
    await waitFor(() => (server.readyVersions.includes(v1) ? true : null));

    const pid1 = readPidFile(pidfilePathById(baseDir, machineId));
    expect(pid1?.pid && isTestPidAlive(pid1.pid)).toBe(true);
    const launch1 = readDaemonLaunchRecord(baseDir, machineId);
    expect(launch1.installSource).toBe("managed-slot");

    const req1 = "req_managed_guard_0001";
    writePrivateJsonAtomic(path.join(daemonDirById(baseDir, machineId), "update-intent.json"), {
      schemaVersion: 1,
      requestId: req1,
      pid: pid1!.pid,
      machineId,
      startedAt: pid1!.startedAt,
      ownerToken: pid1!.ownerToken,
    });

    const replaceRes = await runNodeCli(
      cliEntryPath,
      ["daemon", "replace", "--id", machineId, "--base-dir", baseDir, "--request-id", req1],
      zeroNpmEnv,
    );
    expect(replaceRes.code, replaceRes.output).toBe(0);
    const updateLog = fs.readFileSync(path.join(daemonDirById(baseDir, machineId), "update.log"), "utf8");
    expect(updateLog).toContain('"event":"replacement_not_newer"');
    expect(fs.existsSync(path.join(daemonDirById(baseDir, machineId), "update-intent.json"))).toBe(false);
    expect(isTestPidAlive(pid1!.pid)).toBe(true);
    expect(readDaemonLaunchRecord(baseDir, machineId).installSource).toBe("managed-slot");
  });
});
