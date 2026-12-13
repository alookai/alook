import { Hono } from "hono"
import { requireCommunityActor } from "../middleware/auth"
import { getDb } from "../services/db"
import { listBotServerChannels } from "../services/list-channels"
import type { AppEnv } from "../types"

export const serversRoutes = new Hono<AppEnv>().get(
  "/channels",
  requireCommunityActor({ allowInactiveBot: true }),
  async (c) => {
    const actor = c.get("actor")!
    if (actor.kind !== "bot") {
      return c.json({ error: "not found" }, 404)
    }
    const summary = await listBotServerChannels(getDb(c.env.DB), actor.userId)
    return c.json(summary, 200)
  },
)
