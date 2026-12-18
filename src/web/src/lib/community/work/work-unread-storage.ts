const LOCAL_STORAGE_OWNER_KEY = "community:localStorageOwner"
export const WORK_UNREAD_STORAGE_PREFIX = "alook:work-threads:unread:"

export type WorkUnreadStoragePayload = {
  seenAt: Record<string, string>
  unread: Record<string, true>
}

export function resolveWorkStorageScope(): string {
  if (typeof window === "undefined") return "default"
  try {
    return window.localStorage.getItem(LOCAL_STORAGE_OWNER_KEY) || "default"
  } catch {
    return "default"
  }
}

export function readRawWorkStorage(key: string): string | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writeRawWorkStorage(key: string, serialized: string): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(key, serialized)
  } catch {
    // Ignore restricted/quota storage errors.
  }
}

export function parseWorkUnreadPayload(raw: string | null): WorkUnreadStoragePayload {
  if (!raw) return { seenAt: {}, unread: {} }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { seenAt: {}, unread: {} }
    }
    const obj = parsed as Record<string, unknown>
    const seenAt: Record<string, string> = {}
    if (obj.seenAt && typeof obj.seenAt === "object" && !Array.isArray(obj.seenAt)) {
      for (const [k, v] of Object.entries(obj.seenAt as Record<string, unknown>)) {
        if (typeof v === "string") seenAt[k] = v
      }
    }
    const unread: Record<string, true> = {}
    if (obj.unread && typeof obj.unread === "object" && !Array.isArray(obj.unread)) {
      for (const [k, v] of Object.entries(obj.unread as Record<string, unknown>)) {
        if (v === true) unread[k] = true
      }
    }
    return { seenAt, unread }
  } catch {
    return { seenAt: {}, unread: {} }
  }
}

function pickLatestTimestamp(a?: string, b?: string): string | undefined {
  if (a && b) return a > b ? a : b
  return a ?? b
}

export function applyWorkChannelsMarkedRead(
  payload: WorkUnreadStoragePayload,
  channelIds: readonly string[] | "all",
  options?: {
    timestamps?: ReadonlyMap<string, string>
    knownTimestamps?: ReadonlyMap<string, string>
    rebaselineChannelIds?: ReadonlySet<string>
  },
): WorkUnreadStoragePayload | null {
  const knownTimestamps = options?.knownTimestamps
  const timestamps = options?.timestamps
  const rebaselineChannelIds = options?.rebaselineChannelIds
  const targets = channelIds === "all"
    ? new Set([
        ...Object.keys(payload.unread),
        ...Object.keys(payload.seenAt),
        ...(knownTimestamps ? knownTimestamps.keys() : []),
        ...(timestamps ? timestamps.keys() : []),
        ...(rebaselineChannelIds ?? []),
      ])
    : new Set(channelIds)
  if (targets.size === 0) return null
  const nextSeenAt = { ...payload.seenAt }
  const nextUnread = { ...payload.unread }
  let changed = false
  for (const channelId of targets) {
    const knownTs = knownTimestamps?.get(channelId)
    const providedTs = timestamps?.get(channelId)
    const hadUnread = Boolean(nextUnread[channelId])
    const hadSeenAt = nextSeenAt[channelId] !== undefined
    const hadLocalState = hadUnread || hadSeenAt
    if (channelIds !== "all" && !hadLocalState && !knownTs && !providedTs) continue
    if (hadUnread) {
      delete nextUnread[channelId]
      changed = true
    }
    const candidateTs = pickLatestTimestamp(knownTs, providedTs)
    if (candidateTs) {
      if (!nextSeenAt[channelId] || candidateTs > nextSeenAt[channelId]) {
        nextSeenAt[channelId] = candidateTs
        changed = true
      }
    } else if (hadSeenAt && (channelIds !== "all" || hadUnread || rebaselineChannelIds?.has(channelId))) {
      delete nextSeenAt[channelId]
      changed = true
    }
  }
  return changed ? { seenAt: nextSeenAt, unread: nextUnread } : null
}

export function markWorkChannelsReadInStorage(
  channelIds: readonly string[] | "all",
  timestamps?: ReadonlyMap<string, string>,
  rebaselineChannelIds?: ReadonlySet<string>,
): (() => void) | undefined {
  const key = `${WORK_UNREAD_STORAGE_PREFIX}${resolveWorkStorageScope()}`
  const previousRaw = readRawWorkStorage(key)
  const previousPayload = parseWorkUnreadPayload(previousRaw)
  const nextPayload = applyWorkChannelsMarkedRead(previousPayload, channelIds, {
    timestamps,
    rebaselineChannelIds,
  })
  if (!nextPayload) return undefined
  const serialized = JSON.stringify(nextPayload)
  writeRawWorkStorage(key, serialized)
  return () => {
    if (`${WORK_UNREAD_STORAGE_PREFIX}${resolveWorkStorageScope()}` !== key || readRawWorkStorage(key) !== serialized) {
      return
    }
    if (previousRaw === null) {
      try {
        window.localStorage.removeItem(key)
      } catch {
        // Ignore restricted/quota storage errors.
      }
      return
    }
    writeRawWorkStorage(key, previousRaw)
  }
}
