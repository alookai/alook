import type { BuiltinBackendId } from "@alook/agent-driver";
import {
  MAX_AGENT_CLONE_PURPOSE_CHARS,
  MAX_AGENT_CLONE_SNAPSHOTS,
  type HostAgentCloneSnapshot,
} from "@alook/shared";
import type { ActiveCloneEntry } from "./runtime-events.js";
import type { LocalCloneRecord } from "./store.js";

export function buildSortedCloneSnapshots(
  records: readonly LocalCloneRecord[],
  resolveLiveEntry: (handle: string) => ActiveCloneEntry | undefined,
): HostAgentCloneSnapshot[] {
  if (records.length === 0) return [];
  const snapshots: HostAgentCloneSnapshot[] = records.map((record) => {
    const entry = resolveLiveEntry(record.handle);
    const isLive = Boolean(entry && !entry.stopping);
    const isWorking = Boolean(isLive && entry!.busy);
    const backend = isLive
      ? (entry!.backendId ?? record.override?.backendId ?? record.backendId ?? null)
      : (record.override?.backendId ?? record.backendId ?? null);
    const model = isLive
      ? (entry!.observedModel ?? entry!.configuredModel ?? null)
      : (record.override?.model ?? null);
    const workingSince = isWorking ? (entry!.workingSince ?? null) : null;
    return {
      handle: record.handle,
      purpose: record.purpose.slice(0, MAX_AGENT_CLONE_PURPOSE_CHARS),
      status: isWorking ? "working" : "idle",
      createdAt: record.createdAt,
      workingSince,
      backend,
      model,
      ...(record.ownerDmChannelId ? { dmChannelId: record.ownerDmChannelId } : {}),
      ...(record.ownerDmRef ? { dmChannelRef: record.ownerDmRef } : {}),
      ...(record.origin ? { origin: record.origin } : {}),
    };
  });
  snapshots.sort((a, b) => {
    if (a.status !== b.status) return a.status === "working" ? -1 : 1;
    const aTime = a.status === "working" ? (a.workingSince ?? a.createdAt) : a.createdAt;
    const bTime = b.status === "working" ? (b.workingSince ?? b.createdAt) : b.createdAt;
    const cmp = aTime.localeCompare(bTime);
    if (cmp !== 0) return cmp;
    const createdCmp = a.createdAt.localeCompare(b.createdAt);
    if (createdCmp !== 0) return createdCmp;
    return a.handle.localeCompare(b.handle);
  });
  return snapshots.slice(0, MAX_AGENT_CLONE_SNAPSHOTS);
}

export function computeCloneExpiryAt(
  clone: LocalCloneRecord,
  inactivityDeleteMs: number,
  maxLifetimeMs: number,
): number | null {
  let deadline = Number.POSITIVE_INFINITY;
  if (inactivityDeleteMs > 0) {
    deadline = Math.min(deadline, clone.lastSpokeAt + inactivityDeleteMs);
  }
  if (maxLifetimeMs > 0) {
    const createdMs = Date.parse(clone.createdAt);
    const baselineMs = clone.recoveredAt !== undefined && Number.isFinite(clone.recoveredAt)
      ? Math.max(Number.isFinite(createdMs) ? createdMs : 0, clone.recoveredAt)
      : createdMs;
    if (Number.isFinite(baselineMs) && baselineMs > 0) {
      deadline = Math.min(deadline, baselineMs + maxLifetimeMs);
    }
  }
  return Number.isFinite(deadline) ? deadline : null;
}

export function clearTimerMapByPrefix(
  timers: Map<string, ReturnType<typeof setTimeout>>,
  prefix?: string,
): void {
  for (const [key, timer] of timers) {
    if (prefix && !key.startsWith(prefix)) continue;
    clearTimeout(timer);
    timers.delete(key);
  }
}

export function selectActiveCloneBackendId(
  entries: Iterable<ActiveCloneEntry>,
  agentId: string,
): BuiltinBackendId | null {
  let fallback: BuiltinBackendId | null = null;
  for (const entry of entries) {
    if (entry.agentId !== agentId || entry.stopping || !entry.backendId) continue;
    if (entry.busy) return entry.backendId;
    fallback ??= entry.backendId;
  }
  return fallback;
}

export function selectActiveCloneModel(
  entries: Iterable<ActiveCloneEntry>,
  agentId: string,
): string | null {
  let fallback: string | null = null;
  for (const entry of entries) {
    const model = entry.observedModel ?? entry.configuredModel;
    if (entry.agentId !== agentId || entry.stopping || !model) continue;
    if (entry.busy) return model;
    fallback ??= model;
  }
  return fallback;
}
