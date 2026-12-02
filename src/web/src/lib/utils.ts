import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"
import { resolveMode, cliCommand, daemonCommand, isTauri, isMobile, devWsDoPort, type AlookMode } from "@ameyateams/shared"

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

export function cliCmd(): string {
  return cliCommand(getMode())
}

export function daemonStartCmd(): string {
  return daemonCommand(getMode())
}
