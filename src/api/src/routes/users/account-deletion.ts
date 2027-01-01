import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { z } from "zod"
import { requireCookieHumanAuth } from "../../middleware/auth"
import { executeAccountDeletion } from "../../services/account-deletion"
import {
  restoreVerifiedDeletionCode,
  sendDeletionCode,
  verifyDeletionCode,
} from "../../services/account-deletion-challenge"
import { apiErrorResponse } from "../../services/api-error"
import { getPrimaryDb } from "../../services/db"
import {
  notificationDeviceInstallationIdSchema,
  PUSH_INSTALLATION_ID_HEADER,
} from "../../services/misc-domain"
import {
  buildClearAuthCookies,
  buildClearSessionDataCookies,
} from "../../services/session-auth"
import type { AppEnv } from "../../types"
import { tryGetExecutionCtx } from "../route-helpers"

const NO_STORE_HEADERS = { "Cache-Control": "no-store, max-age=0" } as const

const deletionBodySchema = z
  .object({
    otp: z.string().regex(/^\d{6}$/u),
  })
  .strict()

export const usersAccountDeletionRoutes = new Hono<AppEnv>()
  .post("/me/account-deletion/code", requireCookieHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const result = await sendDeletionCode(getPrimaryDb(c.env.DB), c.env, {
      userId: auth.userId,
      email: auth.email,
    })

    if (result.kind === "rate_limited") {
      return apiErrorResponse(
        429,
        "rate_limited",
        "Too many deletion code requests",
        undefined,
        {
          ...NO_STORE_HEADERS,
          "Retry-After": String(result.retryAfter),
        },
      )
    }
    if (result.kind === "send_failed") {
      return apiErrorResponse(
        503,
        "code_send_failed",
        "Could not send verification code",
        undefined,
        NO_STORE_HEADERS,
      )
    }
    return Response.json(
      {
        ok: true,
        expires_in: result.expiresIn,
        resend_after: result.resendAfter,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    )
  })
  .post("/me/account-deletion", requireCookieHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    let input: z.infer<typeof deletionBodySchema>
    try {
      input = deletionBodySchema.parse(await c.req.raw.json())
    } catch {
      return apiErrorResponse(400, "invalid_otp", "Invalid verification code", undefined, NO_STORE_HEADERS)
    }

    const db = getPrimaryDb(c.env.DB)
    const verification = await verifyDeletionCode(db, {
      userId: auth.userId,
      email: auth.email,
      otp: input.otp,
    })
    if (verification.kind === "invalid") {
      return apiErrorResponse(400, "invalid_otp", "Invalid verification code", undefined, NO_STORE_HEADERS)
    }
    if (verification.kind === "expired") {
      return apiErrorResponse(400, "otp_expired", "Verification code expired", undefined, NO_STORE_HEADERS)
    }
    if (verification.kind === "too_many_attempts") {
      return apiErrorResponse(403, "too_many_attempts", "Too many verification attempts", undefined, NO_STORE_HEADERS)
    }

    const deletion = await executeAccountDeletion(db, c.env, tryGetExecutionCtx(c), auth.userId)
    if (deletion.kind === "failed") {
      const liveUser = await queries.user
        .getUserInternal(getPrimaryDb(c.env.DB), auth.userId)
        .catch(() => null)
      if (liveUser) {
        await restoreVerifiedDeletionCode(getPrimaryDb(c.env.DB), verification.challenge).catch(
          () => {},
        )
      }
      return apiErrorResponse(
        503,
        "account_deletion_failed",
        "Account deletion failed",
        undefined,
        NO_STORE_HEADERS,
      )
    }

    const rawInstallationId = c.req.raw.headers.get(PUSH_INSTALLATION_ID_HEADER)?.trim()
    if (rawInstallationId) {
      const parsedInstallationId =
        notificationDeviceInstallationIdSchema.safeParse(rawInstallationId)
      if (parsedInstallationId.success) {
        await queries.communityPushDevice
          .disablePushDevice(getPrimaryDb(c.env.DB), {
            userId: auth.userId,
            installationId: parsedInstallationId.data,
            now: new Date().toISOString(),
          })
          .catch(() => {})
      }
    }

    const response = Response.json(
      { ok: true, ...(deletion.kind === "pending" ? { pending: true } : {}) },
      {
        status: deletion.kind === "pending" ? 202 : 200,
        headers: { "Cache-Control": "no-store, max-age=0" },
      },
    )
    const cookiesToClear = new Set([
      ...buildClearAuthCookies(true),
      ...buildClearSessionDataCookies(c.req.raw),
    ])
    for (const cookie of cookiesToClear) {
      response.headers.append("Set-Cookie", cookie)
    }
    return response
  })
