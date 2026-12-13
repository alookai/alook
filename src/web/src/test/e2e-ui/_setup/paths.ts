import { resolve } from "path"

// Playwright's config/test loader transpiles to CommonJS, so `__dirname` is
// available here (not `import.meta.dirname`).
// This file lives at src/web/src/test/e2e-ui/_setup/paths.ts.
// Six levels up reaches the monorepo root (…/alook).
export const REPO_ROOT = resolve(__dirname, "../../../../../..")
export const AUTH_DIR = resolve(__dirname, "../.auth")
export const MANIFEST_PATH = resolve(AUTH_DIR, "manifest.json")
export const SERVICE_LOG_DIR = resolve(REPO_ROOT, "src/web/e2e-service-logs")
export const SERVICE_STATE_PATH = resolve(AUTH_DIR, "service-state.json")
export const SERVICE_FAILURE_CLAIM_PATH = resolve(AUTH_DIR, "service-failure-claimed")

export const SINGLE_RUNTIME = true
export const WEB_URL = process.env.ALOOK_SERVER_URL || "http://localhost:3000"
export const API_URL = process.env.DEV_API_URL || "http://localhost:8791"
export const QUEUE_URL = "http://localhost:8790"

export function resolveWsUrl({
  webUrl,
  explicitWsUrl,
  singleRuntime,
}: {
  webUrl: string
  explicitWsUrl?: string
  singleRuntime: boolean
}): string {
  if (explicitWsUrl) {
    if (singleRuntime && new URL(explicitWsUrl).href.replace(/\/$/, "") !== new URL(webUrl).href.replace(/\/$/, "")) {
      throw new Error("UI E2E WS URL must match the Web ingress; remove the split DEV_WS_DO_URL override")
    }
    return explicitWsUrl
  }
  return singleRuntime ? webUrl : "http://localhost:8789"
}

export function resolveMachineWsUrl({
  wsUrl,
  singleRuntime,
}: {
  wsUrl: string
  singleRuntime: boolean
}): string {
  const baseUrl = wsUrl.replace(/\/$/, "")
  return singleRuntime ? `${baseUrl}/api/ws/community-machine` : baseUrl
}

export const WS_URL = resolveWsUrl({
  webUrl: WEB_URL,
  explicitWsUrl: process.env.DEV_WS_DO_URL,
  singleRuntime: SINGLE_RUNTIME,
})

export const MACHINE_WS_URL = resolveMachineWsUrl({
  wsUrl: WS_URL,
  singleRuntime: SINGLE_RUNTIME,
})

export function requiredE2EZones(input = process.env.ALOOK_E2E_ZONES): Array<"web" | "blog" | "api"> {
  const zones: unknown = input === undefined ? ["web", "blog", "api"] : JSON.parse(input)
  if (!Array.isArray(zones) || !zones.includes("web") || new Set(zones).size !== zones.length
    || zones.some(zone => zone !== "web" && zone !== "blog" && zone !== "api")) throw new Error("Invalid E2E service zones")
  return zones
}
