import { resolve } from "path"
import { parsePortOffset as parseIngressPortOffset } from "../../../../scripts/dev-zone-ingress.mjs"

export function parsePortOffset(value = process.env.ALOOK_E2E_PORT_OFFSET): number {
  return parseIngressPortOffset(value)
}

export const PORT_OFFSET = parsePortOffset()
export const REPO_ROOT = resolve(__dirname, "../../../../../..")
export const AUTH_DIR = process.env.ALOOK_E2E_AUTH_DIR
  ? resolve(process.env.ALOOK_E2E_AUTH_DIR)
  : PORT_OFFSET > 0
    ? resolve(__dirname, `../.auth-e2e-${PORT_OFFSET}`)
    : resolve(__dirname, "../.auth")
export const MANIFEST_PATH = resolve(AUTH_DIR, "manifest.json")
export const SERVICE_LOG_DIR = process.env.ALOOK_E2E_SERVICE_LOG_DIR
  ? resolve(process.env.ALOOK_E2E_SERVICE_LOG_DIR)
  : process.env.ALOOK_E2E_PORT_OFFSET !== undefined
    ? resolve(REPO_ROOT, `src/web/e2e-service-logs/stack-${PORT_OFFSET}`)
    : resolve(REPO_ROOT, "src/web/e2e-service-logs")
export const SERVICE_STATE_PATH = resolve(AUTH_DIR, "service-state.json")
export const SERVICE_FAILURE_CLAIM_PATH = resolve(AUTH_DIR, "service-failure-claimed")
export const STATE_DIR = process.env.ALOOK_E2E_STATE_DIR
  ? resolve(process.env.ALOOK_E2E_STATE_DIR)
  : PORT_OFFSET > 0
    ? resolve(REPO_ROOT, `src/web/.wrangler/state-e2e-${PORT_OFFSET}`)
    : resolve(REPO_ROOT, "src/web/.wrangler/state")
export const STATE_BACKUP_DIR = `${STATE_DIR}.e2e-backup`
export const PRESEEDED_AUTH_DIR_NAME = "e2e-preseeded-auth"

export const SINGLE_RUNTIME = true
export const WEB_URL = process.env.ALOOK_SERVER_URL || `http://localhost:${3000 + PORT_OFFSET}`
export const API_URL = process.env.DEV_API_URL || `http://localhost:${8791 + PORT_OFFSET}`
export const QUEUE_URL = `http://localhost:${8790 + PORT_OFFSET}`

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
  return singleRuntime ? webUrl : `http://localhost:${8789 + PORT_OFFSET}`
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
