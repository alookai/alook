"use client"

import { configureClientErrorBuildId } from "@alook/shared/client-errors/collector"
import { WEB_BUILD_ID } from "./web-build"

configureClientErrorBuildId(WEB_BUILD_ID)

export {
  installGlobalClientErrorListeners,
  recordClientErrorBreadcrumb,
  reportClientError,
  resetClientErrorTelemetryForTests,
} from "@alook/shared/client-errors/collector"
