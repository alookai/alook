import type { CommunityWsEvent } from "@alook/shared"
import { getUnexpiredEntry, setBoundedMapEntry, type TtlEntry } from "./bounded-map"

type ReadableChannelScope = { serverId: string | null; parentChannelId: string | null }

const DEFAULT_ACCESS_CACHE_TTL_MS = 30_000
const DEFAULT_MAX_CHANNELS_PER_USER = 512

export class ChannelAccessCache {
  private readonly byUser = new Map<string, Map<string, TtlEntry<ReadableChannelScope>>>()
  private readonly ttlMs: number
  private readonly maxPerUser: number

  constructor(options: { ttlMs?: number; maxPerUser?: number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_ACCESS_CACHE_TTL_MS
    this.maxPerUser = options.maxPerUser ?? DEFAULT_MAX_CHANNELS_PER_USER
  }

  getReadable(
    userId: string,
    channelId: string,
    now = Date.now(),
  ): ReadableChannelScope | undefined {
    const userCache = this.byUser.get(userId)
    if (!userCache) return undefined
    const entry = getUnexpiredEntry(userCache, channelId, now)
    if (!entry.hit) {
      if (userCache.size === 0) this.byUser.delete(userId)
      return undefined
    }
    return entry.value
  }

  setReadable(
    userId: string,
    rows: ReadonlyArray<{ id: string; serverId: string | null; parentChannelId: string | null }>,
    now = Date.now(),
  ): void {
    if (rows.length === 0) return
    let userCache = this.byUser.get(userId)
    if (!userCache) {
      userCache = new Map()
      this.byUser.set(userId, userCache)
    }
    const expiresAt = now + this.ttlMs
    for (const row of rows) {
      setBoundedMapEntry(
        userCache,
        row.id,
        { value: { serverId: row.serverId, parentChannelId: row.parentChannelId }, expiresAt },
        this.maxPerUser,
      )
    }
  }

  invalidateChannel(userId: string, channelId: string): void {
    const userCache = this.byUser.get(userId)
    if (!userCache) return
    userCache.delete(channelId)
    for (const [id, entry] of userCache) {
      if (entry.value.parentChannelId === channelId) userCache.delete(id)
    }
    if (userCache.size === 0) this.byUser.delete(userId)
  }

  invalidateServer(userId: string, serverId: string): void {
    const userCache = this.byUser.get(userId)
    if (!userCache) return
    for (const [id, entry] of userCache) {
      if (entry.value.serverId === serverId) userCache.delete(id)
    }
    if (userCache.size === 0) this.byUser.delete(userId)
  }

  invalidateDms(userId: string): void {
    const userCache = this.byUser.get(userId)
    if (!userCache) return
    for (const [id, entry] of userCache) {
      if (entry.value.serverId === null) userCache.delete(id)
    }
    if (userCache.size === 0) this.byUser.delete(userId)
  }

  invalidateForControlEvent(userId: string, event: CommunityWsEvent): void {
    switch (event.type) {
      case "community:channel.membership.change":
        if (event.userId === userId && (event.relation === "access" || !event.present)) {
          this.invalidateChannel(userId, event.channelId)
        }
        return
      case "community:channel.update":
      case "community:channel.delete":
        this.invalidateChannel(userId, event.channelId)
        return
      case "community:member.leave":
        if (event.userId === userId) {
          this.invalidateServer(userId, event.serverId)
        }
        return
      case "community:category.update":
      case "community:category.delete":
      case "community:server.delete":
        this.invalidateServer(userId, event.serverId)
        return
      case "community:friend.block":
      case "community:friend.remove":
        this.invalidateDms(userId)
        return
      default:
        return
    }
  }

  clearUser(userId: string): void {
    this.byUser.delete(userId)
  }
}
