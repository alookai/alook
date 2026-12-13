import { Hono } from "hono"
import { communityResponseMiddleware } from "./middleware/community-contract"
import { apiErrorHandler, requestIdMiddleware } from "./middleware/error-handler"
import { privateMediaCacheMiddleware } from "./middleware/private-media-cache"
import { attachmentsRoutes } from "./routes/attachments"
import { botsRoutes } from "./routes/bots"
import { channelsRoutes } from "./routes/channels"
import { friendsRoutes } from "./routes/friends"
import { healthRoutes } from "./routes/health"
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

export type AppType = typeof app
export { app }
