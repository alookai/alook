import { Hono } from "hono"
import { maintainAccounts } from "../services/account-maintenance/maintain"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

export const internalRoutes = new Hono<AppEnv>()
  .post("/account-maintenance", async (c) => {
    if (c.req.header("X-Alook-Internal") !== "1") {
      return new Response(null, { status: 404 })
    }
    await maintainAccounts(c.env, tryGetExecutionCtx(c))
    return Response.json({ ok: true })
  })
