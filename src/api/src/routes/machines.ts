import { Hono } from "hono"
import type { AppEnv } from "../types"
import { machineAutoPairRoutes } from "./machines/auto-pair"
import { machineControlRoutes } from "./machines/control"
import { machineCoreRoutes } from "./machines/core"
import { machineRemoteClonesRoutes } from "./machines/remote-clones"

export const machinesRoutes = new Hono<AppEnv>()
  .route("/", machineAutoPairRoutes)
  .route("/", machineCoreRoutes)
  .route("/", machineControlRoutes)
  .route("/", machineRemoteClonesRoutes)
