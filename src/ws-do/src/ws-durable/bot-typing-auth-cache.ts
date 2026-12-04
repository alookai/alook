export type TypingFanOutRoute =
  | { kind: "dm"; dmPeerUserId: string }
  | { kind: "room" }

export interface CachedBotTypingAuth {
  name: string | null
  discriminator: string | null
  route: TypingFanOutRoute
  expiresAt: number
}

const DEFAULT_BOT_TYPING_AUTH_TTL_MS = 60_000
const DEFAULT_MAX_BOT_TYPING_AUTH_ENTRIES = 512

/**
 * Positive-only short-TTL cache for daemon `agent_typing` heartbeats (5s tick).
 * Eliminates 3–6 repeated D1 reads per tick while long-running followed tasks
 * stay active, while bounding revocation latency to `ttlMs`.
 */
export class BotTypingAuthCache {
  private readonly entries = new Map<string, CachedBotTypingAuth>()
  private readonly ttlMs: number
  private readonly maxEntries: number

  constructor(options: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_BOT_TYPING_AUTH_TTL_MS
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_BOT_TYPING_AUTH_ENTRIES
  }

  private key(machineId: string, agentId: string, channelId: string): string {
    return `${machineId}\u0000${agentId}\u0000${channelId}`
  }

  get(
    machineId: string,
    agentId: string,
    channelId: string,
    now = Date.now(),
  ): Omit<CachedBotTypingAuth, "expiresAt"> | undefined {
    const k = this.key(machineId, agentId, channelId)
    const entry = this.entries.get(k)
    if (!entry) return undefined
    if (entry.expiresAt <= now) {
      this.entries.delete(k)
      return undefined
    }
    return {
      name: entry.name,
      discriminator: entry.discriminator,
      route: entry.route,
    }
  }

  set(
    machineId: string,
    agentId: string,
    channelId: string,
    value: Omit<CachedBotTypingAuth, "expiresAt">,
    now = Date.now(),
  ): void {
    const k = this.key(machineId, agentId, channelId)
    if (this.entries.has(k)) this.entries.delete(k)
    this.entries.set(k, {
      ...value,
      expiresAt: now + this.ttlMs,
    })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  invalidateAgent(agentId: string): void {
    const marker = `\u0000${agentId}\u0000`
    for (const k of this.entries.keys()) {
      if (k.includes(marker)) this.entries.delete(k)
    }
  }

  clear(): void {
    this.entries.clear()
  }
}
