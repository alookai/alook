import { queries } from "@alook/shared/db"
import { encrypt } from "@alook/shared/crypto"
import { Hono } from "hono"
import { requireCommunityActor, requireCookieHumanAuth } from "../middleware/auth"
import { validateJson } from "../middleware/validation"
import { getPrimaryDb } from "../services/db"
import { checkRateLimit } from "../services/rate-limit"
import {
  hashProviderToken,
  notificationDeviceInstallationIdSchema,
  notificationDeviceRegistrationSchema,
  notificationDeviceUnregistrationSchema,
} from "../services/misc-domain"
import { isCookieHumanSameOrigin } from "../services/session-auth"
import type { AppEnv } from "../types"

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

      const result = await queries.communityPushDevice.registerPushDevice(getPrimaryDb(c.env.DB), {
        userId: auth.userId,
        installationId: body.installationId,
        platform: body.platform,
        providerEnvironment: body.providerEnvironment,
        providerTokenEncrypted: encrypt(body.providerToken, encryptionKey),
        providerTokenHash,
        previousProviderTokenHash,
        appVersion: body.appVersion,
        now,
      })

      if (!result.ok) return c.json({ error: "device ownership conflict" }, 409)
      return c.json({ device: result.device }, 200)
    },
  )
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
