import type { CommunityWsEvent } from "@alook/shared"
import { getUnexpiredEntry, setBoundedMapEntry, type TtlEntry } from "./bounded-map"

type ReadableChannelScope = { serverId: string | null; parentChannelId: string | null }
type TypingWritableScope = { serverId: string | null; parentChannelId: string | null; type: string }

const DEFAULT_ACCESS_CACHE_TTL_MS = 180_000
const DEFAULT_ACCESS_CACHE_JITTER_MS = 60_000
const DEFAULT_TYPING_CACHE_TTL_MS = 20_000
const DEFAULT_TYPING_CACHE_JITTER_MS = 5_000
const DEFAULT_MAX_CHANNELS_PER_USER = 512

export class ChannelAccessCache {
  private readonly byUser = new Map<string, Map<string, TtlEntry<ReadableChannelScope>>>()
  private readonly typingByUser = new Map<string, Map<string, TtlEntry<TypingWritableScope>>>()
  private readonly ttlMs: number
  private readonly jitterMs: number
  private readonly typingTtlMs: number
  private readonly typingJitterMs: number
  private readonly maxPerUser: number
  private readonly random: () => number

  constructor(options: {
    ttlMs?: number
    jitterMs?: number
    typingTtlMs?: number
    typingJitterMs?: number
    maxPerUser?: number
    random?: () => number
  } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_ACCESS_CACHE_TTL_MS
    this.jitterMs = Math.max(0, options.jitterMs ?? DEFAULT_ACCESS_CACHE_JITTER_MS)
    this.typingTtlMs = options.typingTtlMs ?? DEFAULT_TYPING_CACHE_TTL_MS
    this.typingJitterMs = Math.max(0, options.typingJitterMs ?? DEFAULT_TYPING_CACHE_JITTER_MS)
    this.maxPerUser = options.maxPerUser ?? DEFAULT_MAX_CHANNELS_PER_USER
    this.random = options.random ?? Math.random
  }

  private sampleJitterMs(windowMs = this.jitterMs): number {
    if (windowMs <= 0) return 0
    const raw = this.random()
    const clamped = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0
    return Math.floor(clamped * windowMs)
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
    for (const row of rows) {
      const expiresAt = now + this.ttlMs + this.sampleJitterMs()
      setBoundedMapEntry(
        userCache,
        row.id,
        { value: { serverId: row.serverId, parentChannelId: row.parentChannelId }, expiresAt },
        this.maxPerUser,
      )
    }
  }

  getTypingWritable(
    userId: string,
    channelId: string,
    now = Date.now(),
  ): TypingWritableScope | undefined {
    const userCache = this.typingByUser.get(userId)
    if (!userCache) return undefined
    const entry = getUnexpiredEntry(userCache, channelId, now)
    if (!entry.hit) {
      if (userCache.size === 0) this.typingByUser.delete(userId)
      return undefined
    }
    return entry.value
  }

  setTypingWritable(
    userId: string,
    channel: { id: string; serverId: string | null; parentChannelId?: string | null; type: string },
    now = Date.now(),
  ): void {
    let userCache = this.typingByUser.get(userId)
    if (!userCache) {
      userCache = new Map()
      this.typingByUser.set(userId, userCache)
    }
    const expiresAt = now + this.typingTtlMs + this.sampleJitterMs(this.typingJitterMs)
    setBoundedMapEntry(
      userCache,
      channel.id,
      {
        value: {
          serverId: channel.serverId,
          parentChannelId: channel.parentChannelId ?? null,
          type: channel.type,
        },
        expiresAt,
      },
      this.maxPerUser,
    )
  }

  invalidateChannel(userId: string, channelId: string): void {
    const userCache = this.byUser.get(userId)
    if (userCache) {
      userCache.delete(channelId)
      for (const [id, entry] of userCache) {
        if (entry.value.parentChannelId === channelId) userCache.delete(id)
      }
      if (userCache.size === 0) this.byUser.delete(userId)
    }
    const typingCache = this.typingByUser.get(userId)
    if (typingCache) {
      typingCache.delete(channelId)
      for (const [id, entry] of typingCache) {
        if (entry.value.parentChannelId === channelId) typingCache.delete(id)
      }
      if (typingCache.size === 0) this.typingByUser.delete(userId)
    }
  }

  invalidateServer(userId: string, serverId: string): void {
    const userCache = this.byUser.get(userId)
    if (userCache) {
      for (const [id, entry] of userCache) {
        if (entry.value.serverId === serverId) userCache.delete(id)
      }
      if (userCache.size === 0) this.byUser.delete(userId)
    }
    const typingCache = this.typingByUser.get(userId)
    if (typingCache) {
      for (const [id, entry] of typingCache) {
        if (entry.value.serverId === serverId) typingCache.delete(id)
      }
      if (typingCache.size === 0) this.typingByUser.delete(userId)
    }
  }

  invalidateDms(userId: string): void {
    const userCache = this.byUser.get(userId)
    if (userCache) {
      for (const [id, entry] of userCache) {
        if (entry.value.serverId === null) userCache.delete(id)
      }
      if (userCache.size === 0) this.byUser.delete(userId)
    }
    const typingCache = this.typingByUser.get(userId)
    if (typingCache) {
      for (const [id, entry] of typingCache) {
        if (entry.value.serverId === null) typingCache.delete(id)
      }
      if (typingCache.size === 0) this.typingByUser.delete(userId)
    }
  }

  invalidateForControlEvent(userId: string, event: CommunityWsEvent): void {
    switch (event.type) {
      case "community:channel.membership.change":
        if (event.userId === userId && (event.relation === "access" || !event.present)) {
          this.invalidateChannel(userId, event.channelId)
        }
        return
      case "community:channel.permission.change":
        if (event.userId === userId) {
          this.invalidateChannel(userId, event.channelId)
        }
        return
      case "community:channel.poster.change":
      case "community:channel.update":
      case "community:channel.delete":
        this.invalidateChannel(userId, event.channelId)
        return
      case "community:member.leave":
        if (event.userId === userId) {
          this.invalidateServer(userId, event.serverId)
        }
        return
      case "community:member.update":
        if (
          (event.changes.role !== undefined && (event.userId === undefined || event.userId === userId))
          || (event.memberId === "" && event.userId === userId)
        ) {
          this.invalidateServer(userId, event.serverId)
        }
        return
      case "community:server.update":
        if (event.changes.ownerId !== undefined) {
          this.invalidateServer(userId, event.serverId)
        }
        return
      case "community:category.update":
      case "community:category.delete":
      case "community:server.delete":
        this.invalidateServer(userId, event.serverId)
        return
      case "community:friend.block":
      case "community:friend.unblock":
      case "community:friend.remove":
        this.invalidateDms(userId)
        return
      default:
        return
    }
  }

  clearUser(userId: string): void {
    this.byUser.delete(userId)
    this.typingByUser.delete(userId)
  }
}
