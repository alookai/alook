import { Hono } from "hono"
import { communityResponseMiddleware } from "./middleware/community-contract"
import { apiErrorHandler, requestIdMiddleware } from "./middleware/error-handler"
import { privateMediaCacheMiddleware } from "./middleware/private-media-cache"
import { attachmentsRoutes } from "./routes/attachments"
import { automationRoutes } from "./routes/automation"
import { botsRoutes } from "./routes/bots"
import { channelsRoutes } from "./routes/channels"
import { daemonRoutes } from "./routes/daemon"
import { friendsRoutes } from "./routes/friends"
import { healthRoutes } from "./routes/health"
import { machinesRoutes } from "./routes/machines"
import { messagesRoutes } from "./routes/messages"
import { serversRoutes } from "./routes/servers"
import { usersRoutes } from "./routes/users"
import type { AppEnv } from "./types"

const app = new Hono<AppEnv>()
  .basePath("/api")
  .onError(apiErrorHandler)
  .use("*", requestIdMiddleware)
  .use("/community/*", privateMediaCacheMiddleware)
  .use("/community/*", communityResponseMiddleware)
  .route("/health", healthRoutes)
  .route("/community/channels", attachmentsRoutes)
  .route("/community/channels", channelsRoutes)
  .route("/community/messages", messagesRoutes)
  .route("/community/users", usersRoutes)
  .route("/community/servers", serversRoutes)
  .route("/community/friends", friendsRoutes)
  .route("/community/bots", botsRoutes)
  .route("/community/daemon", daemonRoutes)
  .route("/community/machines", machinesRoutes)
  .route("/community/automation", automationRoutes)

export type AppType = typeof app
export { app }
