import type * as http from "node:http";
import {
  LocalBridgeWorkAckSyncRequestSchema,
  LocalBridgeWorkCancelUnsyncedRequestSchema,
  LocalBridgeWorkCheckCwdRequestSchema,
  LocalBridgeWorkRespondRequestSchema,
  LocalBridgeWorkSendRequestSchema,
  LocalBridgeWorkSteerRequestSchema,
  LocalBridgeWorkStopRequestSchema,
  WORK_COMMAND_MAX_BYTES,
} from "@alook/shared/community-cli-contract";
import type { z } from "zod";
import type { DaemonLocalServices } from "./local-services.js";

const DEFAULT_SSE_KEEPALIVE_MS = 15_000;
const DEFAULT_MAX_SSE_SUBSCRIBERS = 16;
const MAX_SSE_WRITABLE_BUFFER_BYTES = 1_048_576;
export const LOCAL_BRIDGE_WORK_TIMEOUT_MS = 5_000;

export class LocalBridgeWorkSseRegistry {
  private readonly cleanups = new Set<() => void>();

  get size(): number {
    return this.cleanups.size;
  }

  add(cleanup: () => void): void {
    this.cleanups.add(cleanup);
  }

  delete(cleanup: () => void): void {
    this.cleanups.delete(cleanup);
  }

  closeAll(): void {
    for (const cleanup of [...this.cleanups]) {
      cleanup();
    }
    this.cleanups.clear();
  }
}

export interface LocalBridgeWorkRouteContext {
  method: string;
  pathname: string;
  localServices: Pick<DaemonLocalServices, "machineId" | "getWorkThreads">;
  sseRegistry: LocalBridgeWorkSseRegistry;
  sseKeepaliveMs?: number;
  maxSseSubscribers?: number;
  readBody: (req: http.IncomingMessage, maxBytes: number) => Promise<Buffer>;
  isPayloadTooLarge: (err: unknown) => boolean;
  writeJson: (res: http.ServerResponse, status: number, body: unknown) => void;
}

function validateMachineId(
  expectedMachineId: string | undefined,
  providedMachineId: string | null | undefined,
): boolean {
  return Boolean(expectedMachineId && providedMachineId && providedMachineId === expectedMachineId);
}

async function parseWorkPostBody<T extends { machineId: string }>(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: LocalBridgeWorkRouteContext,
  schema: z.ZodType<T>,
): Promise<T | null> {
  let rawBody: Buffer;
  try {
    rawBody = await ctx.readBody(req, WORK_COMMAND_MAX_BYTES);
  } catch (err) {
    if (ctx.isPayloadTooLarge(err)) ctx.writeJson(res, 413, { error: "payload too large" });
    else ctx.writeJson(res, 400, { error: "failed to read body" });
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    ctx.writeJson(res, 400, { error: "invalid JSON body" });
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    ctx.writeJson(res, 400, { error: "invalid request body" });
    return null;
  }

  const rawMachineId = (parsed as { machineId?: unknown }).machineId;
  if (typeof rawMachineId === "string" && rawMachineId.length > 0 && !validateMachineId(ctx.localServices.machineId, rawMachineId)) {
    ctx.writeJson(res, 409, { error: "machineId mismatch" });
    return null;
  }

  const validated = schema.safeParse(parsed);
  if (!validated.success) {
    ctx.writeJson(res, 400, { error: validated.error.issues[0]?.message ?? "invalid request payload" });
    return null;
  }

  if (!validateMachineId(ctx.localServices.machineId, validated.data.machineId)) {
    ctx.writeJson(res, 409, { error: "machineId mismatch" });
    return null;
  }
  return validated.data;
}

function handleWorkEvents(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: LocalBridgeWorkRouteContext,
): void {
  req.socket.setTimeout(0);
  req.socket.removeAllListeners("timeout");
  req.socket.setNoDelay?.(true);
  req.resume();

  const url = new URL(req.url ?? "/v1/work/events", "http://localhost");
  const queryMachineId = url.searchParams.get("machineId")?.trim() ?? "";
  if (!queryMachineId || queryMachineId.length > 128) {
    ctx.writeJson(res, 400, { error: "machineId query parameter is required" });
    return;
  }
  if (!validateMachineId(ctx.localServices.machineId, queryMachineId)) {
    ctx.writeJson(res, 409, { error: "machineId mismatch" });
    return;
  }

  const workThreads = ctx.localServices.getWorkThreads?.() ?? null;
  if (!workThreads) {
    ctx.writeJson(res, 503, { error: "work threads unavailable" });
    return;
  }

  const maxSubscribers = ctx.maxSseSubscribers ?? DEFAULT_MAX_SSE_SUBSCRIBERS;
  if (ctx.sseRegistry.size >= maxSubscribers) {
    ctx.writeJson(res, 429, { error: "too many event subscribers" });
    return;
  }

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();

  let cleaned = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
    ctx.sseRegistry.delete(cleanup);
    res.off("close", cleanup);
    res.off("error", cleanup);
    if (!res.destroyed && !res.writableEnded) {
      try {
        res.end();
      } catch {
        res.destroy();
      }
    }
  };

  const writeChunk = (chunk: string): void => {
    if (cleaned || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }
    if (res.writableLength > MAX_SSE_WRITABLE_BUFFER_BYTES) {
      cleanup();
      res.destroy();
      return;
    }
    try {
      const ok = res.write(chunk, "utf8");
      if (!ok && res.writableLength > MAX_SSE_WRITABLE_BUFFER_BYTES) {
        cleanup();
        res.destroy();
      }
    } catch {
      cleanup();
      res.destroy();
    }
  };

  ctx.sseRegistry.add(cleanup);
  res.once("close", cleanup);
  res.once("error", cleanup);

  unsubscribe = workThreads.subscribeLocalEvents((frame) => {
    writeChunk(`data: ${JSON.stringify(frame)}\n\n`);
  });

  writeChunk(": connected\n\n");

  const keepaliveMs = ctx.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS;
  if (keepaliveMs > 0) {
    keepaliveTimer = setInterval(() => {
      writeChunk(": keepalive\n\n");
    }, keepaliveMs);
    keepaliveTimer.unref?.();
  }
}

export async function handleLocalBridgeWorkRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: LocalBridgeWorkRouteContext,
): Promise<boolean> {
  const { method, pathname } = ctx;

  if (method === "GET" && pathname === "/v1/work/events") {
    handleWorkEvents(req, res, ctx);
    return true;
  }

  req.socket.setTimeout(LOCAL_BRIDGE_WORK_TIMEOUT_MS, () => {
    req.socket.destroy();
  });

  if (method === "GET" && pathname === "/v1/work/snapshot") {
    req.resume();
    const url = new URL(req.url ?? "/v1/work/snapshot", "http://localhost");
    const channelId = url.searchParams.get("channelId")?.trim() ?? "";
    const machineId = url.searchParams.get("machineId")?.trim() ?? "";
    if (!channelId || channelId.length > 128 || !machineId || machineId.length > 128) {
      ctx.writeJson(res, 400, { error: "channelId and machineId query parameters are required" });
      return true;
    }
    if (!validateMachineId(ctx.localServices.machineId, machineId)) {
      ctx.writeJson(res, 409, { error: "machineId mismatch" });
      return true;
    }
    const workThreads = ctx.localServices.getWorkThreads?.() ?? null;
    if (!workThreads) {
      ctx.writeJson(res, 503, { error: "work threads unavailable" });
      return true;
    }
    ctx.writeJson(res, 200, workThreads.getLocalSnapshot(channelId));
    return true;
  }

  if (method !== "POST") return false;

  if (pathname === "/v1/work/send") {
    const body = await parseWorkPostBody(req, res, ctx, LocalBridgeWorkSendRequestSchema);
    if (!body) return true;
    const workThreads = ctx.localServices.getWorkThreads?.() ?? null;
    if (!workThreads) {
      ctx.writeJson(res, 503, { error: "work threads unavailable" });
      return true;
    }
    let clientClosed = false;
    const onResClose = () => {
      if (!res.writableFinished) clientClosed = true;
    };
    res.once("close", onResClose);
    let authz: Awaited<ReturnType<typeof workThreads.authorizeLocalSend>>;
    try {
      authz = await workThreads.authorizeLocalSend(body.channelId, body.cwd);
    } finally {
      res.off("close", onResClose);
    }
    if (clientClosed || req.socket.destroyed || res.destroyed || res.writableEnded) {
      return true;
    }
    if (!authz.ok) {
      ctx.writeJson(res, authz.status, authz);
      return true;
    }
    const result = workThreads.handleLocalSend(body);
    ctx.writeJson(res, result.ok ? 200 : result.status, result);
    return true;
  }

  if (pathname === "/v1/work/steer") {
    const body = await parseWorkPostBody(req, res, ctx, LocalBridgeWorkSteerRequestSchema);
    if (!body) return true;
    const workThreads = ctx.localServices.getWorkThreads?.() ?? null;
    if (!workThreads) {
      ctx.writeJson(res, 503, { error: "work threads unavailable" });
      return true;
    }
    const result = workThreads.handleLocalSteer(body);
    ctx.writeJson(res, result.ok ? 200 : result.status, result);
    return true;
  }

  if (pathname === "/v1/work/respond") {
    const body = await parseWorkPostBody(req, res, ctx, LocalBridgeWorkRespondRequestSchema);
    if (!body) return true;
    const workThreads = ctx.localServices.getWorkThreads?.() ?? null;
    if (!workThreads) {
      ctx.writeJson(res, 503, { error: "work threads unavailable" });
      return true;
    }
    const result = workThreads.handleLocalRespond(body);
    ctx.writeJson(res, result.ok ? 200 : result.status, result);
    return true;
  }

  if (pathname === "/v1/work/stop") {
    const body = await parseWorkPostBody(req, res, ctx, LocalBridgeWorkStopRequestSchema);
    if (!body) return true;
    const workThreads = ctx.localServices.getWorkThreads?.() ?? null;
    if (!workThreads) {
      ctx.writeJson(res, 503, { error: "work threads unavailable" });
      return true;
    }
    ctx.writeJson(res, 200, workThreads.handleLocalStop(body));
    return true;
  }

  if (pathname === "/v1/work/check-cwd") {
    const body = await parseWorkPostBody(req, res, ctx, LocalBridgeWorkCheckCwdRequestSchema);
    if (!body) return true;
    const workThreads = ctx.localServices.getWorkThreads?.() ?? null;
    if (!workThreads) {
      ctx.writeJson(res, 503, { error: "work threads unavailable" });
      return true;
    }
    const r = await workThreads.checkCwd(body.cwd);
    ctx.writeJson(res, 200, {
      ok: r.ok,
      exists: r.exists,
      isGitRepo: r.isGitRepo,
      gitBranch: r.gitBranch,
      ...(r.error ? { error: r.error } : {}),
    });
    return true;
  }

  if (pathname === "/v1/work/ack-sync") {
    const body = await parseWorkPostBody(req, res, ctx, LocalBridgeWorkAckSyncRequestSchema);
    if (!body) return true;
    const workThreads = ctx.localServices.getWorkThreads?.() ?? null;
    if (!workThreads) {
      ctx.writeJson(res, 503, { error: "work threads unavailable" });
      return true;
    }
    const acked = workThreads.ackLocalTurnSync(body.channelId, body.turnId);
    ctx.writeJson(res, 200, { ok: true, acked });
    return true;
  }

  if (pathname === "/v1/work/cancel-unsynced") {
    const body = await parseWorkPostBody(req, res, ctx, LocalBridgeWorkCancelUnsyncedRequestSchema);
    if (!body) return true;
    const workThreads = ctx.localServices.getWorkThreads?.() ?? null;
    if (!workThreads) {
      ctx.writeJson(res, 503, { error: "work threads unavailable" });
      return true;
    }
    const cancelled = workThreads.cancelUnsyncedLocalTurn(body.channelId, body.turnId);
    ctx.writeJson(res, 200, { ok: true, cancelled });
    return true;
  }

  return false;
}
