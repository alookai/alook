import { AutomationAccessCodeCreateSchema, AutomationAccessCodeUpdateSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import {
  requireAutomationExpiryAuth,
  requireAutomationManagementAuth,
} from "../../middleware/auth"
import { validateJson } from "../../middleware/validation"
import { hashAutomationSecret, newAutomationSecret } from "../../services/automation-crypto"
import { getPrimaryDb } from "../../services/db"
import type { AppEnv } from "../../types"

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
      const accessCode = await queries.automation.updateAccessCode(
        getPrimaryDb(c.env.DB),
        human.userId,
        c.req.param("codeId"),
        body,
      )
      return accessCode
        ? c.json({ accessCode }, 200)
        : c.json({ error: "Access code not found" }, 404)
    },
  )
  .delete("/access-codes/:codeId", requireAutomationManagementAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const deleted = await queries.automation.deleteAccessCode(
      getPrimaryDb(c.env.DB),
      human.userId,
      c.req.param("codeId"),
    )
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
