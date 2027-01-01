import { fingerprintRuntimeModelCatalog, projectModelOptions, readBoundedJsonRequest, RUNTIME_MODEL_CATALOG_FINGERPRINT_HEADER, RuntimeModelDiscoveryRequestSchema, RuntimeModelDiscoveryResultSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { z } from "zod"
import { apiErrorResponse } from "./api-error"
import { getPrimaryDb } from "./db"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

export interface ApiDiscoveryContext {
  env: ApiWsDoEnv & { DB: D1Database }
  userId: string
  machineId: string
  beforeCreate?: () => Promise<Response | null>
}

export function discoveryFailure(message: string, status: number, machineId: string): Response {
  const code =
    message === "MACHINE_OFFLINE" || message === "UPGRADE_REQUIRED"
      ? message
      : message === "machine not found"
        ? "MACHINE_NOT_FOUND"
        : message === "runtime not found"
          ? "BACKEND_NOT_FOUND"
          : message === "invalid request"
            ? "INVALID_DISCOVERY_REQUEST"
            : "DISCOVERY_UNAVAILABLE"
  const text =
    code === "MACHINE_OFFLINE"
      ? "Target machine is offline"
      : code === "UPGRADE_REQUIRED"
        ? "Target daemon must be upgraded to discover models"
        : message
  return Response.json({ error: text, code, machineId }, { status })
}

const RuntimeModelDiscoveryWaitRequestSchema = RuntimeModelDiscoveryRequestSchema.extend({
  refresh: z.boolean().optional(),
})

export async function discoverRuntimeModels(
  req: Request,
  ctx: ApiDiscoveryContext,
  wait: boolean,
  failure: (message: string, status: number) => Response,
) {
  const id = ctx.machineId
  const machine = await queries.communityMachine.getMachineByIdForUser(
    getPrimaryDb(ctx.env.DB),
    ctx.userId,
    id,
  )
  if (!machine) return failure("machine not found", 404)
  if (machine.status !== "online") return failure("MACHINE_OFFLINE", 409)
  const input = await readBoundedJsonRequest(req, 4096)
  const schema = wait ? RuntimeModelDiscoveryWaitRequestSchema : RuntimeModelDiscoveryRequestSchema
  const payload = schema.safeParse(input.ok ? input.value : null)
  if (!payload.success) return failure("invalid request", 400)
  const runtime = queries.communityBot
    .normalizeMachineRuntimes(machine.availableRuntimes)
    .find((entry) => entry.id === payload.data.runtimeId)
  if (!runtime) {
    return failure("runtime not found", 400)
  }
  const forceRefresh = "refresh" in payload.data && payload.data.refresh === true
  const discoveryRequest = { requestId: payload.data.requestId, runtimeId: payload.data.runtimeId }
  const denied = await ctx.beforeCreate?.()
  if (denied) return denied
  const catalogFingerprint =
    wait && !forceRefresh ? await fingerprintRuntimeModelCatalog(runtime.reasoning ?? null) : undefined
  try {
    const response = await wsDoFetch(
      ctx.env,
      `/community-machine/by-id/${encodeURIComponent(id)}/discover-models${wait ? `?wait=1${forceRefresh ? "" : "&cache=1"}` : ""}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(catalogFingerprint
            ? { [RUNTIME_MODEL_CATALOG_FINGERPRINT_HEADER]: catalogFingerprint }
            : {}),
        },
        body: JSON.stringify(discoveryRequest),
      },
    )
    if (!response.ok) {
      void response.body?.cancel()
      return failure("model discovery unavailable", 503)
    }
    const receipt = (await response.json()) as {
      sent?: unknown
      unsupported?: unknown
      result?: unknown
      cached?: unknown
      observedAt?: unknown
      catalogFingerprint?: unknown
    }
    if (
      typeof receipt.sent !== "number"
      || !Number.isSafeInteger(receipt.sent)
      || receipt.sent < 0
    ) {
      return failure("model discovery unavailable", 503)
    }
    if (receipt.sent > 0 || (wait && receipt.cached === true)) {
      if (!wait) {
        return Response.json({ dispatched: true, requestId: payload.data.requestId }, { status: 202 })
      }
      if (
        receipt.cached === true
        && (!catalogFingerprint || receipt.catalogFingerprint !== catalogFingerprint)
      ) {
        return failure("model discovery unavailable", 503)
      }
      const result = RuntimeModelDiscoveryResultSchema.safeParse(
        receipt.cached === true
          ? { status: "complete", catalog: runtime.reasoning ?? null }
          : receipt.result,
      )
      if (!result.success || (receipt.cached === true && result.data.status !== "complete")) {
        return failure("model discovery unavailable", 503)
      }
      if (result.data.status === "error") {
        return Response.json(
          {
            error: result.data.message,
            code: result.data.code,
            machineId: id,
            backendId: payload.data.runtimeId,
            requestId: payload.data.requestId,
          },
          { status: 502 },
        )
      }
      if (typeof receipt.observedAt !== "string" || !Number.isFinite(Date.parse(receipt.observedAt))) {
        return failure("model discovery unavailable", 503)
      }
      return {
        machineId: id,
        backendId: payload.data.runtimeId,
        requestId: payload.data.requestId,
        source: receipt.cached === true ? ("cached_report" as const) : ("fresh_discovery" as const),
        observedAt: receipt.observedAt,
        result: result.data,
      }
    }
    return failure(
      typeof receipt.unsupported === "number" && receipt.unsupported > 0
        ? "UPGRADE_REQUIRED"
        : "MACHINE_OFFLINE",
      409,
    )
  } catch {
    return failure("model discovery unavailable", 503)
  }
}

function humanDiscoveryFailure(message: string, status: number): Response {
  const code =
    message === "MACHINE_OFFLINE"
      ? "machine_offline"
      : message === "UPGRADE_REQUIRED"
        ? "upgrade_required"
        : message === "machine not found"
          ? "machine_not_found"
          : message === "runtime not found"
            ? "runtime_not_found"
            : message === "invalid request"
              ? "invalid_discovery_request"
              : "discovery_unavailable"
  const text =
    code === "machine_offline"
      ? "Target machine is offline"
      : code === "upgrade_required"
        ? "Target daemon must be upgraded to discover models"
        : message
  return apiErrorResponse(status, code, text)
}

export async function discoverModels(
  req: Request,
  ctx: ApiDiscoveryContext & { kind: "human" | "bot" },
): Promise<Response> {
  const query = new URL(req.url).searchParams
  const id = ctx.machineId
  const response = await discoverRuntimeModels(req, ctx, query.get("wait") === "1", (message, status) =>
    ctx.kind === "human"
      ? humanDiscoveryFailure(message, status)
      : discoveryFailure(message, status, id),
  )
  if (response instanceof Response) return response
  if (ctx.kind === "human") return Response.json(response, { status: 200 })
  return Response.json(
    {
      ...projectModelOptions(
        id,
        {
          id: response.backendId,
          ...(response.result.catalog ? { reasoning: response.result.catalog } : {}),
        },
        query.get("model"),
      ),
      source: response.source,
      observedAt: response.observedAt,
      requestId: response.requestId,
    },
    { status: 200 },
  )
}
