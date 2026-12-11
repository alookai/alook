import * as crypto from "node:crypto";
import type { Cursor } from "../server/contract.js";

export const MAX_PENDING_BEACONS_PER_AGENT = 64;

interface PendingBeacon {
  id: string;
  cursors: Cursor[];
  inCurrentTurn: boolean;
}

export const normalizeChannelKey = (channel: string): string => channel.trim().toLowerCase();

export function normalizeAckBeaconId(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  return /^[a-z0-9]{1,16}$/.test(trimmed) ? trimmed : null;
}

export function parsePositiveSeq(seq: string): number | null {
  const numeric = Number(seq.startsWith("#") ? seq.slice(1) : seq);
  return Number.isSafeInteger(numeric) && numeric >= 1 ? numeric : null;
}

export interface MaxSeqIndex {
  byChannelAll: Map<string, number>;
  byChannelWithoutId: Map<string, number>;
  byChannelId: Map<string, number>;
}

export const createMaxSeqIndex = (): MaxSeqIndex => ({
  byChannelAll: new Map(),
  byChannelWithoutId: new Map(),
  byChannelId: new Map(),
});

export function accumulateMaxSeq(
  index: MaxSeqIndex,
  cursors: ReadonlyArray<{ channel: string; channelId?: string; seq: number }>,
): void {
  for (const c of cursors) {
    if (!c.channel || !Number.isSafeInteger(c.seq) || c.seq < 1) continue;
    const key = normalizeChannelKey(c.channel);
    if (c.seq > (index.byChannelAll.get(key) ?? 0)) index.byChannelAll.set(key, c.seq);
    if (c.channelId) {
      if (c.seq > (index.byChannelId.get(c.channelId) ?? 0)) index.byChannelId.set(c.channelId, c.seq);
    } else if (c.seq > (index.byChannelWithoutId.get(key) ?? 0)) {
      index.byChannelWithoutId.set(key, c.seq);
    }
  }
}

export function lookupMaxSeq(index: MaxSeqIndex, channelKey: string, channelId?: string): number {
  if (channelId) {
    return Math.max(index.byChannelId.get(channelId) ?? 0, index.byChannelWithoutId.get(channelKey) ?? 0);
  }
  return index.byChannelAll.get(channelKey) ?? 0;
}

export function mergeCursorsMaxSeq(...lists: ReadonlyArray<ReadonlyArray<Cursor>>): Cursor[] {
  const merged = new Map<string, Cursor>();
  const idByName = new Map<string, string>();
  for (const list of lists) {
    for (const cursor of list) {
      if (!cursor.channel || !Number.isSafeInteger(cursor.seq) || cursor.seq < 1) continue;
      const nameKey = normalizeChannelKey(cursor.channel);
      const resolvedId = cursor.channelId ?? idByName.get(nameKey);
      const canonicalKey = resolvedId ? `id:${resolvedId}` : `ref:${nameKey}`;
      const existingByCanonical = merged.get(canonicalKey);
      const migratedByRef = resolvedId ? merged.get(`ref:${nameKey}`) : undefined;
      if (migratedByRef) merged.delete(`ref:${nameKey}`);
      const existing = existingByCanonical && migratedByRef
        ? (migratedByRef.seq > existingByCanonical.seq ? migratedByRef : existingByCanonical)
        : (existingByCanonical ?? migratedByRef);
      const keepExistingName = existing !== undefined && existing.seq > cursor.seq;
      const next: Cursor = {
        channel: keepExistingName ? existing.channel : cursor.channel,
        ...(resolvedId ? { channelId: resolvedId } : {}),
        seq: Math.max(cursor.seq, existing?.seq ?? 0),
      };
      const prevCanonicalNameKey = existingByCanonical ? normalizeChannelKey(existingByCanonical.channel) : undefined;
      const nextNameKey = normalizeChannelKey(next.channel);
      if (resolvedId && prevCanonicalNameKey && prevCanonicalNameKey !== nextNameKey && idByName.get(prevCanonicalNameKey) === resolvedId) {
        idByName.delete(prevCanonicalNameKey);
      }
      merged.set(canonicalKey, next);
      if (resolvedId) idByName.set(nextNameKey, resolvedId);
    }
  }
  return [...merged.values()];
}

export interface InboxAckBeaconStoreOptions {
  generateId?: () => string;
  maxPendingPerAgent?: number;
}

/**
 * Per-bot in-memory store mapping 4-char delivery beacons (`[ack:a7f2]`) to
 * cumulative read cursors. Single source of truth for both pending beacons and
 * active-turn inlined deduplication (derived from `inCurrentTurn` entries).
 */
export class InboxAckBeaconStore {
  private readonly generateId: () => string;
  private readonly maxPendingPerAgent: number;
  private readonly beaconsByAgent = new Map<string, PendingBeacon[]>();
  private readonly allocatedIdsByAgent = new Map<string, Set<string>>();

  constructor(options: InboxAckBeaconStoreOptions = {}) {
    this.generateId = options.generateId ?? (() => crypto.randomBytes(2).toString("hex"));
    this.maxPendingPerAgent = Math.max(1, options.maxPendingPerAgent ?? MAX_PENDING_BEACONS_PER_AGENT);
  }

  allocateId(agentId: string): string {
    const existingIds = new Set((this.beaconsByAgent.get(agentId) ?? []).map((entry) => entry.id));
    let reserved = this.allocatedIdsByAgent.get(agentId);
    if (!reserved) {
      reserved = new Set();
      this.allocatedIdsByAgent.set(agentId, reserved);
    }
    const isTaken = (id: string) => existingIds.has(id) || reserved!.has(id);
    const remember = (id: string): string => {
      reserved!.add(id);
      if (reserved!.size > 128) {
        const oldest = reserved!.values().next().value;
        if (oldest !== undefined) reserved!.delete(oldest);
      }
      return id;
    };
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = normalizeAckBeaconId(this.generateId());
      if (candidate && !isTaken(candidate)) return remember(candidate);
    }
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const fallback = crypto.randomBytes(2).toString("hex");
      if (!isTaken(fallback)) return remember(fallback);
    }
    return remember(crypto.randomBytes(3).toString("hex"));
  }

  commitAccepted(agentId: string, rawBeaconId: string, cursors: ReadonlyArray<Cursor>): string {
    const normalizedCursors = mergeCursorsMaxSeq(cursors);
    const id = normalizeAckBeaconId(rawBeaconId) ?? this.allocateId(agentId);
    if (normalizedCursors.length === 0) return id;

    let list = this.beaconsByAgent.get(agentId);
    if (!list) {
      list = [];
      this.beaconsByAgent.set(agentId, list);
    }
    const existingIdx = list.findIndex((entry) => entry.id === id);
    if (existingIdx !== -1) {
      list[existingIdx] = { id, cursors: mergeCursorsMaxSeq(list[existingIdx]!.cursors, normalizedCursors), inCurrentTurn: true };
    } else {
      list.push({ id, cursors: normalizedCursors, inCurrentTurn: true });
    }
    while (list.length > this.maxPendingPerAgent && list.length >= 2) {
      // Fold an adjacent pair with matching `inCurrentTurn` whenever possible
      // so prior-turn unacked cursors are never promoted into `inCurrentTurn: true`.
      const foldIdx = list.length >= 3 && list[0]!.inCurrentTurn !== list[1]!.inCurrentTurn ? 1 : 0;
      const [older, newer] = [list[foldIdx]!, list[foldIdx + 1]!];
      list.splice(foldIdx, 2, {
        id: newer.id,
        cursors: mergeCursorsMaxSeq(older.cursors, newer.cursors),
        inCurrentTurn: older.inCurrentTurn && newer.inCurrentTurn,
      });
    }
    this.allocatedIdsByAgent.get(agentId)?.delete(id);
    return id;
  }

  rollbackBeacon(agentId: string, rawBeaconId: string): boolean {
    const beaconId = normalizeAckBeaconId(rawBeaconId);
    if (!beaconId) return false;
    this.allocatedIdsByAgent.get(agentId)?.delete(beaconId);
    const list = this.beaconsByAgent.get(agentId);
    if (!list || list.length === 0) return false;
    const next = list.filter((entry) => entry.id !== beaconId);
    if (next.length === list.length) return false;
    if (next.length === 0) this.beaconsByAgent.delete(agentId);
    else this.beaconsByAgent.set(agentId, next);
    return true;
  }

  hasPendingCursor(agentId: string, channel: string, seq: number, channelId?: string): boolean {
    const key = normalizeChannelKey(channel);
    return (this.beaconsByAgent.get(agentId) ?? []).some((entry) =>
      entry.cursors.some((c) =>
        (channelId && c.channelId
          ? c.channelId === channelId
          : normalizeChannelKey(c.channel) === key)
        && c.seq >= seq,
      ),
    );
  }

  resolveCumulativeCursors(agentId: string, rawBeaconId: string): { beaconId: string; cursors: Cursor[] } | null {
    const beaconId = normalizeAckBeaconId(rawBeaconId);
    if (!beaconId) return null;
    const list = this.beaconsByAgent.get(agentId);
    const idx = list ? list.findIndex((entry) => entry.id === beaconId) : -1;
    if (!list || idx === -1) return null;
    return { beaconId, cursors: mergeCursorsMaxSeq(...list.slice(0, idx + 1).map((entry) => entry.cursors)) };
  }

  consumeAcknowledgedCursors(
    agentId: string,
    applied: ReadonlyArray<{ channel: string; channelId?: string; seq: number }>,
  ): void {
    const list = this.beaconsByAgent.get(agentId);
    if (!list || list.length === 0 || applied.length === 0) return;

    const ackedIndex = createMaxSeqIndex();
    accumulateMaxSeq(ackedIndex, applied);
    if (ackedIndex.byChannelAll.size === 0 && ackedIndex.byChannelId.size === 0) return;

    const next: PendingBeacon[] = [];
    for (const entry of list) {
      const remaining = entry.cursors.filter((c) => {
        const acked = lookupMaxSeq(ackedIndex, normalizeChannelKey(c.channel), c.channelId);
        return acked === 0 || c.seq > acked;
      });
      if (remaining.length > 0) next.push({ id: entry.id, cursors: remaining, inCurrentTurn: entry.inCurrentTurn });
    }
    if (next.length === 0) this.beaconsByAgent.delete(agentId);
    else this.beaconsByAgent.set(agentId, next);
  }

  filterUndeliveredMessages<T extends { channel: string; seq: string }>(
    agentId: string,
    messages: ReadonlyArray<T>,
    ackCursors?: ReadonlyArray<{ channel: string; channelId: string; seq: number }>,
  ): T[] {
    const list = this.beaconsByAgent.get(agentId);
    if (!list || list.length === 0) return [...messages];
    const activeIndex = createMaxSeqIndex();
    for (const entry of list) {
      if (!entry.inCurrentTurn) continue;
      accumulateMaxSeq(activeIndex, entry.cursors);
    }
    if (activeIndex.byChannelAll.size === 0 && activeIndex.byChannelId.size === 0) return [...messages];
    const idByChannel = new Map<string, string>();
    for (const c of ackCursors ?? []) {
      if (c.channel && c.channelId) idByChannel.set(normalizeChannelKey(c.channel), c.channelId);
    }
    return messages.filter((message) => {
      const seq = parsePositiveSeq(message.seq);
      if (seq === null) return true;
      const key = normalizeChannelKey(message.channel);
      const seenSeq = lookupMaxSeq(activeIndex, key, idByChannel.get(key));
      return seenSeq === 0 || seq > seenSeq;
    });
  }

  clearActiveTurn(agentId: string): void {
    for (const entry of this.beaconsByAgent.get(agentId) ?? []) entry.inCurrentTurn = false;
  }

  clearAgent(agentId: string): void {
    this.beaconsByAgent.delete(agentId);
    this.allocatedIdsByAgent.delete(agentId);
  }

  hasActiveTurnPending(agentId: string): boolean {
    return (this.beaconsByAgent.get(agentId) ?? []).some((entry) => entry.inCurrentTurn);
  }

  pendingCount(agentId: string): number {
    return this.beaconsByAgent.get(agentId)?.length ?? 0;
  }
}
