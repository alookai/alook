import { COMMUNITY_RESOURCE_CONTRACT_VERSION } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { encrypt } from "@alook/shared/crypto"
import { Hono } from "hono"
import { requireCommunityActor, requireCookieHumanAuth } from "../middleware/auth"
import { validateJson } from "../middleware/validation"
import { getPrimaryDb } from "../services/db"
import { handleHumanSend } from "../services/message-send"
import { enqueueMobilePushDismissBestEffort } from "../services/mobile-push-dismiss"
import { fetchUserOwnerSecurity } from "../services/owner-security"
import { checkRateLimit } from "../services/rate-limit"
import {
  DIRECT_REPLY_BEARER_RE,
  PUSH_INSTALLATION_ID_HEADER,
  generateDirectReplyToken,
  hashProviderToken,
  notificationDeviceInstallationIdSchema,
  notificationDeviceRegistrationSchema,
  notificationDeviceUnregistrationSchema,
  notificationDirectReplySchema,
  notificationLiveActivityTokenSchema,
} from "../services/misc-domain"
import { isProductionMode, resolveRateLimitIpKey } from "../services/request-security"
import { isCookieHumanSameOrigin } from "../services/session-auth"
import type { AppEnv } from "../types"
import { makeMessageSendDeps, parseJsonBody, tryGetExecutionCtx } from "./route-helpers"

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" }

export const notificationsDevicesRoutes = new Hono<AppEnv>()
  .post(
    "/devices",
    requireCookieHumanAuth(),
    validateJson(notificationDeviceRegistrationSchema),
    async (c) => {
      const auth = c.get("humanAuth")!
      const rate = await checkRateLimit(c.env, "community:pushDeviceRegister", auth.userId)
      if (!rate.allowed) {
        return c.json({ error: "rate limit exceeded" }, 429, {
          "Retry-After": String(rate.retryAfterSec),
        })
      }
      const body = c.req.valid("json")

      const encryptionKey = c.env.ENCRYPTION_KEY
      if (!encryptionKey) return c.json({ error: "encryption not configured" }, 500)

      const [providerTokenHash, previousProviderTokenHash] = await Promise.all([
        hashProviderToken(body.providerToken),
        body.previousProviderToken ? hashProviderToken(body.previousProviderToken) : undefined,
      ])
      const now = new Date().toISOString()
      const capabilities = queries.communityPushDevice.encodePushDeviceCapabilities(
        body.capabilities,
      )
      const db = getPrimaryDb(c.env.DB)

      const result = await queries.communityPushDevice.registerPushDevice(db, {
        userId: auth.userId,
        installationId: body.installationId,
        platform: body.platform,
        providerEnvironment: body.providerEnvironment,
        providerTokenEncrypted: encrypt(body.providerToken, encryptionKey),
        providerTokenHash,
        previousProviderTokenHash,
        appVersion: body.appVersion,
        ...(body.capabilities !== undefined ? { capabilities } : {}),
        now,
      })

      if (!result.ok) return c.json({ error: "device ownership conflict" }, 409)

      const wantsDirectReply =
        body.platform === "android"
        && queries.communityPushDevice.hasPushDeviceCapability(
          capabilities,
          queries.communityPushDevice.PUSH_CAPABILITY_DIRECT_REPLY_ANDROID,
        )
      if (wantsDirectReply) {
        const directReplyToken = generateDirectReplyToken()
        const tokenHash = await hashProviderToken(directReplyToken)
        await queries.communityPushDevice.setPushDeviceDirectReplyTokenHash(db, {
          userId: auth.userId,
          installationId: body.installationId,
          tokenHash,
          now,
        })
        return c.json({ device: result.device, directReplyToken }, 200, NO_STORE_HEADERS)
      }
      if (body.capabilities !== undefined) {
        await queries.communityPushDevice.clearPushDeviceDirectReplyTokenHash(db, {
          userId: auth.userId,
          installationId: body.installationId,
          now,
        })
      }
      return c.json({ device: result.device }, 200)
    },
  )
  .post(
    "/live-activity-token",
    requireCookieHumanAuth(),
    validateJson(notificationLiveActivityTokenSchema),
    async (c) => {
      const auth = c.get("humanAuth")!
      const rate = await checkRateLimit(c.env, "community:pushDeviceRegister", auth.userId)
      if (!rate.allowed) {
        return c.json({ error: "rate limit exceeded" }, 429, {
          "Retry-After": String(rate.retryAfterSec),
        })
      }
      const encryptionKey = c.env.ENCRYPTION_KEY
      if (!encryptionKey) return c.json({ error: "encryption not configured" }, 500)

      const body = c.req.valid("json")
      const tokenValue = body.token === null ? null : encrypt(body.token, encryptionKey)
      const now = new Date().toISOString()
      const updated = await queries.communityPushDevice.updatePushDeviceLiveActivityTokens(
        getPrimaryDb(c.env.DB),
        {
          userId: auth.userId,
          installationId: body.installationId,
          ...(body.kind === "start"
            ? { startTokenEncrypted: tokenValue }
            : { pushTokenEncrypted: tokenValue }),
          now,
        },
      )
      if (!updated) return c.json({ error: "device not found" }, 404, NO_STORE_HEADERS)
      return c.json({ ok: true }, 200, NO_STORE_HEADERS)
    },
  )
  .post("/direct-reply", async (c) => {
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const ipRate = await checkRateLimit(c.env, "community:directReplyIp", ipKey)
    if (!ipRate.allowed) {
      return c.json({ error: "rate limit exceeded" }, 429, {
        ...NO_STORE_HEADERS,
        "Retry-After": String(ipRate.retryAfterSec),
      })
    }

    const authHeader = c.req.raw.headers.get("Authorization")
    const bearerMatch = authHeader ? DIRECT_REPLY_BEARER_RE.exec(authHeader) : null
    const rawInstallationId = c.req.raw.headers.get(PUSH_INSTALLATION_ID_HEADER)?.trim() ?? ""
    const parsedInstallationId = notificationDeviceInstallationIdSchema.safeParse(rawInstallationId)
    if (!bearerMatch || !parsedInstallationId.success) {
      return c.json({ error: "unauthorized" }, 401, NO_STORE_HEADERS)
    }

    const db = getPrimaryDb(c.env.DB)
    const tokenHash = await hashProviderToken(bearerMatch[1]!)
    const authedDevice = await queries.communityPushDevice.authenticateDirectReplyDevice(db, {
      installationId: parsedInstallationId.data,
      tokenHash,
    })
    if (!authedDevice) {
      return c.json({ error: "unauthorized" }, 401, NO_STORE_HEADERS)
    }

    const rate = await checkRateLimit(c.env, "community:directReply", authedDevice.userId)
    if (!rate.allowed) {
      return c.json({ error: "rate limit exceeded" }, 429, {
        ...NO_STORE_HEADERS,
        "Retry-After": String(rate.retryAfterSec),
      })
    }

    const [rawBody, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    const parsedBody = notificationDirectReplySchema.safeParse(rawBody)
    if (!parsedBody.success) {
      return c.json({ error: "invalid request body" }, 400, NO_STORE_HEADERS)
    }

    if (
      await queries.communityNotificationTarget.isOwnedBotDmChannel(
        db,
        parsedBody.data.targetId,
        authedDevice.userId,
      )
    ) {
      const fetched = await fetchUserOwnerSecurity<{ inventory?: unknown }>(
        c.env,
        authedDevice.userId,
        "inventory",
      )
      const inv =
        fetched.ok && fetched.data && typeof fetched.data === "object" && !Array.isArray(fetched.data)
          ? fetched.data.inventory
          : null
      const validInv = Boolean(inv && typeof inv === "object" && !Array.isArray(inv))
      const rootKeyId = validInv ? (inv as { rootKeyId?: unknown }).rootKeyId : undefined
      const protectionEnabled =
        !validInv || (typeof rootKeyId === "string" && rootKeyId.trim().length > 0)
      if (protectionEnabled) {
        return c.json(
          { error: "open app to reply when device protection is enabled", code: "OWNER_AUTH_REQUIRED" },
          428,
          NO_STORE_HEADERS,
        )
      }
    }

    const sendRes = await handleHumanSend(
      makeMessageSendDeps(c, db),
      authedDevice.userId,
      { id: parsedBody.data.targetId },
      {
        content: parsedBody.data.content,
        ...(parsedBody.data.clientNonce ? { nonce: parsedBody.data.clientNonce } : {}),
      },
      COMMUNITY_RESOURCE_CONTRACT_VERSION,
    )
    if (!sendRes.ok) {
      const errorRes = new Response(sendRes.body, sendRes)
      errorRes.headers.set("Cache-Control", "private, no-store")
      return errorRes
    }

    const posted = (await sendRes.clone().json().catch(() => null)) as {
      message?: { id?: string; seq?: number }
      deduped?: boolean
    } | null
    const seq = posted?.message?.seq
    if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0) {
      const execCtx = tryGetExecutionCtx(c)
      enqueueMobilePushDismissBestEffort(
        {
          env: c.env,
          headers: c.req.raw.headers,
          ...(execCtx ? { waitUntil: (promise) => execCtx.waitUntil(promise) } : {}),
        },
        {
          viewerUserId: authedDevice.userId,
          targetId: parsedBody.data.targetId,
          readThroughSeq: seq,
        },
      )
    }

    return c.json(
      {
        ok: true,
        messageId: posted?.message?.id ?? null,
        seq: seq ?? null,
        deduped: posted?.deduped === true,
      },
      sendRes.status === 201 ? 201 : 200,
      NO_STORE_HEADERS,
    )
  })
  .delete("/devices/:installationId", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (c.req.raw.headers.has("Authorization")) return c.json({ error: "unauthorized" }, 401)
    if (actor.kind !== "human") return c.json({ error: "forbidden" }, 403)
    if (!isCookieHumanSameOrigin(c.req.raw)) return c.json({ error: "forbidden" }, 403)

    const rawInstallationId = c.req.param("installationId")
    if (!rawInstallationId) return c.json({ error: "installation id is required" }, 400)

    let installationId: string
    try {
      installationId = decodeURIComponent(rawInstallationId)
    } catch {
      return c.json({ error: "invalid installation id" }, 400)
    }

    const parsedInstallationId = notificationDeviceInstallationIdSchema.safeParse(installationId)
    if (!parsedInstallationId.success) {
      return c.json({ error: "invalid installation id" }, 400)
    }

    let providerTokenHash: string | undefined
    let previousProviderTokenHash: string | undefined
    const rawBody = await c.req.raw.text()
    if (rawBody.trim().length > 0) {
      let json: unknown
      try {
        json = JSON.parse(rawBody)
      } catch {
        return c.json({ error: "invalid json" }, 400)
      }
      const parsedBody = notificationDeviceUnregistrationSchema.safeParse(json)
      if (!parsedBody.success) {
        return c.json({ error: "invalid request body" }, 400)
      }
      ;[providerTokenHash, previousProviderTokenHash] = await Promise.all([
        parsedBody.data.providerToken
          ? hashProviderToken(parsedBody.data.providerToken)
          : undefined,
        parsedBody.data.previousProviderToken
          ? hashProviderToken(parsedBody.data.previousProviderToken)
          : undefined,
      ])
    }

    await queries.communityPushDevice.disablePushDevice(getPrimaryDb(c.env.DB), {
      userId: actor.userId,
      installationId: parsedInstallationId.data,
      ...(providerTokenHash ? { providerTokenHash } : {}),
      ...(previousProviderTokenHash ? { previousProviderTokenHash } : {}),
      now: new Date().toISOString(),
    })

    return new Response(null, { status: 204 })
  })
