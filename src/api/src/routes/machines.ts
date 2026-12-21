import { Hono } from "hono"
import type { AppEnv } from "../types"
import { machineControlRoutes } from "./machines/control"
import { machineCoreRoutes } from "./machines/core"
import { machineLivePreviewRoutes } from "./machines/live-preview"
import { machineRemoteClonesRoutes } from "./machines/remote-clones"

export const machinesRoutes = new Hono<AppEnv>()
  .route("/", machineCoreRoutes)
  .route("/", machineControlRoutes)
  .route("/", machineLivePreviewRoutes)
  .route("/", machineRemoteClonesRoutes)
