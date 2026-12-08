import { getUnexpiredEntry, setBoundedMapEntry, type TtlEntry } from "./bounded-map"

export type TypingFanOutRoute =
  | { kind: "dm"; dmPeerUserId: string }
  | { kind: "room" }

type BotTypingAuthValue = {
  name: string | null
  discriminator: string | null
  route: TypingFanOutRoute
}

const DEFAULT_BOT_TYPING_AUTH_TTL_MS = 60_000
const DEFAULT_MAX_BOT_TYPING_AUTH_ENTRIES = 512

/**
 * Positive-only short-TTL cache for daemon `agent_typing` heartbeats (5s tick).
 * Eliminates 3–6 repeated D1 reads per tick while long-running followed tasks
 * stay active, while bounding revocation latency to `ttlMs`.
 */
export class BotTypingAuthCache {
  private readonly entries = new Map<string, TtlEntry<BotTypingAuthValue>>()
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
  ): BotTypingAuthValue | undefined {
    const entry = getUnexpiredEntry(this.entries, this.key(machineId, agentId, channelId), now)
    return entry.hit ? entry.value : undefined
  }

  set(
    machineId: string,
    agentId: string,
    channelId: string,
    value: BotTypingAuthValue,
    now = Date.now(),
  ): void {
    setBoundedMapEntry(this.entries, this.key(machineId, agentId, channelId), { value, expiresAt: now + this.ttlMs }, this.maxEntries)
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
