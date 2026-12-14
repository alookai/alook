import { Hono } from "hono"
import type { AppEnv } from "../types"
import { serverChannelsAndCategoriesRoutes } from "./servers/channels-and-categories"
import { serverCoreRoutes } from "./servers/core"
import { serverInvitesAndIconRoutes } from "./servers/invites-and-icon"
import { serverMembersAndBansRoutes } from "./servers/members-and-bans"
import {
  serverPreferencesAndOnboardRoutes,
  serverSetupRequestRoutes,
} from "./servers/preferences-and-setup"
import { serverPresenceRoutes } from "./servers/presence"

export const serversRoutes = new Hono<AppEnv>()
  .route("/", serverSetupRequestRoutes)
  .route("/", serverCoreRoutes)
  .route("/", serverChannelsAndCategoriesRoutes)
  .route("/", serverMembersAndBansRoutes)
  .route("/", serverInvitesAndIconRoutes)
  .route("/", serverPreferencesAndOnboardRoutes)
  .route("/", serverPresenceRoutes)
