import { workThreadHref, workThreadsHref } from "./community-route"
import {
  clearNavigationMemory,
  readNavigationMemory,
  writeNavigationMemory,
} from "./navigation-memory"

const LAST_WORK_THREAD_KEY = "alook:work-threads:lastThread"

function isSafeWorkThreadId(channelId: string): boolean {
  return Boolean(channelId) && channelId !== "." && channelId !== ".." && !/[\/\\?#\s]/.test(channelId)
}

export function lastWorkThreadKey(): string {
  return LAST_WORK_THREAD_KEY
}

export function getLastWorkThreadId(): string | null {
  const channelId = readNavigationMemory(LAST_WORK_THREAD_KEY)
  if (channelId === null) return null
  if (!isSafeWorkThreadId(channelId)) {
    clearNavigationMemory(LAST_WORK_THREAD_KEY)
    return null
  }
  return channelId
}

export function setLastWorkThreadId(channelId: string): void {
  if (!isSafeWorkThreadId(channelId)) {
    clearNavigationMemory(LAST_WORK_THREAD_KEY)
    return
  }
  writeNavigationMemory(LAST_WORK_THREAD_KEY, channelId)
}

export function clearLastWorkThreadId(expectedChannelId?: string): void {
  if (expectedChannelId !== undefined) {
    const current = readNavigationMemory(LAST_WORK_THREAD_KEY)
    if (current === null) return
    if (current !== expectedChannelId && isSafeWorkThreadId(current)) return
  }
  clearNavigationMemory(LAST_WORK_THREAD_KEY)
}

export function resolveWorkThreadsLandingHref({
  lastThreadId,
  breakpoint = "desktop",
}: {
  lastThreadId: string | null
  breakpoint?: "unknown" | "desktop" | "mobile"
}): string {
  if (breakpoint !== "desktop") return workThreadsHref()
  if (!lastThreadId || !isSafeWorkThreadId(lastThreadId)) return workThreadsHref()
  return workThreadHref(lastThreadId)
}
