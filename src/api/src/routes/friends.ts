import { Hono } from "hono"
import type { AppEnv } from "../types"
import { friendsMutationRoutes } from "./friends/mutations"
import { friendsReadRoutes } from "./friends/reads"

export const friendsRoutes = new Hono<AppEnv>()
  .route("/", friendsReadRoutes)
  .route("/", friendsMutationRoutes)
