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

const deletionBodySchema = z
  .object({
    otp: z.string().regex(/^\d{6}$/u),
  })
  .strict()

function deletionErrorResponse(error: string, status: number): Response {
  return Response.json(
    { error },
    { status, headers: { "Cache-Control": "no-store, max-age=0" } },
  )
}

export const usersAccountDeletionRoutes = new Hono<AppEnv>()
  .post("/me/account-deletion/code", requireCookieHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const result = await sendDeletionCode(getPrimaryDb(c.env.DB), c.env, {
      userId: auth.userId,
      email: auth.email,
    })

    if (result.kind === "rate_limited") {
      return Response.json(
        { error: "RATE_LIMITED" },
        {
          status: 429,
          headers: {
            "Cache-Control": "no-store, max-age=0",
            "Retry-After": String(result.retryAfter),
          },
        },
      )
    }
    if (result.kind === "send_failed") {
      return deletionErrorResponse("CODE_SEND_FAILED", 503)
    }
    return Response.json(
      {
        ok: true,
        expires_in: result.expiresIn,
        resend_after: result.resendAfter,
      },
      { status: 200, headers: { "Cache-Control": "no-store, max-age=0" } },
    )
  })
  .post("/me/account-deletion", requireCookieHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    let input: z.infer<typeof deletionBodySchema>
    try {
      input = deletionBodySchema.parse(await c.req.raw.json())
    } catch {
      return deletionErrorResponse("INVALID_OTP", 400)
    }

    const db = getPrimaryDb(c.env.DB)
    const verification = await verifyDeletionCode(db, {
      userId: auth.userId,
      email: auth.email,
      otp: input.otp,
    })
    if (verification.kind === "invalid") return deletionErrorResponse("INVALID_OTP", 400)
    if (verification.kind === "expired") return deletionErrorResponse("OTP_EXPIRED", 400)
    if (verification.kind === "too_many_attempts") {
      return deletionErrorResponse("TOO_MANY_ATTEMPTS", 403)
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
      return deletionErrorResponse("ACCOUNT_DELETION_FAILED", 503)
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
