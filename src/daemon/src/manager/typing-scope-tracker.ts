import { formatRef, parseRef } from "../server/contract.js";

export interface TypingChannelScope {
  channelId: string;
  channel?: string;
}

export function normalizeTypingChannelRefKey(channelRef: string): string | null {
  const trimmed = channelRef.trim();
  if (!trimmed) return null;
  try {
    const parsed = parseRef(trimmed);
    if (!parsed.channel) return null;
    return formatRef({
      server: parsed.server,
      channel: parsed.channel,
      ...(parsed.threadRootSeq !== undefined ? { threadRootSeq: parsed.threadRootSeq } : {}),
    }).toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export function mergeTypingChannelScopes(
  ...groups: ReadonlyArray<readonly TypingChannelScope[] | undefined>
): TypingChannelScope[] {
  const byId = new Map<string, TypingChannelScope>();
  for (const group of groups) {
    if (!group) continue;
    for (const scope of group) {
      if (!scope.channelId) continue;
      const existing = byId.get(scope.channelId);
      if (!existing || (!existing.channel && scope.channel)) {
        byId.set(scope.channelId, scope.channel ? { channelId: scope.channelId, channel: scope.channel } : { channelId: scope.channelId });
      }
    }
  }
  return [...byId.values()];
}

export interface TypingScopeEntry {
  channelId: string;
  activatedAtMs: number;
}

export interface TypingScopeAddOptions {
  /**
   * True when re-lighting a pre-existing followed channel on running/heartbeat
   * without active wake/send work in that channel during this run. Passive
   * scopes keep followed typing alive without flipping `isConcurrent`.
   */
  passive?: boolean;
}

/**
 * Per-agent typing-scope tracker — the daemon's in-memory record of which
 * channel ids each actively working bot should broadcast a "bot is typing…"
 * pill for, along with normalized channel-ref -> channelId mappings so
 * `message send` clears only the replied channel.
 */
export interface TypingScopeTracker {
  add(
    agentId: string,
    channelId: string,
    channelRef?: string,
    nowMs?: number,
    options?: TypingScopeAddOptions,
  ): boolean;

  remove(agentId: string, channelId: string): boolean;

  resolveChannelId(agentId: string, channelRef: string): string | undefined;

  snapshot(agentId: string): string[];

  snapshotEntries(agentId: string): TypingScopeEntry[];

  isConcurrent(agentId: string): boolean;

  /**
   * Reset per-turn active-channel concurrency tracking without dropping
   * surviving (e.g. followed) typing scopes when `turn_completed` fires
   * while the agent remains running.
   */
  resetConcurrency(agentId: string): void;

  hasAny(agentId: string): boolean;

  clear(agentId: string): void;
}

export function createTypingScopeTracker(): TypingScopeTracker {
  const scopes = new Map<string, Map<string, number>>();
  const activeWorkChannels = new Map<string, Set<string>>();
  const concurrentAgents = new Set<string>();
  const refsByAgent = new Map<string, Map<string, string>>();
  return {
    add(agentId, channelId, channelRef, nowMs = Date.now(), options) {
      let map = scopes.get(agentId);
      if (!map) {
        map = new Map();
        scopes.set(agentId, map);
      }
      const added = !map.has(channelId);
      if (added || !options?.passive) {
        map.set(channelId, nowMs);
      }
      if (!options?.passive) {
        let active = activeWorkChannels.get(agentId);
        if (!active) {
          active = new Set();
          activeWorkChannels.set(agentId, active);
        }
        active.add(channelId);
        if (active.size > 1) concurrentAgents.add(agentId);
      }
      const refKey = channelRef ? normalizeTypingChannelRefKey(channelRef) : null;
      if (refKey) {
        let refs = refsByAgent.get(agentId);
        if (!refs) {
          refs = new Map();
          refsByAgent.set(agentId, refs);
        }
        refs.set(refKey, channelId);
      }
      return added;
    },
    remove(agentId, channelId) {
      const map = scopes.get(agentId);
      const removed = map ? map.delete(channelId) : false;
      if (map && map.size === 0) scopes.delete(agentId);
      const refs = refsByAgent.get(agentId);
      if (refs) {
        for (const [key, mappedId] of refs) {
          if (mappedId === channelId) refs.delete(key);
        }
        if (refs.size === 0) refsByAgent.delete(agentId);
      }
      return removed;
    },
    resolveChannelId(agentId, channelRef) {
      const refKey = normalizeTypingChannelRefKey(channelRef);
      if (!refKey) return undefined;
      const mappedId = refsByAgent.get(agentId)?.get(refKey);
      if (!mappedId) return undefined;
      return scopes.get(agentId)?.has(mappedId) ? mappedId : undefined;
    },
    snapshot(agentId) {
      const map = scopes.get(agentId);
      return map ? [...map.keys()] : [];
    },
    snapshotEntries(agentId) {
      const map = scopes.get(agentId);
      return map ? [...map.entries()].map(([channelId, activatedAtMs]) => ({ channelId, activatedAtMs })) : [];
    },
    isConcurrent(agentId) {
      return concurrentAgents.has(agentId);
    },
    resetConcurrency(agentId) {
      activeWorkChannels.delete(agentId);
      concurrentAgents.delete(agentId);
    },
    hasAny(agentId) {
      const map = scopes.get(agentId);
      return !!map && map.size > 0;
    },
    clear(agentId) {
      scopes.delete(agentId);
      activeWorkChannels.delete(agentId);
      concurrentAgents.delete(agentId);
      refsByAgent.delete(agentId);
    },
  };
}
