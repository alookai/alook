import * as fs from "node:fs";
import * as path from "node:path";
import type { ServerMember } from "../server/contract.js";
import {
  loadPersistedClones, normalizeHandle, parseLastSpokeAt, sanitizeAgentId, savePersistedClones,
  type MsgIndexEntry, type PersistedCloneRecord,
} from "./jsonl-log.js";
import { LocalClonesError, type LocalCloneRecord } from "./store.js";

export const CLONE_SOFT_DELETE_TTL_MS = 72 * 60 * 60 * 1000;
export const DEFAULT_SOFT_DELETE_GC_INTERVAL_MS = 30 * 60 * 1000;
export const MAX_DELETED_CLONES_PER_AGENT = 64;

export interface SoftDeletedCloneInfo {
  handle: string;
  purpose: string;
  backend: string | null;
  model: string | null;
  createdAt: string;
  deletedAt: string;
  expiresAt: string;
}

export interface PurgedDeletedAgentClones {
  agentId: string;
  handles: string[];
  hasRemainingClones: boolean;
}

export interface AgentSoftDeleteState {
  nextSeq: number;
  index: readonly MsgIndexEntry[];
  clones: Map<string, LocalCloneRecord>;
  deletedClones: Map<string, LocalCloneRecord>;
  usedHandles: Set<string>;
  cloneThreads: Map<string, Set<number | null>>;
  deletedCloneThreads: Map<string, number[]>;
  cloneBornAtSeq: Map<string, number>;
  cursors: Map<string, number>;
  deliveredSeqs: Map<string, number>;
  beacons: Map<string, unknown>;
  cloudUnread: Map<string, unknown>;
}

const CLONES_FILE_SUFFIX = ".clones.json";
const isSoftDeleteExpired = (deletedAt: number, ttlMs: number, now: number) => ttlMs <= 0 || now - deletedAt >= ttlMs;

function sortedSideThreads(threads: Iterable<number | null> | undefined): number[] {
  if (!threads) return [];
  const out = new Set<number>();
  for (const t of threads) if (typeof t === "number" && Number.isInteger(t) && t > 0) out.add(t);
  return [...out].sort((a, b) => a - b);
}

function toPersistedRecord(c: LocalCloneRecord, sideThreads: number[]): PersistedCloneRecord {
  return {
    handle: c.handle, purpose: c.purpose, createdAt: c.createdAt, lastSpokeAt: c.lastSpokeAt,
    ...(c.recoveredAt !== undefined ? { recoveredAt: c.recoveredAt } : {}),
    ...(c.deletedAt !== undefined ? { deletedAt: c.deletedAt } : {}),
    ...(c.externalSessionId ? { externalSessionId: c.externalSessionId } : {}),
    ...(c.backendId ? { backendId: c.backendId } : {}),
    ...(c.externalSessionId && c.accountId !== undefined ? { accountId: c.accountId } : {}),
    ...(c.externalSessionId && c.sessionScope ? { sessionScope: c.sessionScope } : {}),
    ...(c.override ? { override: { ...c.override } } : {}),
    ...(sideThreads.length > 0 ? { threads: sideThreads } : {}),
    ...(c.ownerDmChannelId ? { ownerDmChannelId: c.ownerDmChannelId } : {}),
    ...(c.ownerDmRef ? { ownerDmRef: c.ownerDmRef } : {}),
  };
}

export function listSortedSoftDeletedClones(deletedClones: ReadonlyMap<string, LocalCloneRecord>, ttlMs: number): SoftDeletedCloneInfo[] {
  const safeTtl = Math.max(0, ttlMs);
  return [...deletedClones.values()]
    .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0) || a.handle.localeCompare(b.handle))
    .map((c) => {
      const deletedAtMs = c.deletedAt ?? 0;
      return {
        handle: c.handle, purpose: c.purpose,
        backend: c.override?.backendId ?? c.backendId ?? null,
        model: c.override?.model ?? null,
        createdAt: c.createdAt,
        deletedAt: new Date(deletedAtMs).toISOString(),
        expiresAt: new Date(deletedAtMs + safeTtl).toISOString(),
      };
    });
}

export function serializePersistedClones(
  state: Pick<AgentSoftDeleteState, "clones" | "deletedClones" | "cloneThreads" | "deletedCloneThreads">,
): PersistedCloneRecord[] {
  const records: PersistedCloneRecord[] = [];
  for (const [lower, c] of state.clones) records.push(toPersistedRecord(c, sortedSideThreads(state.cloneThreads.get(lower))));
  for (const [lower, c] of state.deletedClones) records.push(toPersistedRecord(c, sortedSideThreads(state.deletedCloneThreads.get(lower))));
  return records;
}

export function hydratePersistedClones(
  persistedList: readonly PersistedCloneRecord[],
  state: AgentSoftDeleteState,
  ttlMs: number,
  now: number,
  maxDeletedClonesPerAgent = MAX_DELETED_CLONES_PER_AGENT,
): string[] {
  const expiredHandles: string[] = [];
  for (const p of persistedList) {
    const lower = normalizeHandle(p.handle).toLowerCase();
    if (!lower || state.clones.has(lower) || state.deletedClones.has(lower)) continue;
    if (p.deletedAt !== undefined && isSoftDeleteExpired(p.deletedAt, ttlMs, now)) { expiredHandles.push(p.handle); continue; }
    const rec: LocalCloneRecord = {
      handle: p.handle, purpose: p.purpose, status: "idle", createdAt: p.createdAt,
      lastSpokeAt: parseLastSpokeAt(p.lastSpokeAt, p.createdAt),
      ...(p.recoveredAt !== undefined ? { recoveredAt: p.recoveredAt } : {}),
      ...(p.deletedAt !== undefined ? { deletedAt: p.deletedAt } : {}),
      ...(p.externalSessionId ? { externalSessionId: p.externalSessionId } : {}),
      ...(p.backendId ? { backendId: p.backendId } : {}),
      ...(p.externalSessionId && p.accountId !== undefined ? { accountId: p.accountId } : {}),
      ...(p.externalSessionId && p.sessionScope ? { sessionScope: p.sessionScope } : {}),
      ...(p.override ? { override: { ...p.override } } : {}),
      ...(p.ownerDmChannelId ? { ownerDmChannelId: p.ownerDmChannelId } : {}),
      ...(p.ownerDmRef ? { ownerDmRef: p.ownerDmRef } : {}),
    };
    state.usedHandles.add(lower);
    if (p.deletedAt !== undefined) {
      state.deletedClones.set(lower, rec);
      if (p.threads?.length) state.deletedCloneThreads.set(lower, p.threads);
      continue;
    }
    state.clones.set(lower, rec);
    const threads = new Set<number | null>([null, ...(p.threads ?? [])]);
    if (p.threads === undefined) {
      for (const entry of state.index) if (entry.senderLower === lower && entry.threadSeq !== null) threads.add(entry.threadSeq);
    }
    state.cloneThreads.set(lower, threads);
    state.cloneBornAtSeq.set(lower, state.nextSeq - 1);
  }
  const evicted = evictExcessDeletedClones(state, maxDeletedClonesPerAgent, () => false);
  if (evicted.length > 0) expiredHandles.push(...evicted);
  return expiredHandles;
}

function clearActiveCloneRuntimeState(state: AgentSoftDeleteState, lower: string): number[] {
  const sideThreads = sortedSideThreads(state.cloneThreads.get(lower));
  state.cloneThreads.delete(lower);
  state.cloneBornAtSeq.delete(lower);
  state.beacons.delete(lower);
  state.cloudUnread.delete(lower);
  const prefix = `${lower}::`;
  for (const key of [...state.cursors.keys()]) if (key.startsWith(prefix)) state.cursors.delete(key);
  for (const key of [...state.deliveredSeqs.keys()]) if (key.startsWith(prefix)) state.deliveredSeqs.delete(key);
  return sideThreads;
}

export function hardDeleteCloneInState(state: AgentSoftDeleteState, lower: string, canReleaseHandle: (lower: string) => boolean): LocalCloneRecord | null {
  const existing = state.clones.get(lower);
  if (existing) {
    state.clones.delete(lower);
    clearActiveCloneRuntimeState(state, lower);
    if (canReleaseHandle(lower)) state.usedHandles.delete(lower);
    return { ...existing };
  }
  const deleted = state.deletedClones.get(lower);
  if (!deleted) return null;
  state.deletedClones.delete(lower);
  state.deletedCloneThreads.delete(lower);
  if (canReleaseHandle(lower)) state.usedHandles.delete(lower);
  return { ...deleted };
}

export function buildLocalMembersList(
  clones: readonly LocalCloneRecord[],
  main: { handle: string; name: string; online: boolean; status?: { emoji?: string; text?: string } },
): ServerMember[] {
  return [
    {
      handle: normalizeHandle(main.handle), role: "owner", nickname: main.name, online: main.online,
      status: { emoji: main.status?.emoji ?? "🧠", text: main.status?.text ?? "Main" },
    },
    ...clones.map((c): ServerMember => ({
      handle: c.handle, role: "member", online: true,
      status: { emoji: c.status === "working" ? "⚙️" : "💤", text: `${c.status}: ${c.purpose}` },
    })),
  ];
}

function evictExcessDeletedClones(
  state: AgentSoftDeleteState,
  maxDeletedClonesPerAgent: number,
  canReleaseHandle: (lower: string) => boolean,
): string[] {
  if (maxDeletedClonesPerAgent < 0 || state.deletedClones.size <= maxDeletedClonesPerAgent) return [];
  const ordered = [...state.deletedClones.entries()].sort(
    ([, a], [, b]) => (a.deletedAt ?? 0) - (b.deletedAt ?? 0) || a.createdAt.localeCompare(b.createdAt) || a.handle.localeCompare(b.handle),
  );
  const evicted: string[] = [];
  const excess = state.deletedClones.size - maxDeletedClonesPerAgent;
  for (let i = 0; i < excess; i += 1) {
    const [oldestLower, oldest] = ordered[i]!;
    state.deletedClones.delete(oldestLower);
    state.deletedCloneThreads.delete(oldestLower);
    if (canReleaseHandle(oldestLower)) state.usedHandles.delete(oldestLower);
    evicted.push(oldest.handle);
  }
  return evicted;
}

function copyCloneRecord(record: LocalCloneRecord): LocalCloneRecord {
  return record.override ? { ...record, override: { ...record.override } } : { ...record };
}

export function softDeleteCloneInState(
  state: AgentSoftDeleteState,
  lower: string,
  now: number,
  maxDeletedClonesPerAgent: number,
  canReleaseHandle: (lower: string) => boolean,
  clearOwnerDm = false,
): { record: LocalCloneRecord; evictedHandles: string[] } | null {
  const existing = state.clones.get(lower);
  if (!existing) return null;
  state.clones.delete(lower);
  const sideThreads = clearActiveCloneRuntimeState(state, lower);
  const softDeleted: LocalCloneRecord = { ...copyCloneRecord(existing), status: "idle", deletedAt: now };
  if (clearOwnerDm) {
    delete softDeleted.ownerDmChannelId;
    delete softDeleted.ownerDmRef;
  }
  state.deletedClones.set(lower, softDeleted);
  if (sideThreads.length > 0) state.deletedCloneThreads.set(lower, sideThreads);
  else state.deletedCloneThreads.delete(lower);
  state.usedHandles.add(lower);
  const evictedHandles = evictExcessDeletedClones(state, maxDeletedClonesPerAgent, canReleaseHandle);
  return { record: copyCloneRecord(softDeleted), evictedHandles };
}

export function recoverCloneInState(state: AgentSoftDeleteState, cleanHandle: string, maxClonesPerAgent: number, now: number): LocalCloneRecord {
  const lower = cleanHandle.toLowerCase();
  const active = state.clones.get(lower);
  if (active) throw new LocalClonesError(409, "clone_already_active", `local clone ${active.handle} is already active`);
  const deleted = state.deletedClones.get(lower);
  if (!deleted) throw new LocalClonesError(404, "clone_not_found", `recoverable soft-deleted clone ${cleanHandle} not found or expired`);
  if (state.clones.size >= maxClonesPerAgent) {
    throw new LocalClonesError(409, "clone_limit_reached", `maximum concurrent clones (${maxClonesPerAgent}) reached; delete a finished clone first`);
  }
  state.deletedClones.delete(lower);
  const savedThreads = state.deletedCloneThreads.get(lower);
  state.deletedCloneThreads.delete(lower);
  const restored: LocalCloneRecord = {
    handle: deleted.handle, purpose: deleted.purpose, status: "idle", createdAt: deleted.createdAt,
    lastSpokeAt: now, recoveredAt: now,
    ...(deleted.externalSessionId ? { externalSessionId: deleted.externalSessionId } : {}),
    ...(deleted.backendId ? { backendId: deleted.backendId } : {}),
    ...(deleted.externalSessionId && deleted.accountId !== undefined ? { accountId: deleted.accountId } : {}),
    ...(deleted.externalSessionId && deleted.sessionScope ? { sessionScope: deleted.sessionScope } : {}),
    ...(deleted.override ? { override: { ...deleted.override } } : {}),
    ...(deleted.ownerDmChannelId ? { ownerDmChannelId: deleted.ownerDmChannelId } : {}),
    ...(deleted.ownerDmRef ? { ownerDmRef: deleted.ownerDmRef } : {}),
  };
  state.clones.set(lower, restored);
  state.usedHandles.add(lower);
  state.cloneThreads.set(lower, new Set<number | null>([null, ...(savedThreads ?? [])]));
  state.cloneBornAtSeq.set(lower, state.nextSeq - 1);
  return copyCloneRecord(restored);
}

export function purgeExpiredInAgentState(state: AgentSoftDeleteState, ttlMs: number, now: number, canReleaseHandle: (lower: string) => boolean): string[] {
  const purged: string[] = [];
  for (const [lower, rec] of [...state.deletedClones.entries()]) {
    if (rec.deletedAt === undefined || !isSoftDeleteExpired(rec.deletedAt, ttlMs, now)) continue;
    state.deletedClones.delete(lower);
    state.deletedCloneThreads.delete(lower);
    if (canReleaseHandle(lower)) state.usedHandles.delete(lower);
    purged.push(rec.handle);
  }
  return purged;
}

export function purgeExpiredPersistedClonesFile(stateDir: string, filePath: string, ttlMs: number, now: number): { handles: string[]; hasRemainingClones: boolean } {
  const records = loadPersistedClones(filePath);
  if (records.length === 0) return { handles: [], hasRemainingClones: false };
  const kept: PersistedCloneRecord[] = [];
  const handles: string[] = [];
  for (const rec of records) {
    if (rec.deletedAt !== undefined && isSoftDeleteExpired(rec.deletedAt, ttlMs, now)) handles.push(rec.handle);
    else kept.push(rec);
  }
  if (handles.length > 0) savePersistedClones(stateDir, filePath, kept);
  return { handles, hasRemainingClones: kept.length > 0 };
}

export function listActiveCloneAgentIds(
  stateDir: string,
  agents: ReadonlyMap<string, { clones: ReadonlyMap<string, unknown> }>,
): string[] {
  const ids: string[] = [];
  const loadedSanitized = new Set<string>();
  for (const [agentId, state] of agents) {
    loadedSanitized.add(sanitizeAgentId(agentId));
    if (state.clones.size > 0) ids.push(agentId);
  }
  let names: string[];
  try { names = fs.readdirSync(stateDir); } catch { return ids; }
  for (const name of names) {
    if (!name.endsWith(CLONES_FILE_SUFFIX)) continue;
    const agentId = name.slice(0, -CLONES_FILE_SUFFIX.length);
    if (!agentId || /^\.+$/.test(agentId) || loadedSanitized.has(agentId)) continue;
    const records = loadPersistedClones(path.join(stateDir, name));
    if (records.some((r) => r.deletedAt === undefined)) ids.push(agentId);
  }
  return ids;
}

export function purgeExpiredPersistedClonesOnDisk(
  stateDir: string,
  loadedSanitizedIds: ReadonlySet<string>,
  ttlMs: number,
  now: number,
  onError?: (agentId: string, error: unknown) => void,
): PurgedDeletedAgentClones[] {
  let names: string[];
  try { names = fs.readdirSync(stateDir); } catch { return []; }
  const results: PurgedDeletedAgentClones[] = [];
  for (const name of names) {
    if (!name.endsWith(CLONES_FILE_SUFFIX)) continue;
    const sanitizedAgentId = name.slice(0, -CLONES_FILE_SUFFIX.length);
    if (!sanitizedAgentId || loadedSanitizedIds.has(sanitizedAgentId)) continue;
    try {
      const res = purgeExpiredPersistedClonesFile(stateDir, path.join(stateDir, name), ttlMs, now);
      if (res.handles.length > 0) results.push({ agentId: sanitizedAgentId, ...res });
    } catch (err) {
      onError?.(sanitizedAgentId, err);
    }
  }
  return results;
}
