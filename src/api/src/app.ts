import { Hono } from "hono"
import { communityResponseMiddleware } from "./middleware/community-contract"
import { apiErrorHandler, requestIdMiddleware } from "./middleware/error-handler"
import { privateMediaCacheMiddleware } from "./middleware/private-media-cache"
import { attachmentsRoutes } from "./routes/attachments"
import { friendsRoutes } from "./routes/friends"
import { healthRoutes } from "./routes/health"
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
  .route("/community/users", usersRoutes)
  .route("/community/servers", serversRoutes)
  .route("/community/friends", friendsRoutes)

export type AppType = typeof app
export { app }
