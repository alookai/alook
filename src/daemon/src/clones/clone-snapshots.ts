import {
  MAX_AGENT_CLONE_PURPOSE_CHARS,
  MAX_AGENT_CLONE_SNAPSHOTS,
  type HostAgentCloneSnapshot,
} from "@alook/shared";
import type { WorkloadLiveSnapshot } from "../manager/manager-trace-types.js";
import type { LocalCloneRecord } from "./store.js";

export function buildSortedCloneSnapshots(
  records: readonly LocalCloneRecord[],
  resolveLive: (handle: string) => WorkloadLiveSnapshot | null,
): HostAgentCloneSnapshot[] {
  if (records.length === 0) return [];
  const snapshots: HostAgentCloneSnapshot[] = records.map((record) => {
    const liveSnap = resolveLive(record.handle);
    const isLive = Boolean(liveSnap?.live);
    const isWorking = Boolean(liveSnap?.working);
    const backend = isLive
      ? (liveSnap!.backendId ?? record.override?.backendId ?? record.backendId ?? null)
      : (record.override?.backendId ?? record.backendId ?? null);
    const model = isLive
      ? (liveSnap!.observedModel ?? liveSnap!.configuredModel ?? null)
      : (record.override?.model ?? null);
    const workingSince = isWorking ? (liveSnap!.workingSince ?? null) : null;
    return {
      handle: record.handle,
      purpose: record.purpose.slice(0, MAX_AGENT_CLONE_PURPOSE_CHARS),
      status: isWorking ? "working" : "idle",
      createdAt: record.createdAt,
      workingSince,
      backend,
      model,
      ...(record.ownerDmChannelId ? { channelId: record.ownerDmChannelId } : {}),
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
