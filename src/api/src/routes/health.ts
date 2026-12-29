import { Hono, type Context } from "hono"
import {
  getApiHealthPayload,
  getApiPublicProbe,
  getApiReadiness,
} from "../services/health"
import type { ApiPublicHealthProbe, AppEnv } from "../types"

async function handlePublicProbe(
  c: Context<AppEnv>,
  probe: ApiPublicHealthProbe,
): Promise<Response> {
  const result = await getApiPublicProbe(c.env, probe)
  c.header("Cache-Control", "no-store")
  return c.json(result.body, result.status)
}

export const healthRoutes = new Hono<AppEnv>()
  .get("/", (c) => {
    c.header("Cache-Control", "no-store")
    return c.json(getApiHealthPayload(), 200)
  })
  .get("/ready", async (c) => {
    const result = await getApiReadiness(c.env)
    c.header("Cache-Control", "no-store")
    return c.json(result.body, result.status)
  })
  .get("/core", (c) => handlePublicProbe(c, "core"))
  .get("/realtime", (c) => handlePublicProbe(c, "realtime"))
  .get("/auth", (c) => handlePublicProbe(c, "auth"))
  .get("/messaging", (c) => handlePublicProbe(c, "messaging"))
