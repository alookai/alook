import { Hono } from "hono"
import type { AppEnv } from "../types"
import { daemonDiagnosticsAndImRoutes } from "./daemon/diagnostics-and-im"
import { daemonLifecycleRoutes } from "./daemon/lifecycle"

export const daemonRoutes = new Hono<AppEnv>()
  .route("/", daemonLifecycleRoutes)
  .route("/", daemonDiagnosticsAndImRoutes)
