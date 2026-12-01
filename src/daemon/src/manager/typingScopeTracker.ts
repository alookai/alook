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

/**
 * Per-agent typing-scope tracker — the daemon's in-memory record of which
 * channel ids each actively working bot should broadcast a "bot is typing…"
 * pill for, along with normalized channel-ref -> channelId mappings so
 * `message send` clears only the replied channel.
 */
export interface TypingScopeTracker {
  add(agentId: string, channelId: string, channelRef?: string): boolean;

  remove(agentId: string, channelId: string): boolean;

  resolveChannelId(agentId: string, channelRef: string): string | undefined;

  snapshot(agentId: string): string[];

  hasAny(agentId: string): boolean;

  clear(agentId: string): void;
}

export function createTypingScopeTracker(): TypingScopeTracker {
  const scopes = new Map<string, Set<string>>();
  const refsByAgent = new Map<string, Map<string, string>>();
  return {
    add(agentId, channelId, channelRef) {
      let set = scopes.get(agentId);
      if (!set) {
        set = new Set();
        scopes.set(agentId, set);
      }
      const added = !set.has(channelId);
      set.add(channelId);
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
      const set = scopes.get(agentId);
      const removed = set ? set.delete(channelId) : false;
      if (set && set.size === 0) scopes.delete(agentId);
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
      const set = scopes.get(agentId);
      return set ? [...set] : [];
    },
    hasAny(agentId) {
      const set = scopes.get(agentId);
      return !!set && set.size > 0;
    },
    clear(agentId) {
      scopes.delete(agentId);
      refsByAgent.delete(agentId);
    },
  };
}
