import { Hono } from "hono"
import type { AppEnv } from "../types"
import { automationAccessCodeRoutes } from "./automation/access-codes"
import { automationOperationRoutes } from "./automation/operations"

export const automationRoutes = new Hono<AppEnv>()
  .route("/", automationAccessCodeRoutes)
  .route("/", automationOperationRoutes)
