import { Hono } from "hono"
import { communityResponseMiddleware } from "./middleware/community-contract"
import { apiErrorHandler, requestIdMiddleware } from "./middleware/error-handler"
import { privateMediaCacheMiddleware } from "./middleware/private-media-cache"
import { attachmentsRoutes } from "./routes/attachments"
import { authRoutes } from "./routes/auth"
import { billingRoutes } from "./routes/billing"
import { friendsRoutes } from "./routes/friends"
import { healthRoutes } from "./routes/health"
import { internalRoutes } from "./routes/internal"
import { newsletterRoutes, pricingRoutes, privacyRoutes } from "./routes/marketing"
import { pagesRoutes } from "./routes/pages"
import { publicPagesRoutes } from "./routes/public-pages"
import {
  daemonLatestVersionRoutes,
  desktopUpdateRoutes,
  releasesSyncRoutes,
} from "./routes/releases"
import { serversRoutes } from "./routes/servers"
import { stripeWebhookRoutes } from "./routes/stripe-webhook"
import { usersRoutes } from "./routes/users"
import { webhooksRoutes } from "./routes/webhooks"
import { wsTokenRoutes } from "./routes/ws-token"
import type { AppEnv } from "./types"

const app = new Hono<AppEnv>()
  .basePath("/api")
  .onError(apiErrorHandler)
  .use("*", requestIdMiddleware)
  .use("/community/*", privateMediaCacheMiddleware)
  .use("/community/*", communityResponseMiddleware)
  .route("/health", healthRoutes)
  .route("/auth", authRoutes)
  .route("/ws", wsTokenRoutes)
  .route("/community/channels", attachmentsRoutes)
  .route("/community/users", usersRoutes)
  .route("/community/servers", serversRoutes)
  .route("/community/friends", friendsRoutes)
  .route("/community/pages", pagesRoutes)
  .route("/community/billing", billingRoutes)
  .route("/public/pages", publicPagesRoutes)
  .route("/stripe", stripeWebhookRoutes)
  .route("/webhooks", webhooksRoutes)
  .route("/daemon", daemonLatestVersionRoutes)
  .route("/desktop", desktopUpdateRoutes)
  .route("/releases", releasesSyncRoutes)
  .route("/newsletter", newsletterRoutes)
  .route("/pricing", pricingRoutes)
  .route("/privacy", privacyRoutes)
  .route("/internal", internalRoutes)

export type AppType = typeof app
export { app }
