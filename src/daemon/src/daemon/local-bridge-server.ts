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
import { mapWithConcurrency } from "@alook/shared/concurrency";
import { emitLocalTrustBridgeReject, LOCAL_BRIDGE_NATIVE_REBIND_HEADER } from "../auth/daemon-gateway.js";
import { ensurePrivateDir } from "../cli/private-json-file.js";
import type { DaemonInstallSource } from "../cli/daemon-install-source.js";
import { resolveLocalBridgeTokenPath } from "../credentials/local-paths.js";
import type { Logger } from "../logger.js";
import { emitOpError, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { DaemonLocalServices, LocalWakeCounters } from "./local-services.js";

const LOCAL_BRIDGE_PROTOCOL_VERSION = 1;
export const LOCAL_BRIDGE_EXPECTED_OWNER_HEADER = "x-alook-expected-owner";
export { LOCAL_BRIDGE_NATIVE_REBIND_HEADER };
const DEFAULT_SOCKET_TIMEOUT_MS = 2_000;
const DEFAULT_REPROBE_TIMEOUT_MS = 15_000;
const STALE_PROBE_TIMEOUT_MS = 150;

export interface LocalBridgeServerOptions {
  socketPath: string;
  daemonDataDir?: string;
  authToken?: string;
  authTokenPath?: string | null;
  installSource?: DaemonInstallSource;
  localServices: Pick<
    DaemonLocalServices,
    | "machineId"
    | "ownerUserId"
    | "installSource"
    | "ownerIngress"
    | "onOwnerTrustChanged"
    | "getOwnerTrustSeeds"
    | "completeRemoteBotPair"
    | "wakeIngress"
    | "reprobeRuntimes"
    | "getWakeCounters"
    | "recordLocalWakeError"
  >;
  logger?: Pick<Logger, "info" | "warn" | "debug">;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  socketTimeoutMs?: number;
  reprobeTimeoutMs?: number;
  maxBodyBytes?: number;
}

export interface RunningLocalBridge {
  socketPath: string;
  authToken: string;
  authTokenPath: string | null;
  protocolVersion: typeof LOCAL_BRIDGE_PROTOCOL_VERSION;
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

type LocalBridgeBindErrorCode = "shared_temp_dir" | "not_socket" | "already_served" | "bind_err";
type LocalBridgeRequestErrorCode =
  | "unauthorized"
  | "owner_mismatch"
  | "machine_mismatch"
  | "payload_too_large"
  | "bad_json"
  | "invalid_frame"
  | "reprobe_timeout"
  | "internal_error";

async function prepareUnixSocketPath(
  socketPath: string,
  logger?: Pick<Logger, "warn">,
): Promise<{ ok: true } | { ok: false; code: LocalBridgeBindErrorCode }> {
  const parentDir = path.dirname(socketPath);
  if (isSharedSystemTempDir(parentDir)) {
    logger?.warn("local bridge socket parent directory is a shared temp dir; refusing bind", {
      socketPath,
    });
    return { ok: false, code: "shared_temp_dir" };
  }
  try {
    ensurePrivateDir(parentDir, { label: "local bridge parent dir", rejectWritable: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code) throw err;
    logger?.warn(err instanceof Error ? err.message : String(err), { socketPath });
    return { ok: false, code: "bind_err" };
  }

  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  if (!stat) return { ok: true };
  if (!stat.isSocket()) {
    logger?.warn("local bridge path exists and is not a socket; skipping bind", {
      socketPath,
    });
    return { ok: false, code: "not_socket" };
  }

  const alive = await probeUnixSocketAlive(socketPath);
  if (alive) {
    logger?.warn("local bridge socket already served by a live listener; skipping bind", {
      socketPath,
    });
    return { ok: false, code: "already_served" };
  }

  try {
    fs.unlinkSync(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  return { ok: true };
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
  const protocolVersion = LOCAL_BRIDGE_PROTOCOL_VERSION;
  const requireOwnerHeader = installSource === "managed-slot";
  const socketTimeoutMs = options.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS;
  const reprobeTimeoutMs = options.reprobeTimeoutMs ?? DEFAULT_REPROBE_TIMEOUT_MS;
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

  const recordBridgeError = (
    target: "bind" | "request",
    errorCode: LocalBridgeBindErrorCode | LocalBridgeRequestErrorCode,
    outcome: "error" | "timeout" = "error",
  ): void => emitOpError(options.onOpTelemetry, "daemon.local_bridge", "server", target, errorCode, outcome);

  try {
    if (!isPipe) {
      const ready = await prepareUnixSocketPath(socketPath, logger);
      if (!ready.ok) {
        recordBridgeError("bind", ready.code);
        return null;
      }
    }
  } catch (err) {
    recordBridgeError("bind", "bind_err");
    logger?.warn("local bridge path preparation failed; degrading without local bridge", {
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }

  const server = http.createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    const routeTimeoutMs = method === "POST" && pathname === "/v1/runtimes/reprobe"
      ? reprobeTimeoutMs
      : method === "POST" && pathname === "/v1/owner-trust/complete-bot-pair"
        ? Math.max(socketTimeoutMs, 20_000)
        : socketTimeoutMs;

    req.socket.setTimeout(routeTimeoutMs, () => {
      req.socket.destroy();
    });

    void (async () => {
      if (isRemoteCallerDisallowed(req)) {
        localServices.recordLocalWakeError?.();
        recordBridgeError("request", "unauthorized");
        writeJson(res, 403, { error: "local callers only" });
        req.resume();
        return;
      }

      if (!isAuthorizedBearer(req, authToken)) {
        localServices.recordLocalWakeError?.();
        recordBridgeError("request", "unauthorized");
        writeJson(res, 401, { error: "unauthorized" });
        req.resume();
        return;
      }

      const ownerCheck = checkExpectedOwnerHeader(req, localServices.ownerUserId, requireOwnerHeader);
      if (!ownerCheck.ok) {
        localServices.recordLocalWakeError?.();
        recordBridgeError("request", "owner_mismatch");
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

      const readJsonObjectBody = async (): Promise<Record<string, unknown> | null> => {
        let rawBody: Buffer;
        try {
          rawBody = await readBoundedBody(req, maxBodyBytes);
        } catch (err) {
          localServices.recordLocalWakeError?.();
          if (err instanceof PayloadTooLargeError) {
            recordBridgeError("request", "payload_too_large");
            writeJson(res, 413, { error: "payload too large" });
          } else {
            recordBridgeError("request", "bad_json");
            writeJson(res, 400, { error: "failed to read body" });
          }
          return null;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString("utf8"));
        } catch {
          localServices.recordLocalWakeError?.();
          recordBridgeError("request", "bad_json");
          writeJson(res, 400, { error: "invalid JSON body" });
          return null;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          localServices.recordLocalWakeError?.();
          recordBridgeError("request", "bad_json");
          writeJson(res, 400, { error: "invalid request body" });
          return null;
        }
        return parsed as Record<string, unknown>;
      };

      if (method === "POST" && pathname === "/v1/wake") {
        const record = await readJsonObjectBody();
        if (!record) return;
        if (
          !localServices.machineId
          || typeof record.machineId !== "string"
          || record.machineId !== localServices.machineId
        ) {
          localServices.recordLocalWakeError?.();
          recordBridgeError("request", "machine_mismatch");
          writeJson(res, 409, { error: "machineId mismatch" });
          return;
        }

        if (!Array.isArray(record.frames) || record.frames.length > MAX_LOCAL_BRIDGE_WAKE_FRAMES) {
          localServices.recordLocalWakeError?.();
          recordBridgeError("request", "invalid_frame");
          writeJson(res, 400, { error: "invalid frames array" });
          return;
        }

        let accepted = 0;
        let suppressed = 0;
        let rejected = 0;

        type ValidWakeFrame = ReturnType<typeof AgentWakeCommandSchema.parse>;
        const lanesByAgent = new Map<string, ValidWakeFrame[]>();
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
            recordBridgeError("request", "invalid_frame");
            continue;
          }
          const lane = lanesByAgent.get(parsedFrame.data.agentId);
          if (lane) lane.push(parsedFrame.data);
          else lanesByAgent.set(parsedFrame.data.agentId, [parsedFrame.data]);
        }

        const processLane = async (lane: readonly ValidWakeFrame[]) => {
          for (const frameData of lane) {
            try {
              const outcome = await localServices.wakeIngress(frameData);
              if (outcome === "accepted") accepted += 1;
              else if (outcome === "suppressed") suppressed += 1;
              else rejected += 1;
            } catch {
              rejected += 1;
              localServices.recordLocalWakeError?.();
            }
          }
        };

        await mapWithConcurrency([...lanesByAgent.values()], 6, processLane);

        writeJson(res, 200, { accepted, suppressed, rejected });
        return;
      }

      if (method === "POST" && pathname === "/v1/runtimes/reprobe") {
        if (!localServices.reprobeRuntimes) {
          req.resume();
          writeJson(res, 404, { error: "not found" });
          return;
        }
        const record = await readJsonObjectBody();
        if (!record) return;
        const keys = Object.keys(record);
        if (keys.length !== 1 || keys[0] !== "machineId" || typeof record.machineId !== "string") {
          localServices.recordLocalWakeError?.();
          recordBridgeError("request", "invalid_frame");
          writeJson(res, 400, { error: "invalid request body" });
          return;
        }
        if (!localServices.machineId || record.machineId !== localServices.machineId) {
          localServices.recordLocalWakeError?.();
          recordBridgeError("request", "machine_mismatch");
          writeJson(res, 409, { error: "machineId mismatch" });
          return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const handlerBudgetMs = Math.max(1, reprobeTimeoutMs - Math.min(250, Math.floor(reprobeTimeoutMs / 4)));
        const timeoutPromise = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), handlerBudgetMs);
          timer.unref?.();
        });
        try {
          const outcome = await Promise.race([localServices.reprobeRuntimes(), timeoutPromise]);
          if (outcome === "timeout") {
            recordBridgeError("request", "reprobe_timeout", "timeout");
            writeJson(res, 504, { error: "reprobe timed out" });
            return;
          }
          writeJson(res, 200, outcome);
        } catch (err) {
          const code = (err as { code?: unknown } | undefined)?.code;
          if (code === "DAEMON_STOPPING") {
            writeJson(res, 503, { error: "daemon stopping" });
          } else {
            throw err;
          }
        } finally {
          if (timer) clearTimeout(timer);
        }
        return;
      }

      if (method === "GET" && pathname === "/v1/owner-security/blocks") {
        req.resume();
        writeJson(res, 200, localServices.ownerIngress?.listSecurityBlocks() ?? { items: [], clearedBefore: 0 });
        return;
      }
      if (method === "POST" && pathname === "/v1/owner-security/blocks/clear") {
        req.resume();
        writeJson(res, 200, localServices.ownerIngress?.clearSecurityBlocks() ?? { clearedBefore: Date.now() });
        return;
      }

      if (pathname === "/v1/owner-trust/complete-bot-pair") {
        if (method !== "POST") {
          req.resume();
          return writeJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", error: "method not allowed" });
        }
        const record = await readJsonObjectBody();
        if (!record) return;
        const reqMid = typeof record.machineId === "string" ? record.machineId.trim() : "";
        if (reqMid && localServices.machineId && reqMid !== localServices.machineId) {
          return writeJson(res, 409, {
            ok: false, code: "MACHINE_MISMATCH",
            error: `Running daemon is '${localServices.machineId}', not '${reqMid}'.`,
          });
        }
        const code = typeof record.code === "string" ? record.code.trim() : "";
        if (!code) return writeJson(res, 400, { ok: false, code: "INVALID_CODE", error: "code is required" });
        if (!localServices.completeRemoteBotPair) {
          return writeJson(res, 503, { ok: false, code: "UNAVAILABLE", error: "bot pairing controller unavailable" });
        }
        const result = await localServices.completeRemoteBotPair(code);
        return writeJson(res, result.ok ? 200 : result.code === "TIMEOUT" ? 408 : 400, result);
      }

      if (pathname.startsWith("/v1/owner-trust/")) {
        if (!localServices.ownerIngress) {
          req.resume();
          emitLocalTrustBridgeReject(options.onOpTelemetry, pathname, "store_unavailable");
          writeJson(res, 404, { error: "owner trust store unavailable" });
          return;
        }
        let record: Record<string, unknown> | undefined;
        if (method === "POST") {
          const parsed = await readJsonObjectBody();
          if (!parsed) return;
          record = parsed;
        } else {
          req.resume();
        }
        const result = localServices.ownerIngress.handleLocalTrustRequest({
          method,
          pathname,
          req,
          record,
          machineId: localServices.machineId,
          daemonOwnerUserId: localServices.ownerUserId,
          getSeeds: localServices.getOwnerTrustSeeds,
        });
        if (result.readyChanged || result.trustRootChanged) {
          localServices.onOwnerTrustChanged?.({
            readyChanged: result.readyChanged,
            trustRootChanged: result.trustRootChanged,
          });
        }
        writeJson(res, result.status, result.body);
        return;
      }

      req.resume();
      writeJson(res, 404, { error: "not found" });
    })().catch((err) => {
      localServices.recordLocalWakeError?.();
      recordBridgeError("request", "internal_error");
      logger?.warn("local bridge request failed", {
        err: err instanceof Error ? err.message : String(err),
      });
      writeJson(res, 500, { error: "internal error" });
    });
  });

  server.requestTimeout = Math.max(socketTimeoutMs, reprobeTimeoutMs);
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
  } catch (err) {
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
    recordBridgeError("bind", "bind_err");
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
    protocolVersion,
    installSource,
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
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
