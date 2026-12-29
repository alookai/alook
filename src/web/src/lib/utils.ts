import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"
import { resolveMode, cliCommand, daemonCommand, isTauri, isMobile, type AlookMode } from "@alook/shared/mode"
import { devWsDoPort } from "@alook/shared/constants"

// Tailwind CSS v4 controls line-height via --tw-leading independently of
// font-size utilities, so opt out of tailwind-merge's legacy v3
// font-size -> leading conflict group while keeping v3.7.3+ ellipsis-truncation rules.
// In CSS Text Level 4, text-wrap (e.g. text-balance) resets text-wrap-mode
// back to wrap and overrides white-space: nowrap from truncate/whitespace-*,
// so declare text-wrap as conflicting with truncate and whitespace.
const twMerge = extendTailwindMerge({
  extend: {
    conflictingClassGroups: {
      truncate: ["text-wrap"],
      whitespace: ["text-wrap"],
      "text-wrap": ["whitespace"],
    },
  },
  override: {
    conflictingClassGroups: {
      "font-size": [],
    },
  },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

function getMode() {
  const tauri = typeof window !== "undefined" && isTauri();
  return resolveMode({
    nodeEnv: process.env.NODE_ENV,
    hostname: typeof window !== "undefined" ? window.location.hostname : undefined,
    tauri,
    tauriPlatform: tauri ? (isMobile() ? "mobile" : "desktop") : undefined,
  })
}

export function getAppMode(): AlookMode {
  return getMode()
}

const LOCAL_SERVICE_HOSTNAMES = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "[::1]",
])

export function isLocalServiceEnvironment(): boolean {
  if (process.env.NODE_ENV === "development") return true
  const hostname = typeof window !== "undefined" ? window.location.hostname : undefined
  return hostname !== undefined && LOCAL_SERVICE_HOSTNAMES.has(hostname)
}

export const WS_DO_PORT_DEFAULT = Number(process.env.NEXT_PUBLIC_WS_DO_PORT) || devWsDoPort()

export function resolveLocalDefaultWsPort(useLocalServices = isLocalServiceEnvironment()): number {
  if (useLocalServices && WS_DO_PORT_DEFAULT === 3000 && typeof window !== "undefined") {
    const parsed = Number(window.location.port)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  return WS_DO_PORT_DEFAULT
}

export function cliCmd(): string {
  return cliCommand(getMode())
}

export function daemonStartCmd(): string {
  return daemonCommand(getMode())
}
