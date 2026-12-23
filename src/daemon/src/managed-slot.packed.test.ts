import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { buildManagedSlot } from "../scripts/build-managed-slot.mjs";
import { runManagedSlotSmoke } from "../scripts/smoke-managed-slot.mjs";
import {
  ALOOK_INSTALL_SOURCE_ENV,
} from "./cli/daemon-install-source.js";
import {
  daemonDirById,
  pidfilePathById,
  readDaemonLaunchRecord,
  readPidFile,
} from "./cli/daemon-state.js";
import {
  ALOOK_MANAGED_ROOT_ENV,
  ALOOK_RELEASE_CHANNEL_ENV,
  extractManagedSlotArchive,
  readManagedCurrentPointer,
  writeManagedCurrentPointer,
} from "./cli/managed-slot-store.js";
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

function makeTestKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const keyId = randomBytes(8);
  const pubPacket = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, spki.subarray(spki.length - 32)]);
  return { keyId, privateKey, publicKeyBase64: pubPacket.toString("base64") };
}

function signTarGz(archiveBytes: Uint8Array, version: string, key: ReturnType<typeof makeTestKeypair>): string {
  const trusted = `timestamp:1798002000\tfile:alook-daemon-${version}.tar.gz\tversion:${version}`;
  const digest = createHash("blake2b512").update(archiveBytes).digest();
  const sig = sign(null, digest, key.privateKey);
  const packet = Buffer.concat([Buffer.from("ED", "ascii"), key.keyId, sig]);
  const globalSig = sign(null, Buffer.concat([sig, Buffer.from(trusted, "utf8")]), key.privateKey);
  return [
    "untrusted comment: test",
    packet.toString("base64"),
    `trusted comment: ${trusted}`,
    globalSig.toString("base64"),
    "",
  ].join("\n");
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
  const updateStatuses: Array<{ phase?: string; code?: string }> = [];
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
            phase?: string;
            code?: string;
          };
          if (frame.type === "ready" && typeof frame.daemonVersion === "string") {
            readyVersions.push(frame.daemonVersion);
          } else if (frame.type === "machine_update_status") {
            updateStatuses.push({ phase: frame.phase, code: frame.code });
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
    updateStatuses,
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

describe("managed ESM slot tarball & zero-npm replace/rollback", () => {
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

  it("executes managed replace and forced-failure offline rollback with npm stripped from PATH", { timeout: 120_000 }, async () => {
    const workRoot = makeTempDir("alook-managed-replace-test-");
    const managedRoot = path.join(workRoot, "runtime");
    const baseDir = path.join(workRoot, "daemon-data");
    activeBaseDirs.push(baseDir);
    const emptyBinDir = path.join(workRoot, "empty-bin");
    fs.mkdirSync(emptyBinDir, { recursive: true });

    const key = makeTestKeypair();
    const v1 = "0.1.990";
    const v2 = "0.1.991";
    const v3 = "0.1.992";

    const tar1 = buildManagedSlot({ version: v1, outPath: path.join(workRoot, `alook-daemon-${v1}.tar.gz`) });
    const tar2 = buildManagedSlot({ version: v2, outPath: path.join(workRoot, `alook-daemon-${v2}.tar.gz`) });
    const tar3 = buildManagedSlot({ version: v3, outPath: path.join(workRoot, `alook-daemon-${v3}.tar.gz`) });

    const bytes1 = fs.readFileSync(tar1.outPath);
    const bytes2 = fs.readFileSync(tar2.outPath);
    const bytes3 = fs.readFileSync(tar3.outPath);

    const slot1 = extractManagedSlotArchive({
      archiveBytes: bytes1,
      expectedSha256: tar1.sha256,
      signatureText: signTarGz(bytes1, v1, key),
      version: v1,
      managedRoot,
      publicKeys: [key.publicKeyBase64],
    });
    const slot2 = extractManagedSlotArchive({
      archiveBytes: bytes2,
      expectedSha256: tar2.sha256,
      signatureText: signTarGz(bytes2, v2, key),
      version: v2,
      managedRoot,
      publicKeys: [key.publicKeyBase64],
    });
    const slot3 = extractManagedSlotArchive({
      archiveBytes: bytes3,
      expectedSha256: tar3.sha256,
      signatureText: signTarGz(bytes3, v3, key),
      version: v3,
      managedRoot,
      publicKeys: [key.publicKeyBase64],
    });

    writeManagedCurrentPointer(managedRoot, {
      schemaVersion: 1,
      currentSlot: v1,
      previousSlot: null,
      minSecurityVersion: v1,
      highestManifestTimestamp: 1798002000,
      updatedAt: new Date().toISOString(),
    });

    const machineId = "cm_managed_replace_123456";
    const credential = "cmk_MANAGED_REPLACE_TEST_SECRET";
    const server = await createMockControlServer(machineId, credential);

    const zeroNpmEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "test",
      PATH: emptyBinDir,
      ALOOK_DATA_DIR: baseDir,
      [ALOOK_INSTALL_SOURCE_ENV]: "managed-slot",
      [ALOOK_MANAGED_ROOT_ENV]: managedRoot,
      [ALOOK_RELEASE_CHANNEL_ENV]: "stable",
    };

    // 1. Start v1 managed daemon with zero npm on PATH.
    const startRes = await runNodeCli(
      slot1.cliEntryPath,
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
    expect(launch1.managedRoot).toBe(managedRoot);

    // 2. Execute managed replace v1 -> v2 with zero npm on PATH.
    const req1 = "req_managed_replace_0001";
    writePrivateJsonAtomic(path.join(daemonDirById(baseDir, machineId), "update-intent.json"), {
      schemaVersion: 1,
      requestId: req1,
      pid: pid1!.pid,
      machineId,
      startedAt: pid1!.startedAt,
      ownerToken: pid1!.ownerToken,
      managedRoot,
      minSecurityVersion: v1,
      manifestTimestamp: 1798002100,
    });

    const replaceOk = await runNodeCli(
      slot2.cliEntryPath,
      ["daemon", "replace", "--id", machineId, "--base-dir", baseDir, "--request-id", req1],
      zeroNpmEnv,
    );
    expect(replaceOk.code, replaceOk.output).toBe(0);
    await waitFor(() => (server.readyVersions.includes(v2) ? true : null));

    const pid2 = readPidFile(pidfilePathById(baseDir, machineId));
    expect(pid2?.pid).not.toBe(pid1!.pid);
    expect(isTestPidAlive(pid1!.pid)).toBe(false);
    expect(readDaemonLaunchRecord(baseDir, machineId).installSource).toBe("managed-slot");
    expect(readManagedCurrentPointer(managedRoot)).toMatchObject({
      currentSlot: v2,
      previousSlot: v1,
    });

    // 3. Forced-failure replace v2 -> v3 triggers offline rollback to v2 with zero npm on PATH.
    fs.writeFileSync(path.join(daemonDirById(baseDir, machineId), `test-fail-start-${v3}`), "1");
    const req2 = "req_managed_rollback_002";
    writePrivateJsonAtomic(path.join(daemonDirById(baseDir, machineId), "update-intent.json"), {
      schemaVersion: 1,
      requestId: req2,
      pid: pid2!.pid,
      machineId,
      startedAt: pid2!.startedAt,
      ownerToken: pid2!.ownerToken,
      managedRoot,
      minSecurityVersion: v1,
      manifestTimestamp: 1798002200,
    });

    const v2CountBefore = server.readyVersions.filter((ver) => ver === v2).length;
    const replaceRollback = await runNodeCli(
      slot3.cliEntryPath,
      ["daemon", "replace", "--id", machineId, "--base-dir", baseDir, "--request-id", req2],
      zeroNpmEnv,
    );
    expect(replaceRollback.code, replaceRollback.output).toBe(0);
    await waitFor(() => (server.readyVersions.filter((ver) => ver === v2).length > v2CountBefore ? true : null));

    // current.json stays on v2, launch record stays managed-slot, rolled_back status emitted & logged.
    expect(readManagedCurrentPointer(managedRoot)?.currentSlot).toBe(v2);
    expect(readDaemonLaunchRecord(baseDir, machineId).installSource).toBe("managed-slot");
    const rollbackStatus = await waitFor(
      () =>
        server.updateStatuses.find((status) => status.phase === "rolled_back" && status.code === "rollback_ready") ??
        null,
    );
    expect(rollbackStatus).toEqual({
      phase: "rolled_back",
      code: "rollback_ready",
    });
    const updateLog = fs.readFileSync(path.join(daemonDirById(baseDir, machineId), "update.log"), "utf8");
    expect(updateLog).toContain("rollback_ready");
  });
});
