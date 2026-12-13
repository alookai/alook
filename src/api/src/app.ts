import { Hono } from "hono"
import { communityContractMiddleware } from "./middleware/community-contract"
import { apiErrorHandler, requestIdMiddleware } from "./middleware/error-handler"
import { healthRoutes } from "./routes/health"
import type { AppEnv } from "./types"

const app = new Hono<AppEnv>()
  .basePath("/api")
  .onError(apiErrorHandler)
  .use("*", requestIdMiddleware)
  .use("/community/*", communityContractMiddleware)
  .route("/health", healthRoutes)

export type AppType = typeof app
export { app }
