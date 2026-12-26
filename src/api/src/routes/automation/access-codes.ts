import {
  AutomationAccessCodeCreateSchema,
  AutomationAccessCodeUpdateSchema,
  OnboardingSdkPermissionError,
  SDK_WS_SESSION_PREFIX,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { type Context, Hono } from "hono"
import {
  requireAutomationExpiryAuth,
  requireAutomationManagementAuth,
} from "../../middleware/auth"
import { validateJson } from "../../middleware/validation"
import { hashAutomationSecret, newAutomationSecret } from "../../services/automation-crypto"
import { getPrimaryDb } from "../../services/db"
import { revokeUserSessionsInWsDo } from "../../services/ws-do-client"
import type { AppEnv } from "../../types"
import { tryGetExecutionCtx } from "../route-helpers"

function revokeSdkWsSockets(c: Context<AppEnv>, userId: string, codeId: string) {
  const work = revokeUserSessionsInWsDo(c.env, userId, `${SDK_WS_SESSION_PREFIX}${codeId}`)
  tryGetExecutionCtx(c)?.waitUntil(work)
}

export const automationAccessCodeRoutes = new Hono<AppEnv>()
  .get("/access-codes", requireAutomationManagementAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const accessCodes = await queries.automation.listAccessCodes(
      getPrimaryDb(c.env.DB),
      human.userId,
    )
    return c.json({ accessCodes }, 200)
  })
  .post(
    "/access-codes",
    requireAutomationManagementAuth(),
    validateJson(AutomationAccessCodeCreateSchema),
    async (c) => {
      const human = c.get("humanAuth")!
      const body = c.req.valid("json")
      const secret = newAutomationSecret()
      const accessCode = await queries.automation.createAccessCode(
        getPrimaryDb(c.env.DB),
        human.userId,
        body,
        await hashAutomationSecret(secret),
      )
      return c.json({ accessCode, secret }, 201, { "Cache-Control": "no-store" })
    },
  )
  .patch(
    "/access-codes/:codeId",
    requireAutomationManagementAuth(),
    validateJson(AutomationAccessCodeUpdateSchema),
    async (c) => {
      const human = c.get("humanAuth")!
      const body = c.req.valid("json")
      const codeId = c.req.param("codeId")
      let accessCode: Awaited<ReturnType<typeof queries.automation.updateAccessCode>>
      try {
        accessCode = await queries.automation.updateAccessCode(
          getPrimaryDb(c.env.DB),
          human.userId,
          codeId,
          body,
        )
      } catch (error) {
        if (error instanceof OnboardingSdkPermissionError) {
          return c.json({ error: error.message }, 400)
        }
        throw error
      }
      if (accessCode && (body.permissions !== undefined || body.expiresIn !== undefined)) {
        revokeSdkWsSockets(c, human.userId, codeId)
      }
      return accessCode
        ? c.json({ accessCode }, 200)
        : c.json({ error: "Access code not found" }, 404)
    },
  )
  .delete("/access-codes/:codeId", requireAutomationManagementAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const codeId = c.req.param("codeId")
    const deleted = await queries.automation.deleteAccessCode(
      getPrimaryDb(c.env.DB),
      human.userId,
      codeId,
    )
    if (deleted) revokeSdkWsSockets(c, human.userId, codeId)
    return deleted
      ? c.json({ deleted: true }, 200)
      : c.json({ error: "Access code not found" }, 404)
  })
  .post("/expire", requireAutomationExpiryAuth(), async (c) => {
    const expiry = c.get("automationExpiryAuth")!
    try {
      const expired = await queries.automation.expireAccessCode(
        getPrimaryDb(c.env.DB),
        expiry.secretHash,
      )
      if (expired) revokeSdkWsSockets(c, expired.ownerId, expired.id)
      return expired
        ? c.json({ expired: true }, 200, { "Cache-Control": "no-store" })
        : c.json(
            { error: "Invalid or unauthorized access code" },
            401,
            { "Cache-Control": "no-store" },
          )
    } catch {
      return c.json({ error: "Automation expiration unavailable" }, 503)
    }
  })
