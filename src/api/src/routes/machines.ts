import { Hono } from "hono"
import type { AppEnv } from "../types"
import { machineControlRoutes } from "./machines/control"
import { machineCoreRoutes } from "./machines/core"

export const machinesRoutes = new Hono<AppEnv>()
  .route("/", machineCoreRoutes)
  .route("/", machineControlRoutes)
