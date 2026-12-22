import {
  CommunityMachineAutoPairExchangeRequestSchema,
  CommunityMachineAutoPairRequestSchema,
  createLogger,
  isSelfHostedEnv,
  WS_EVENTS,
  type CommunityMachineAutoPairExchangeResponse,
  type CommunityMachineAutoPairResponse,
  type CommunityMachineCreated,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { flattenError } from "zod"
import { requireHumanAuth } from "../../middleware/auth"
import { recordAnalyticsEvent } from "../../services/analytics"
import { broadcastToUser } from "../../services/broadcast"
import { getPrimaryDb } from "../../services/db"
import { checkRateLimit } from "../../services/rate-limit"
import { isProductionMode, resolveRateLimitIpKey } from "../../services/request-security"
import { parseDevWsPort } from "../../services/ws-do-client"
import type { ApiEnv, AppEnv } from "../../types"
import { parseJsonBody, tryGetExecutionCtx } from "../route-helpers"

const autoPairLog = createLogger({ service: "api-community-machine-auto-pair" })
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const
const AUTO_PAIR_WS_TOKEN_MARKER = "auto_pair"

function buildAutoPairPayload(
  result: {
    status: "created" | "recovered"
    machineId: string
    bootstrapToken: string
    expiresAt: string
  },
  env: Pick<ApiEnv, "ALOOK_SELF_HOSTED" | "DEV_WS_DO_URL">,
): CommunityMachineAutoPairResponse {
  const wsPort = parseDevWsPort(env.DEV_WS_DO_URL)
  return {
    status: result.status,
    machineId: result.machineId,
    bootstrapToken: result.bootstrapToken,
    expiresAt: result.expiresAt,
    ...(wsPort ? { wsPort } : {}),
    ...(isSelfHostedEnv(env) ? { selfHosted: true } : {}),
  }
}

export const machineAutoPairRoutes = new Hono<AppEnv>()
  .post("/auto-pair", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "community:machineAutoPair", human.userId)
    if (!rate.allowed) {
      return c.json(
        { error: "Too many auto-pair attempts. Try again shortly." },
        429,
        { ...NO_STORE_HEADERS, "Retry-After": String(rate.retryAfterSec) },
      )
    }

    const [raw, jsonErr] = await parseJsonBody<unknown>(c.req.raw, "invalid JSON body")
    if (jsonErr) {
      return c.json({ error: "invalid JSON body" }, 400, NO_STORE_HEADERS)
    }
    const parsed = CommunityMachineAutoPairRequestSchema.safeParse(raw)
    if (!parsed.success) {
      return c.json(
        { error: "invalid payload", details: flattenError(parsed.error) },
        400,
        NO_STORE_HEADERS,
      )
    }

    const db = getPrimaryDb(c.env.DB)
    try {
      const result = await queries.communityMachineAutoPair.createOrRecoverAutoPairClaim(db, {
        userId: human.userId,
        operationId: parsed.data.operationId,
        deviceFingerprint: parsed.data.deviceFingerprint,
        recoveryProofHash: parsed.data.recoveryProofHash,
        recoveryProof: parsed.data.recoveryProof,
        name: parsed.data.name,
        hostname: parsed.data.hostname,
        platform: parsed.data.platform,
        arch: parsed.data.arch,
        osRelease: parsed.data.osRelease,
        daemonVersion: parsed.data.daemonVersion,
        timeZone: parsed.data.timeZone,
      })

      if (result.status === "conflict") {
        return c.json(
          {
            error: result.code,
            code: result.code,
            ...(result.machineId
              ? { machineId: result.machineId, details: [result.machineId] }
              : {}),
          },
          409,
          NO_STORE_HEADERS,
        )
      }

      return c.json(
        buildAutoPairPayload(result, c.env),
        result.status === "created" ? 201 : 200,
        NO_STORE_HEADERS,
      )
    } catch (error) {
      if (error instanceof queries.productPlan.MachineLimitReachedError) {
        recordAnalyticsEvent(c.env, {
          kind: "operation",
          name: "machine.enroll",
          actorId: human.userId,
          surface: "paywall",
          target: error.capacity.plan.id,
          outcome: "error",
          errorCode: "machine_limit_reached",
        })
        return c.json(
          {
            error: "MACHINE_LIMIT_REACHED",
            code: "MACHINE_LIMIT_REACHED",
            machineCapacity: error.capacity,
          },
          409,
          NO_STORE_HEADERS,
        )
      }
      if (error instanceof queries.productPlan.ProductEntitlementUnavailableError) {
        return c.json({ error: "MACHINE_LIMIT_UNAVAILABLE" }, 503, NO_STORE_HEADERS)
      }
      throw error
    }
  })
  .post("/auto-pair/exchange", async (c) => {
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const ipRate = await checkRateLimit(c.env, "community:autoPairExchangeIp", ipKey)
    if (!ipRate.allowed) {
      return c.json(
        { error: "Too many bootstrap exchange attempts. Try again shortly." },
        429,
        { ...NO_STORE_HEADERS, "Retry-After": String(ipRate.retryAfterSec) },
      )
    }

    const [raw, jsonErr] = await parseJsonBody<unknown>(c.req.raw, "invalid JSON body")
    if (jsonErr) {
      return c.json({ error: "invalid JSON body" }, 400, NO_STORE_HEADERS)
    }
    const parsed = CommunityMachineAutoPairExchangeRequestSchema.safeParse(raw)
    if (!parsed.success) {
      return c.json(
        { error: "invalid payload", details: flattenError(parsed.error) },
        400,
        NO_STORE_HEADERS,
      )
    }

    const tokenHash = await queries.communityMachine.hashCredential(parsed.data.bootstrapToken)
    const tokenRate = await checkRateLimit(
      c.env,
      "community:autoPairExchangeToken",
      tokenHash.slice(0, 16),
    )
    if (!tokenRate.allowed) {
      return c.json(
        { error: "Too many bootstrap exchange attempts. Try again shortly." },
        429,
        { ...NO_STORE_HEADERS, "Retry-After": String(tokenRate.retryAfterSec) },
      )
    }

    const db = getPrimaryDb(c.env.DB)
    const executionCtx = tryGetExecutionCtx(c)
    const result = await queries.communityMachineAutoPair.exchangeAutoPairBootstrapToken(db, {
      machineId: parsed.data.machineId,
      bootstrapToken: parsed.data.bootstrapToken,
      deviceFingerprint: parsed.data.deviceFingerprint,
      hostname: parsed.data.hostname,
      platform: parsed.data.platform ?? parsed.data.os,
      arch: parsed.data.arch,
      osRelease: parsed.data.osRelease,
      daemonVersion: parsed.data.daemonVersion ?? parsed.data.version,
      timeZone: parsed.data.timeZone,
      runtimeReport: parsed.data.runtimeReport,
    })

    if (!result.ok) {
      return c.json(
        { error: result.error, code: result.code },
        result.status,
        NO_STORE_HEADERS,
      )
    }

    const publish = (async () => {
      const machine = await queries.communityMachine.getMachineByIdForUser(
        db,
        result.ownerUserId,
        result.machineId,
      )
      if (!machine) return
      const event: CommunityMachineCreated = {
        type: WS_EVENTS.MACHINE_CREATED,
        machine: queries.communityMachine.toSummary(machine),
        tokenId: AUTO_PAIR_WS_TOKEN_MARKER,
      }
      await broadcastToUser({ env: c.env }, result.ownerUserId, event)
    })().catch((err) => {
      autoPairLog.warn("post-exchange machine broadcast failed", {
        err: err instanceof Error ? err.message : String(err),
      })
    })
    try {
      executionCtx?.waitUntil(publish)
    } catch (err) {
      autoPairLog.warn("failed to register post-exchange machine broadcast", {
        err: err instanceof Error ? err.message : String(err),
      })
    }

    const body: CommunityMachineAutoPairExchangeResponse = {
      machineId: result.machineId,
      ownerUserId: result.ownerUserId,
      machineKey: result.machineKey,
      credential: result.credential,
      expiresAt: result.expiresAt,
      sessionOutcome: result.sessionOutcome,
    }
    return c.json(body, 200, NO_STORE_HEADERS)
  })
