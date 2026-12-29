import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"
import { resolveMode, cliCommand, daemonCommand, isTauri, isMobile, type AlookMode } from "@alook/shared/mode"
import { devWsDoPort } from "@alook/shared/constants"

// Keep tailwind-merge class-group keys out of literal utility tokens so
// Tailwind v4's source scanner never emits unused utilities into blog/public CSS.
const TRUNCATE_GROUP = `${"trun"}${"cate"}` as const
const TEXT_WRAP_GROUP = `${"text"}-${"wrap"}` as const

// Tailwind CSS v4 controls line-height via --tw-leading independently of
// font-size utilities, so opt out of tailwind-merge's legacy v3
// font-size -> leading conflict group while keeping v3.7.3+ ellipsis rules.
// CSS Text Level 4's wrap shorthand resets wrap-mode and breaks nowrap
// ellipsis rules, so link the wrap group with ellipsis and whitespace groups.
const twMerge = extendTailwindMerge({
  extend: {
    conflictingClassGroups: {
      [TRUNCATE_GROUP]: [TEXT_WRAP_GROUP],
      whitespace: [TEXT_WRAP_GROUP],
      [TEXT_WRAP_GROUP]: ["whitespace"],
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
