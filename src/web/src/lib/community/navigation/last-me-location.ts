import {
  clearLastChannel,
  getLastChannel,
  lastChannelKey,
  setLastChannel,
  resolveCommunityLandingHref,
} from "./last-channel"

const ME_SCOPE_ID = "me"
export const ME_ROOT = "/c/me"

function isSafeMeLeaf(leaf: string): boolean {
  return leaf !== "." && leaf !== ".." && leaf !== "threads" && leaf !== "work" && !/[\/\\?#\s]/.test(leaf)
}

export function lastMeLocationKey(): string {
  return lastChannelKey(ME_SCOPE_ID)
}

function meLeafFromPathname(pathname: string): string | null {
  const prefix = `${ME_ROOT}/`
  if (!pathname.startsWith(prefix)) return null
  const leaf = pathname.slice(prefix.length)
  try {
    const decoded = decodeURIComponent(leaf)
    return decoded && isSafeMeLeaf(decoded) ? decoded : null
  } catch {
    return null
  }
}

export function isRememberableMeLocation(pathname: string): boolean {
  return meLeafFromPathname(pathname) !== null
}

export function getLastMeLeaf(): string | null {
  const leaf = getLastChannel(ME_SCOPE_ID)
  if (leaf === "threads" || leaf === "work") {
    clearLastChannel(ME_SCOPE_ID)
    return null
  }
  return leaf
}

export function setLastMeLocation(pathname: string): void {
  const leaf = meLeafFromPathname(pathname)
  if (leaf === null) return
  setLastChannel(ME_SCOPE_ID, leaf)
}

export function clearLastMeLocation(): void {
  clearLastChannel(ME_SCOPE_ID)
}

export function pickMeLandingLocation(lastLeaf: string | null): string {
  const safeLeaf = lastLeaf && isSafeMeLeaf(lastLeaf) ? lastLeaf : null
  return resolveCommunityLandingHref({ serverId: null, last: safeLeaf })
}
