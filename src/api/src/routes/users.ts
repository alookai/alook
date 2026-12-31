import { Hono } from "hono"
import { requireHumanAuth } from "../middleware/auth"
import { getPrimaryDb } from "../services/db"
import { getAccountReadState, parseSinceRevision } from "../services/read-state"
import type { AppEnv } from "../types"
import { usersAccountDeletionRoutes } from "./users/account-deletion"
import { usersDmsRoutes } from "./users/dms"
import { usersInboxRoutes } from "./users/inbox"
import { usersNotificationsRoutes } from "./users/notifications"
import { usersProfileAndPeersRoutes } from "./users/profile-and-peers"
import { usersSpotlightsRoutes } from "./users/spotlights"

export const usersRoutes = new Hono<AppEnv>()
  .get("/me/read-state", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const sinceRevision = parseSinceRevision(c.req.query("sinceRevision"))
    const snapshot = await getAccountReadState(db, auth.userId, sinceRevision)
    return c.json(snapshot, 200)
  })
  .route("/", usersAccountDeletionRoutes)
  .route("/", usersDmsRoutes)
  .route("/", usersInboxRoutes)
  .route("/", usersNotificationsRoutes)
  .route("/", usersProfileAndPeersRoutes)
  .route("/", usersSpotlightsRoutes)
