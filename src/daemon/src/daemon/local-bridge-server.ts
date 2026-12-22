import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  AgentWakeCommandSchema,
  MAX_LOCAL_BRIDGE_BODY_BYTES,
  MAX_LOCAL_BRIDGE_WAKE_FRAMES,
} from "@alook/shared";
import { ensurePrivateDir, writePrivateJsonAtomic } from "../cli/private-json-file.js";
import type { DaemonInstallSource } from "../cli/daemon-install-source.js";
import { resolveLocalBridgeTokenPath } from "../credentials/local-paths.js";
import type { Logger } from "../logger.js";
import type { DaemonLocalServices, LocalWakeCounters } from "./local-services.js";
import {
  handleLocalBridgeWorkRequest,
  LOCAL_BRIDGE_WORK_TIMEOUT_MS,
  LocalBridgeWorkSseRegistry,
} from "./local-bridge-work.js";

export const LOCAL_BRIDGE_PROTOCOL_VERSION = 1;
export const LOCAL_BRIDGE_V2_PROTOCOL_VERSION = 2;
export const LOCAL_BRIDGE_EXPECTED_OWNER_HEADER = "x-alook-expected-owner";
const DEFAULT_SOCKET_TIMEOUT_MS = 1_000;
const STALE_PROBE_TIMEOUT_MS = 150;

export interface LocalBridgeDescriptor {
  protocolVersion: 1 | 2;
  endpoint: string;
  tokenPath: string | null;
  ownerUserId: string | null;
  machineId: string | null;
  installSource: DaemonInstallSource;
  pid: number;
}

export interface LocalBridgeServerOptions {
  socketPath: string;
  daemonDataDir?: string;
  authToken?: string;
  authTokenPath?: string | null;
  descriptorPath?: string | null;
  installSource?: DaemonInstallSource;
  protocolVersion?: 1 | 2;
  localServices: Pick<
    DaemonLocalServices,
    "machineId" | "ownerUserId" | "installSource" | "wakeIngress" | "getWakeCounters" | "recordLocalWakeError" | "getWorkThreads"
  >;
  logger?: Pick<Logger, "info" | "warn" | "debug">;
  socketTimeoutMs?: number;
  maxBodyBytes?: number;
  sseKeepaliveMs?: number;
  maxSseSubscribers?: number;
}

export interface RunningLocalBridge {
  socketPath: string;
  authToken: string;
  authTokenPath: string | null;
  descriptorPath: string | null;
  protocolVersion: 1 | 2;
  installSource: DaemonInstallSource;
  close(): Promise<void>;
}

function isWindowsNamedPipe(socketPath: string): boolean {
  return socketPath.startsWith("\\\\.\\pipe\\");
}

function isSharedSystemTempDir(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const tmpResolved = path.resolve(os.tmpdir());
  let realResolved = resolved;
  let realTmp = tmpResolved;
  try { realResolved = fs.realpathSync(resolved); } catch {}
  try { realTmp = fs.realpathSync(tmpResolved); } catch {}
  const shared = new Set([tmpResolved, realTmp, "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"]);
  return shared.has(resolved) || shared.has(realResolved);
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(payload.byteLength),
    connection: "close",
  });
  res.end(payload);
}

function readCounters(
  localServices: Pick<DaemonLocalServices, "getWakeCounters">,
): LocalWakeCounters {
  return localServices.getWakeCounters?.() ?? { localWin: 0, wsWin: 0, localErr: 0 };
}

function probeUnixSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      resolve(alive);
    };
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      finish(false);
    }, STALE_PROBE_TIMEOUT_MS);
    timer.unref?.();

    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      finish(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      socket.destroy();
      finish(false);
    });
  });
}

async function prepareUnixSocketPath(
  socketPath: string,
  logger?: Pick<Logger, "warn">,
): Promise<boolean> {
  const parentDir = path.dirname(socketPath);
  if (isSharedSystemTempDir(parentDir)) {
    logger?.warn("local bridge socket parent directory is a shared temp dir; refusing bind", {
      socketPath,
    });
    return false;
  }
  try {
    ensurePrivateDir(parentDir, { label: "local bridge parent dir", rejectWritable: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code) throw err;
    logger?.warn(err instanceof Error ? err.message : String(err), { socketPath });
    return false;
  }

  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  if (!stat) return true;
  if (!stat.isSocket()) {
    logger?.warn("local bridge path exists and is not a socket; skipping bind", {
      socketPath,
    });
    return false;
  }

  const alive = await probeUnixSocketAlive(socketPath);
  if (alive) {
    logger?.warn("local bridge socket already served by a live listener; skipping bind", {
      socketPath,
    });
    return false;
  }

  try {
    fs.unlinkSync(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  return true;
}

class PayloadTooLargeError extends Error {}

const MAX_OVERSIZE_DRAIN_BYTES = 256 * 1024;
const OVERSIZE_DRAIN_TIMEOUT_MS = 100;

function readBoundedBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const oversizeDrainLimit = Math.max(MAX_OVERSIZE_DRAIN_BYTES, maxBytes + 64 * 1024);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let oversized = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      if (drainTimer) clearTimeout(drainTimer);
      reject(err);
    };

    const startOversizeDrain = () => {
      if (oversized) return;
      oversized = true;
      chunks.length = 0;
      drainTimer = setTimeout(() => {
        finishError(new PayloadTooLargeError("payload too large"));
      }, OVERSIZE_DRAIN_TIMEOUT_MS);
      drainTimer.unref?.();
    };

    const declared = Number(req.headers["content-length"] ?? "");
    if (Number.isFinite(declared) && declared > maxBytes) {
      startOversizeDrain();
    }

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (oversized) {
        if (total > oversizeDrainLimit) {
          finishError(new PayloadTooLargeError("payload too large"));
        }
        return;
      }
      if (total > maxBytes) {
        startOversizeDrain();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (err) => {
      finishError(err);
    });
    req.on("end", () => {
      if (settled) return;
      if (oversized) {
        finishError(new PayloadTooLargeError("payload too large"));
        return;
      }
      settled = true;
      if (drainTimer) clearTimeout(drainTimer);
      resolve(Buffer.concat(chunks, total));
    });
  });
}

function isRemoteCallerDisallowed(req: http.IncomingMessage): boolean {
  const remote = req.socket.remoteAddress;
  if (!remote) return false;
  return remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1";
}

function constantTimeEqualUtf8(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.byteLength !== bBuf.byteLength) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function isAuthorizedBearer(req: http.IncomingMessage, expectedToken: string): boolean {
  const raw = req.headers.authorization;
  if (typeof raw !== "string" || !raw.startsWith("Bearer ")) return false;
  const candidate = raw.slice(7);
  if (!candidate) return false;
  return constantTimeEqualUtf8(candidate, expectedToken);
}

type OwnerHeaderCheckResult =
  | { ok: true }
  | { ok: false; code: "owner_header_required" | "owner_unknown" | "owner_mismatch" };

function checkExpectedOwnerHeader(
  req: http.IncomingMessage,
  actualOwnerUserId: string | undefined,
  requireHeader: boolean,
): OwnerHeaderCheckResult {
  const raw = req.headers[LOCAL_BRIDGE_EXPECTED_OWNER_HEADER];
  if (raw === undefined) {
    return requireHeader
      ? { ok: false, code: "owner_header_required" }
      : { ok: true };
  }
  if (Array.isArray(raw)) {
    return { ok: false, code: "owner_mismatch" };
  }
  const actual = actualOwnerUserId?.trim() ?? "";
  if (!actual) {
    return { ok: false, code: "owner_unknown" };
  }
  const candidate = raw.trim();
  if (!candidate || !constantTimeEqualUtf8(candidate, actual)) {
    return { ok: false, code: "owner_mismatch" };
  }
  return { ok: true };
}

function removeOwnedBridgeDescriptorFile(
  descriptorPath: string,
  expectedEndpoint: string,
  expectedPid: number,
): void {
  try {
    const parsed = JSON.parse(fs.readFileSync(descriptorPath, "utf8")) as Partial<LocalBridgeDescriptor>;
    if (parsed.endpoint !== expectedEndpoint || parsed.pid !== expectedPid) return;
    fs.unlinkSync(descriptorPath);
  } catch {
    // Best-effort cleanup on shutdown.
  }
}

function writeBridgeAuthTokenFile(tokenPath: string, token: string): void {
  const parentDir = path.dirname(tokenPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(parentDir, 0o700);
  }
  const tmpPath = `${tokenPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${token}\n`, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, tokenPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

function removeOwnedBridgeAuthTokenFile(tokenPath: string, expectedToken: string): void {
  try {
    const current = fs.readFileSync(tokenPath, "utf8").trim();
    if (current !== expectedToken) return;
    fs.unlinkSync(tokenPath);
  } catch {
    // Best-effort cleanup on shutdown.
  }
}

export async function startLocalBridgeServer(
  options: LocalBridgeServerOptions,
): Promise<RunningLocalBridge | null> {
  const { socketPath, localServices, logger } = options;
  const installSource: DaemonInstallSource = options.installSource ?? localServices.installSource ?? "npm";
  const descriptorPath = options.descriptorPath?.trim() || null;
  const protocolVersion: 1 | 2 = options.protocolVersion
    ?? (installSource === "managed-slot" || descriptorPath !== null
      ? LOCAL_BRIDGE_V2_PROTOCOL_VERSION
      : LOCAL_BRIDGE_PROTOCOL_VERSION);
  const requireOwnerHeader = installSource === "managed-slot" || protocolVersion >= LOCAL_BRIDGE_V2_PROTOCOL_VERSION;
  const socketTimeoutMs = options.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? MAX_LOCAL_BRIDGE_BODY_BYTES;
  const isPipe = isWindowsNamedPipe(socketPath);
  const authToken = options.authToken?.trim() || crypto.randomBytes(32).toString("hex");
  const authTokenPath = options.authTokenPath === null
    ? null
    : resolveLocalBridgeTokenPath({
      socketPath,
      explicitTokenPath: options.authTokenPath ?? undefined,
      daemonDataDir: options.daemonDataDir,
    });

  try {
    if (!isPipe) {
      const ready = await prepareUnixSocketPath(socketPath, logger);
      if (!ready) return null;
    }
  } catch (err) {
    logger?.warn("local bridge path preparation failed; degrading without local bridge", {
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }

  const sseRegistry = new LocalBridgeWorkSseRegistry();

  const server = http.createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    const isWorkRoute = pathname.startsWith("/v1/work/");

    if (!isWorkRoute) {
      req.socket.setTimeout(socketTimeoutMs, () => {
        req.socket.destroy();
      });
    }

    void (async () => {
      if (isRemoteCallerDisallowed(req)) {
        if (!isWorkRoute) localServices.recordLocalWakeError?.();
        writeJson(res, 403, { error: "local callers only" });
        req.resume();
        return;
      }

      if (!isAuthorizedBearer(req, authToken)) {
        if (!isWorkRoute) localServices.recordLocalWakeError?.();
        writeJson(res, 401, { error: "unauthorized" });
        req.resume();
        return;
      }

      const ownerCheck = checkExpectedOwnerHeader(req, localServices.ownerUserId, requireOwnerHeader);
      if (!ownerCheck.ok) {
        if (!isWorkRoute) localServices.recordLocalWakeError?.();
        writeJson(res, 403, { error: ownerCheck.code, code: ownerCheck.code });
        req.resume();
        return;
      }

      if (method === "GET" && pathname === "/v1/health") {
        req.resume();
        writeJson(res, 200, {
          ok: true,
          protocolVersion,
          machineId: localServices.machineId ?? null,
          ownerUserId: localServices.ownerUserId ?? null,
          installSource,
          counters: readCounters(localServices),
        });
        return;
      }

      if (isWorkRoute) {
        const handled = await handleLocalBridgeWorkRequest(req, res, {
          method,
          pathname,
          localServices,
          sseRegistry,
          sseKeepaliveMs: options.sseKeepaliveMs,
          maxSseSubscribers: options.maxSseSubscribers,
          readBody: readBoundedBody,
          isPayloadTooLarge: (err) => err instanceof PayloadTooLargeError,
          writeJson,
        });
        if (handled) return;
      }

      if (method === "POST" && pathname === "/v1/wake") {
        let rawBody: Buffer;
        try {
          rawBody = await readBoundedBody(req, maxBodyBytes);
        } catch (err) {
          localServices.recordLocalWakeError?.();
          if (err instanceof PayloadTooLargeError) {
            writeJson(res, 413, { error: "payload too large" });
          } else {
            writeJson(res, 400, { error: "failed to read body" });
          }
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString("utf8"));
        } catch {
          localServices.recordLocalWakeError?.();
          writeJson(res, 400, { error: "invalid JSON body" });
          return;
        }

        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          localServices.recordLocalWakeError?.();
          writeJson(res, 400, { error: "invalid request body" });
          return;
        }

        const record = parsed as { machineId?: unknown; frames?: unknown };
        if (
          !localServices.machineId
          || typeof record.machineId !== "string"
          || record.machineId !== localServices.machineId
        ) {
          localServices.recordLocalWakeError?.();
          writeJson(res, 409, { error: "machineId mismatch" });
          return;
        }

        if (!Array.isArray(record.frames) || record.frames.length > MAX_LOCAL_BRIDGE_WAKE_FRAMES) {
          localServices.recordLocalWakeError?.();
          writeJson(res, 400, { error: "invalid frames array" });
          return;
        }

        let accepted = 0;
        let suppressed = 0;
        let rejected = 0;

        for (const frame of record.frames) {
          const parsedFrame =
            frame
            && typeof frame === "object"
            && !Array.isArray(frame)
            && (frame as { type?: unknown }).type === "agent:wake"
              ? AgentWakeCommandSchema.safeParse(frame)
              : null;
          if (!parsedFrame?.success) {
            rejected += 1;
            localServices.recordLocalWakeError?.();
            continue;
          }
          try {
            const outcome = await localServices.wakeIngress(parsedFrame.data);
            if (outcome === "accepted") accepted += 1;
            else if (outcome === "suppressed") suppressed += 1;
            else rejected += 1;
          } catch {
            rejected += 1;
            localServices.recordLocalWakeError?.();
          }
        }

        writeJson(res, 200, { accepted, suppressed, rejected });
        return;
      }

      req.resume();
      writeJson(res, 404, { error: "not found" });
    })().catch((err) => {
      if (!isWorkRoute) localServices.recordLocalWakeError?.();
      logger?.warn("local bridge request failed", {
        err: err instanceof Error ? err.message : String(err),
      });
      writeJson(res, 500, { error: "internal error" });
    });
  });

  server.requestTimeout = Math.max(socketTimeoutMs, LOCAL_BRIDGE_WORK_TIMEOUT_MS);
  server.headersTimeout = socketTimeoutMs;
  server.keepAliveTimeout = 0;

  let bound = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      if (!isPipe && process.platform !== "win32") {
        const prevUmask = process.umask(0o177);
        try {
          server.listen(socketPath);
        } finally {
          process.umask(prevUmask);
        }
      } else {
        server.listen(socketPath);
      }
    });
    bound = true;
    if (!isPipe) {
      fs.chmodSync(socketPath, 0o600);
    }
    if (authTokenPath) {
      writeBridgeAuthTokenFile(authTokenPath, authToken);
    }
    if (descriptorPath) {
      const descriptor: LocalBridgeDescriptor = {
        protocolVersion,
        endpoint: socketPath,
        tokenPath: authTokenPath,
        ownerUserId: localServices.ownerUserId ?? null,
        machineId: localServices.machineId ?? null,
        installSource,
        pid: process.pid,
      };
      writePrivateJsonAtomic(descriptorPath, descriptor);
    }
  } catch (err) {
    if (descriptorPath) {
      removeOwnedBridgeDescriptorFile(descriptorPath, socketPath, process.pid);
    }
    if (authTokenPath) {
      removeOwnedBridgeAuthTokenFile(authTokenPath, authToken);
    }
    if (bound && !isPipe) {
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // Best-effort cleanup after partial bind failure.
      }
    }
    try {
      server.close();
    } catch {
      // Ignore close error on failed bind.
    }
    logger?.warn("local bridge bind failed; degrading without local bridge", {
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }

  let closed = false;
  return {
    socketPath,
    authToken,
    authTokenPath,
    descriptorPath,
    protocolVersion,
    installSource,
    close: async () => {
      if (closed) return;
      closed = true;
      sseRegistry.closeAll();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      if (descriptorPath) {
        removeOwnedBridgeDescriptorFile(descriptorPath, socketPath, process.pid);
      }
      if (authTokenPath) {
        removeOwnedBridgeAuthTokenFile(authTokenPath, authToken);
      }
      if (bound && !isPipe) {
        try {
          fs.unlinkSync(socketPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            logger?.warn("local bridge socket unlink failed", {
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    },
  };
}
