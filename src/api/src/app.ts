import { Hono } from "hono"
import { communityResponseMiddleware } from "./middleware/community-contract"
import { apiErrorHandler, requestIdMiddleware } from "./middleware/error-handler"
import { privateMediaCacheMiddleware } from "./middleware/private-media-cache"
import { analyticsEventsRoutes } from "./routes/analytics-events"
import { clientErrorsRoutes } from "./routes/client-errors"
import { attachmentsRoutes } from "./routes/attachments"
import { attachmentPreviewRoutes } from "./routes/attachment-preview"
import { authRoutes } from "./routes/auth"
import { automationRoutes } from "./routes/automation"
import { billingRoutes } from "./routes/billing"
import { botsRoutes } from "./routes/bots"
import { emailOAuthRoutes } from "./routes/bots/email-oauth"
import { channelsRoutes } from "./routes/channels"
import { daemonRoutes } from "./routes/daemon"
import { friendsRoutes } from "./routes/friends"
import { healthRoutes } from "./routes/health"
import { internalRoutes } from "./routes/internal"
import { invitesRoutes } from "./routes/invites"
import { machinesRoutes } from "./routes/machines"
import { ownerSecurityRoutes } from "./routes/machines/owner-security"
import { memesRoutes } from "./routes/memes"
import { nativeOauthWebRoutes } from "./routes/native-oauth-web"
import { runtimesRoutes } from "./routes/runtimes"
import { newsletterRoutes, pricingRoutes, privacyRoutes } from "./routes/marketing"
import { messagesRoutes } from "./routes/messages"
import {
  analyticsRoutes,
  channelRefRoutes,
  diagnosticsRoutes,
  platformRoutes,
  shareImageRoutes,
} from "./routes/misc"
import { notificationsDevicesRoutes } from "./routes/notifications-devices"
import { pagesRoutes } from "./routes/pages"
import { publicPagesRoutes } from "./routes/public-pages"
import { publicShareRoutes } from "./routes/public-share"
import { publicSpotlightsRoutes } from "./routes/public-spotlights"
import { publicThemePacksRoutes } from "./routes/public-theme-packs"
import {
  daemonLatestVersionRoutes,
  desktopUpdateRoutes,
  releasesSyncRoutes,
} from "./routes/releases"
import { scheduleRoutes } from "./routes/schedule"
import { serversRoutes } from "./routes/servers"
import { stripeWebhookRoutes } from "./routes/stripe-webhook"
import { usersRoutes } from "./routes/users"
import { webhooksRoutes } from "./routes/webhooks"
import { wsTokenRoutes } from "./routes/ws-token"
import type { AppEnv } from "./types"

const apiApp = new Hono<AppEnv>()
  .use("/community/*", privateMediaCacheMiddleware)
  .use("/community/*", communityResponseMiddleware)
  .route("/health", healthRoutes)
  .route("/analytics", analyticsEventsRoutes)
  .route("/client-errors", clientErrorsRoutes)
  .route("/auth", authRoutes)
  .route("/ws", wsTokenRoutes)
  .route("/community/channels", attachmentsRoutes)
  .route("/community/channels", channelsRoutes)
  .route("/community/messages", messagesRoutes)
  .route("/community/users", usersRoutes)
  .route("/community/servers", serversRoutes)
  .route("/community/friends", friendsRoutes)
  .route("/community/bots", botsRoutes)
  .route("/community/email/oauth", emailOAuthRoutes)
  .route("/community/daemon", daemonRoutes)
  .route("/community/machines", machinesRoutes)
  .route("/community/owner-security", ownerSecurityRoutes)
  .route("/community/runtimes", runtimesRoutes)
  .route("/community/automation", automationRoutes)
  .route("/community/invites", invitesRoutes)
  .route("/community/notifications", notificationsDevicesRoutes)
  .route("/community/schedule", scheduleRoutes)
  .route("/community/channel-ref", channelRefRoutes)
  .route("/community/share-image", shareImageRoutes)
  .route("/community/analytics", analyticsRoutes)
  .route("/community/diagnostics", diagnosticsRoutes)
  .route("/community/platform", platformRoutes)
  .route("/community/pages", pagesRoutes)
  .route("/community/memes", memesRoutes)
  .route("/community/billing", billingRoutes)
  .route("/public/pages", publicPagesRoutes)
  .route("/public/spotlights", publicSpotlightsRoutes)
  .route("/public/theme-packs", publicThemePacksRoutes)
  .route("/stripe", stripeWebhookRoutes)
  .route("/webhooks", webhooksRoutes)
  .route("/daemon", daemonLatestVersionRoutes)
  .route("/desktop", desktopUpdateRoutes)
  .route("/releases", releasesSyncRoutes)
  .route("/newsletter", newsletterRoutes)
  .route("/pricing", pricingRoutes)
  .route("/privacy", privacyRoutes)
  .route("/internal", internalRoutes)

const app = new Hono<AppEnv>()
  .onError(apiErrorHandler)
  .use("*", requestIdMiddleware)
  .route("/api", apiApp)
  .route("/p", publicShareRoutes)
  .route("/auth/native", nativeOauthWebRoutes)
  .route("/c/preview", attachmentPreviewRoutes)

export type AppType = typeof app
export { app }
