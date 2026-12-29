import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  LOCAL_CLONES_MAX_TEXT_BYTES, LOCAL_CLONES_REF, type Cursor, type Message, type Page, type ServerMember,
} from "../server/contract.js";
import {
  LocalClonesError, MAX_BEACONS_PER_MEMBER, ackLocalBeaconInMap, allocateLocalBeacon, hasLocalBeaconInMap,
  pruneSatisfiedBeaconsInMap, setMaxSeq, setOrDeleteSeq, type LocalBeaconEntry,
} from "./beacons.js";
import {
  CLONE_HANDLE_RE, appendJsonlRecord, applyCloneExternalSession, collectUnreadFromIndex, compactJsonlFile,
  cursorKey, extractMentionTargets, formatLocalChannelRef, isEntryRelevantToMember, listPendingOwnerDmDeleteAgents,
  loadJsonlIndex, loadPendingOwnerDmDeletes, loadPersistedClones, lowerBoundSeq, mutatePendingOwnerDmDeletes,
  normalizeHandle, pendingOwnerDmDeletesFilePath, pushThreadIndexEntry, readEntriesFromFile,
  recordMessageReferencedHandles, sanitizeAgentId, savePersistedClones, selectHistorySlice, toWireMessage,
  type AppendMessageInput, type AppendMessageResult, type LocalCloneOverride, type LocalCloneRecord,
  type LocalCloneStatus, type MsgIndexEntry, type StoredLocalMessage,
} from "./jsonl-log.js";
import {
  CLONE_SOFT_DELETE_TTL_MS, MAX_DELETED_CLONES_PER_AGENT, buildLocalMembersList, hardDeleteCloneInState,
  hydratePersistedClones, listActiveCloneAgentIds, listSortedSoftDeletedClones, purgeExpiredInAgentState,
  purgeExpiredPersistedClonesFile, purgeExpiredPersistedClonesOnDisk, recoverCloneInState,
  serializePersistedClones, softDeleteCloneInState,
  type PurgedDeletedAgentClones, type SoftDeletedCloneInfo,
} from "./soft-delete.js";

export {
  extractMentionTargets, normalizeHandle, LocalClonesError,
  type AppendMessageInput, type AppendMessageResult, type LocalCloneOverride, type LocalCloneRecord,
  type LocalCloneStatus,
};

export interface LocalClonesStoreOptions {
  maxMessagesPerAgent?: number;
  maxFileBytes?: number;
  maxConsecutiveCloneTurns?: number;
  maxClonesPerAgent?: number;
  maxDeletedClonesPerAgent?: number;
  softDeleteTtlMs?: number;
  onAgentLoaded?: (agentId: string, activeCloneHandles: readonly string[]) => void;
  resolveChannelBase?: (agentId: string) => string;
}

interface AgentLocalState {
  filePath: string;
  fileSize: number;
  nextSeq: number;
  index: MsgIndexEntry[];
  indexByThread: Map<number | null, MsgIndexEntry[]>;
  referencedHandles: Set<string>;
  clones: Map<string, LocalCloneRecord>;
  deletedClones: Map<string, LocalCloneRecord>;
  usedHandles: Set<string>;
  cloneThreads: Map<string, Set<number | null>>;
  deletedCloneThreads: Map<string, number[]>;
  cloneBornAtSeq: Map<string, number>;
  cursors: Map<string, number>;
  deliveredSeqs: Map<string, number>;
  beacons: Map<string, LocalBeaconEntry[]>;
  cloudUnread: Map<string, { channelId: string; channel: string; latestSeq: number; admittedSeq: number; time: string }>;
}

const DEFAULT_MAX_MESSAGES_PER_AGENT = 5_000;
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_CONSECUTIVE_CLONE_TURNS = 6;
const DEFAULT_MAX_CLONES_PER_AGENT = 32;
const MAX_PURPOSE_CHARS = 500;
const MAIN_MEMBER_KEY = "__main__";

function cloneRecordSnapshot(record: LocalCloneRecord): LocalCloneRecord {
  return record.override ? { ...record, override: { ...record.override } } : { ...record };
}

function memberKey(memberHandle: string, isMain: boolean): string {
  return isMain ? MAIN_MEMBER_KEY : normalizeHandle(memberHandle).toLowerCase();
}

export interface PullUnreadResult {
  messages: Message[];
  hasMore: boolean;
  ackBeaconId: string | null;
  commitDelivery: () => void;
  revertDelivery: () => void;
}

export interface LocalInboxPullResult {
  messages: Message[];
  hasMore: boolean;
  markedCount: 0;
  ackApplied: Cursor[];
  ackFailed: [];
  ackedLocalBeacon: boolean;
}

export interface LocalAlignmentCheck {
  blocked: boolean;
  unreadCount: number;
  latestMsgRef?: string;
  channel: string;
}

export class LocalClonesStore {
  private readonly agents = new Map<string, AgentLocalState>();
  private readonly reservedHandleCounts = new Map<string, number>();
  private readonly maxMessagesPerAgent: number;
  private readonly maxFileBytes: number;
  private readonly maxConsecutiveCloneTurns: number;
  private readonly onAgentLoaded?: (agentId: string, activeCloneHandles: readonly string[]) => void;
  private readonly resolveChannelBase?: (agentId: string) => string;
  readonly maxClonesPerAgent: number;
  readonly maxDeletedClonesPerAgent: number;
  readonly softDeleteTtlMs: number;

  constructor(
    private readonly stateDir: string,
    options: LocalClonesStoreOptions = {},
  ) {
    this.maxMessagesPerAgent = options.maxMessagesPerAgent ?? DEFAULT_MAX_MESSAGES_PER_AGENT;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxConsecutiveCloneTurns = options.maxConsecutiveCloneTurns ?? DEFAULT_MAX_CONSECUTIVE_CLONE_TURNS;
    this.maxClonesPerAgent = options.maxClonesPerAgent ?? DEFAULT_MAX_CLONES_PER_AGENT;
    this.maxDeletedClonesPerAgent = options.maxDeletedClonesPerAgent ?? MAX_DELETED_CLONES_PER_AGENT;
    this.softDeleteTtlMs = options.softDeleteTtlMs ?? CLONE_SOFT_DELETE_TTL_MS;
    this.onAgentLoaded = options.onAgentLoaded;
    this.resolveChannelBase = options.resolveChannelBase;
    // Intentionally lazy: do NOT read any per-bot JSONL files at startup (0 startup RAM).
  }

  private channelBaseFor(agentId: string): string {
    return this.resolveChannelBase?.(agentId) || LOCAL_CLONES_REF;
  }

  private agentFilePath(agentId: string): string {
    return path.join(this.stateDir, `${sanitizeAgentId(agentId)}.jsonl`);
  }

  private clonesFilePath(agentId: string): string {
    return path.join(this.stateDir, `${sanitizeAgentId(agentId)}.clones.json`);
  }

  private getLoadedOrPersistedAgent(agentId: string): AgentLocalState | null {
    const existing = this.agents.get(agentId);
    if (existing) return existing;
    if (!fs.existsSync(this.clonesFilePath(agentId))) return null;
    return this.getOrLoadAgent(agentId);
  }

  private persistClones(agentId: string, state: AgentLocalState): void {
    savePersistedClones(this.stateDir, this.clonesFilePath(agentId), serializePersistedClones(state));
  }

  private isHandleReserved(agentId: string, lower: string): boolean {
    return (this.reservedHandleCounts.get(`${agentId}::${lower}`) ?? 0) > 0;
  }

  private isHandleReferencedInLog(state: AgentLocalState, lower: string): boolean {
    if (state.referencedHandles.has(lower)) return true;
    if (CLONE_HANDLE_RE.test(lower)) return false;
    if (state.index.length === 0 || !fs.existsSync(state.filePath)) return false;
    const raw = fs.readFileSync(state.filePath, "utf8");
    if (!raw.toLowerCase().includes(`@${lower}`)) return false;
    return readEntriesFromFile(state.filePath, state.index).some(
      (msg) => extractMentionTargets(msg.text, [lower]).handlesLower.has(lower),
    );
  }

  reserveHandle(agentId: string, handle: string): () => void {
    const lower = normalizeHandle(handle).toLowerCase();
    if (!lower) return () => {};
    const key = `${agentId}::${lower}`;
    this.reservedHandleCounts.set(key, (this.reservedHandleCounts.get(key) ?? 0) + 1);
    this.agents.get(agentId)?.usedHandles.add(lower);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const prev = this.reservedHandleCounts.get(key) ?? 0;
      if (prev <= 1) {
        this.reservedHandleCounts.delete(key);
        const state = this.agents.get(agentId);
        if (state && this.canReleaseHandle(agentId, state, lower)) {
          state.usedHandles.delete(lower);
        }
      } else {
        this.reservedHandleCounts.set(key, prev - 1);
      }
    };
  }

  private getOrLoadAgent(agentId: string): AgentLocalState {
    const existing = this.agents.get(agentId);
    if (existing) return existing;

    const filePath = this.agentFilePath(agentId);
    const loaded = loadJsonlIndex(filePath, (threadSeq) => cursorKey(MAIN_MEMBER_KEY, threadSeq));

    const state: AgentLocalState = {
      filePath,
      fileSize: loaded.fileSize,
      nextSeq: loaded.nextSeq,
      index: loaded.index,
      indexByThread: loaded.indexByThread,
      referencedHandles: loaded.referencedHandles,
      clones: new Map(),
      deletedClones: new Map(),
      usedHandles: loaded.usedHandles,
      cloneThreads: new Map(),
      deletedCloneThreads: new Map(),
      cloneBornAtSeq: new Map(),
      cursors: loaded.cursors,
      deliveredSeqs: loaded.deliveredSeqs,
      beacons: new Map(),
      cloudUnread: new Map(),
    };
    const reservePrefix = `${agentId}::`;
    for (const key of this.reservedHandleCounts.keys()) {
      if (key.startsWith(reservePrefix)) state.usedHandles.add(key.slice(reservePrefix.length));
    }
    const expiredOnLoad = hydratePersistedClones(loadPersistedClones(this.clonesFilePath(agentId)), state, this.softDeleteTtlMs, Date.now(), this.maxDeletedClonesPerAgent);
    this.agents.set(agentId, state);
    if (expiredOnLoad.length > 0) this.persistClones(agentId, state);
    if (state.index.length > this.maxMessagesPerAgent || state.fileSize > this.maxFileBytes) {
      this.compact(agentId, state);
    }
    this.onAgentLoaded?.(agentId, [...state.clones.values()].map((c) => c.handle));
    return state;
  }

  private rebuildUsedHandles(agentId: string, state: AgentLocalState): void {
    const used = new Set<string>([...state.clones.keys(), ...state.deletedClones.keys()]);
    const reservePrefix = `${agentId}::`;
    for (const key of this.reservedHandleCounts.keys()) {
      if (key.startsWith(reservePrefix)) used.add(key.slice(reservePrefix.length));
    }
    for (const handle of state.referencedHandles) {
      if (CLONE_HANDLE_RE.test(handle)) used.add(handle);
    }
    state.usedHandles = used;
  }

  private allocateCloneHandle(agentId: string, state: AgentLocalState, mainHandle: string): string | null {
    const claim = (suffixNum: number): string | null => {
      const candidate = `${mainHandle}#${String(suffixNum).padStart(4, "0")}`;
      const lower = candidate.toLowerCase();
      if (state.usedHandles.has(lower) || state.clones.has(lower) || state.deletedClones.has(lower) || this.isHandleReserved(agentId, lower)) {
        return null;
      }
      state.usedHandles.add(lower);
      return candidate;
    };
    for (let pass = 0; pass < 2; pass += 1) {
      if (pass === 1) this.rebuildUsedHandles(agentId, state);
      for (let attempt = 0; attempt < 256; attempt += 1) {
        const hit = claim(crypto.randomInt(0, 10_000));
        if (hit) return hit;
      }
    }
    const start = crypto.randomInt(0, 10_000);
    for (let i = 0; i < 10_000; i += 1) {
      const hit = claim((start + i) % 10_000);
      if (hit) return hit;
    }
    return null;
  }

  private compact(agentId: string, state: AgentLocalState): void {
    const compacted = compactJsonlFile(
      this.stateDir,
      state.filePath,
      state.index,
      { maxMessagesPerAgent: this.maxMessagesPerAgent, maxFileBytes: this.maxFileBytes },
    );
    state.index = compacted.index;
    state.indexByThread = compacted.indexByThread;
    state.referencedHandles = compacted.referencedHandles;
    state.fileSize = compacted.fileSize;
    this.rebuildUsedHandles(agentId, state);
  }

  private appendRawRecord(
    agentId: string,
    state: AgentLocalState,
    record: StoredLocalMessage,
    rootTargets?: { everyone: boolean; handlesLower: ReadonlySet<string> },
  ): Message {
    const appended = appendJsonlRecord(this.stateDir, state.filePath, state.fileSize, record, rootTargets);
    state.index.push(appended.entry);
    pushThreadIndexEntry(state.indexByThread, appended.entry);
    recordMessageReferencedHandles(state.referencedHandles, appended.entry.senderLower, record.text);
    state.fileSize = appended.nextFileSize;
    if (state.index.length > this.maxMessagesPerAgent || state.fileSize > this.maxFileBytes) {
      this.compact(agentId, state);
    }
    return toWireMessage(record, this.channelBaseFor(agentId));
  }

  validateCreateClone(agentId: string, purposeRaw: string): string {
    const purpose = purposeRaw.trim();
    if (!purpose) {
      throw new LocalClonesError(400, "purpose_required", "clone create requires a non-empty --purpose");
    }
    if (purpose.length > MAX_PURPOSE_CHARS) {
      throw new LocalClonesError(400, "purpose_too_long", `clone purpose must be <= ${MAX_PURPOSE_CHARS} characters`);
    }
    const state = this.getOrLoadAgent(agentId);
    this.purgeExpiredInLoadedAgent(agentId, state, Date.now());
    if (state.clones.size >= this.maxClonesPerAgent) {
      throw new LocalClonesError(
        409,
        "clone_limit_reached",
        `maximum concurrent clones (${this.maxClonesPerAgent}) reached; delete a finished clone first`,
      );
    }
    return purpose;
  }

  createClone(
    agentId: string,
    mainHandleRaw: string,
    purposeRaw: string,
    override?: LocalCloneOverride,
    ownerDm?: { channelId: string; ref: string },
  ): LocalCloneRecord {
    const purpose = this.validateCreateClone(agentId, purposeRaw);
    const state = this.getOrLoadAgent(agentId);

    const mainHandle = normalizeHandle(mainHandleRaw);
    const allocated = this.allocateCloneHandle(agentId, state, mainHandle);
    if (!allocated) {
      throw new LocalClonesError(503, "clone_handle_exhausted", "unable to allocate a unique local clone handle");
    }

    const nowMs = Date.now();
    const record: LocalCloneRecord = {
      handle: allocated,
      purpose,
      status: "idle",
      createdAt: new Date(nowMs).toISOString(),
      lastSpokeAt: nowMs,
      ...(override ? { override: { ...override } } : {}),
      ...(ownerDm ? { ownerDmChannelId: ownerDm.channelId, ownerDmRef: ownerDm.ref } : {}),
    };
    state.clones.set(allocated.toLowerCase(), record);
    state.cloneThreads.set(allocated.toLowerCase(), new Set([null]));
    state.cloneBornAtSeq.set(allocated.toLowerCase(), state.nextSeq - 1);
    this.persistClones(agentId, state);
    return cloneRecordSnapshot(record);
  }

  getClone(agentId: string, handle: string): LocalCloneRecord | null {
    const state = this.getLoadedOrPersistedAgent(agentId);
    const found = state?.clones.get(normalizeHandle(handle).toLowerCase());
    return found ? cloneRecordSnapshot(found) : null;
  }

  listClones(agentId: string): LocalCloneRecord[] {
    const state = this.getLoadedOrPersistedAgent(agentId);
    return state ? [...state.clones.values()].map(cloneRecordSnapshot) : [];
  }

  findByOwnerDmChannelId(agentId: string, channelId: string): { record: LocalCloneRecord; deleted: boolean } | null {
    const state = this.getLoadedOrPersistedAgent(agentId);
    if (!state || !channelId) return null;
    this.purgeExpiredInLoadedAgent(agentId, state, Date.now());
    for (const [map, deleted] of [[state.clones, false], [state.deletedClones, true]] as const) {
      for (const c of map.values()) if (c.ownerDmChannelId === channelId) return { record: cloneRecordSnapshot(c), deleted };
    }
    return null;
  }

  listActiveOwnerDmChannelIds(agentId: string): string[] {
    const state = this.getLoadedOrPersistedAgent(agentId);
    if (!state) return [];
    const ids = new Set<string>();
    for (const c of [...state.clones.values(), ...state.deletedClones.values()]) {
      if (c.ownerDmChannelId) ids.add(c.ownerDmChannelId);
    }
    return [...ids];
  }

  setCloneOwnerDm(agentId: string, handle: string, ownerDm: { channelId: string; ref: string }): LocalCloneRecord | null {
    const state = this.getLoadedOrPersistedAgent(agentId);
    const clone = state?.clones.get(normalizeHandle(handle).toLowerCase());
    if (!state || !clone) return null;
    Object.assign(clone, { ownerDmChannelId: ownerDm.channelId, ownerDmRef: ownerDm.ref });
    this.persistClones(agentId, state);
    return cloneRecordSnapshot(clone);
  }

  setClonePurpose(agentId: string, handle: string, purposeRaw: string): boolean {
    const purpose = purposeRaw.trim().slice(0, MAX_PURPOSE_CHARS);
    const state = purpose ? this.getLoadedOrPersistedAgent(agentId) : null;
    const clone = state?.clones.get(normalizeHandle(handle).toLowerCase());
    if (!state || !clone || clone.purpose === purpose) return false;
    clone.purpose = purpose;
    this.persistClones(agentId, state);
    return true;
  }

  listPendingOwnerDmDeletes(agentId: string): string[] {
    return loadPendingOwnerDmDeletes(pendingOwnerDmDeletesFilePath(this.stateDir, agentId));
  }

  listPendingOwnerDmDeleteAgents(): string[] {
    return listPendingOwnerDmDeleteAgents(this.stateDir);
  }

  addPendingOwnerDmDelete(agentId: string, channelId: string): void {
    mutatePendingOwnerDmDeletes(this.stateDir, agentId, channelId, "add");
  }

  removePendingOwnerDmDelete(agentId: string, channelId: string): void {
    mutatePendingOwnerDmDeletes(this.stateDir, agentId, channelId, "remove");
  }

  getCloudUnreadSeq(agentId: string, cloneHandle: string, channelId: string): number | null {
    const prev = this.agents.get(agentId)?.cloudUnread.get(normalizeHandle(cloneHandle).toLowerCase());
    return prev?.channelId === channelId ? prev.latestSeq : null;
  }

  recordCloudUnread(agentId: string, cloneHandle: string, notice: { channelId: string; channel: string; latestSeq: number }): boolean {
    const state = this.getOrLoadAgent(agentId);
    const lower = normalizeHandle(cloneHandle).toLowerCase();
    const clone = state.clones.get(lower);
    if (!clone) return false;
    if (clone.ownerDmChannelId === notice.channelId && notice.channel && clone.ownerDmRef !== notice.channel) {
      clone.ownerDmRef = notice.channel;
      this.persistClones(agentId, state);
    }
    const prev = state.cloudUnread.get(lower);
    const now = new Date().toISOString();
    if (prev?.channelId === notice.channelId) {
      if (notice.latestSeq >= prev.latestSeq) Object.assign(prev, { latestSeq: notice.latestSeq, channel: notice.channel, time: now });
      return prev.latestSeq > prev.admittedSeq;
    }
    state.cloudUnread.set(lower, { ...notice, admittedSeq: 0, time: now });
    return notice.latestSeq > 0;
  }

  touchCloneLastSpokeAt(agentId: string, handle: string, now = Date.now()): void {
    const state = this.getLoadedOrPersistedAgent(agentId);
    const clone = state?.clones.get(normalizeHandle(handle).toLowerCase());
    if (!clone || now <= clone.lastSpokeAt) return;
    clone.lastSpokeAt = now;
    this.persistClones(agentId, state!);
  }

  loadedAgentIdsWithClones(): string[] {
    return listActiveCloneAgentIds(this.stateDir, this.agents);
  }

  setCloneStatus(agentId: string, handle: string, status: LocalCloneStatus): void {
    const state = this.agents.get(agentId);
    const clone = state?.clones.get(normalizeHandle(handle).toLowerCase());
    if (clone) clone.status = status;
  }

  setCloneExternalSessionId(
    agentId: string,
    handle: string,
    externalSessionId: string | null | undefined,
    backendId?: string | null,
    accountId?: string | null,
  ): void {
    const state = this.getLoadedOrPersistedAgent(agentId);
    const clone = state?.clones.get(normalizeHandle(handle).toLowerCase());
    if (!state || !clone) return;
    if (applyCloneExternalSession(clone, externalSessionId, backendId, accountId)) {
      this.persistClones(agentId, state);
    }
  }

  private canReleaseHandle(agentId: string, state: AgentLocalState, lower: string): boolean {
    return !state.clones.has(lower) && !state.deletedClones.has(lower)
      && !this.isHandleReserved(agentId, lower) && !this.isHandleReferencedInLog(state, lower);
  }

  private purgeExpiredInLoadedAgent(agentId: string, state: AgentLocalState, now: number): string[] {
    const purged = purgeExpiredInAgentState(state, this.softDeleteTtlMs, now, (l) => this.canReleaseHandle(agentId, state, l));
    if (purged.length > 0) this.persistClones(agentId, state);
    return purged;
  }

  deleteClone(agentId: string, handle: string): LocalCloneRecord | null {
    const state = this.getLoadedOrPersistedAgent(agentId);
    if (!state) return null;
    const removed = hardDeleteCloneInState(state, normalizeHandle(handle).toLowerCase(), (l) => this.canReleaseHandle(agentId, state, l));
    if (removed) this.persistClones(agentId, state);
    return removed;
  }

  softDeleteClone(
    agentId: string, handle: string, now = Date.now(), onEvicted?: (h: readonly string[]) => void, clearOwnerDm = false,
  ): LocalCloneRecord | null {
    const state = this.getLoadedOrPersistedAgent(agentId);
    if (!state) return null;
    this.purgeExpiredInLoadedAgent(agentId, state, now);
    const res = softDeleteCloneInState(
      state, normalizeHandle(handle).toLowerCase(), now, this.maxDeletedClonesPerAgent,
      (l) => this.canReleaseHandle(agentId, state, l), clearOwnerDm,
    );
    if (!res) return null;
    this.persistClones(agentId, state);
    if (res.evictedHandles.length > 0) onEvicted?.(res.evictedHandles);
    return res.record;
  }

  recoverClone(agentId: string, handle: string, now = Date.now()): LocalCloneRecord {
    const clean = normalizeHandle(handle);
    const state = this.getLoadedOrPersistedAgent(agentId);
    if (!state) throw new LocalClonesError(404, "clone_not_found", `recoverable soft-deleted clone ${clean} not found or expired`);
    this.purgeExpiredInLoadedAgent(agentId, state, now);
    const restored = recoverCloneInState(state, clean, this.maxClonesPerAgent, now);
    this.persistClones(agentId, state);
    return restored;
  }

  getDeletedClone(agentId: string, handle: string): LocalCloneRecord | null {
    const found = this.getLoadedOrPersistedAgent(agentId)?.deletedClones.get(normalizeHandle(handle).toLowerCase());
    return found ? cloneRecordSnapshot(found) : null;
  }

  listDeletedClones(agentId: string, now = Date.now()): SoftDeletedCloneInfo[] {
    const state = this.getLoadedOrPersistedAgent(agentId);
    if (!state) return [];
    this.purgeExpiredInLoadedAgent(agentId, state, now);
    return listSortedSoftDeletedClones(state.deletedClones, this.softDeleteTtlMs);
  }

  hasAnyPersistedClone(agentId: string, handle: string): boolean {
    const state = this.getLoadedOrPersistedAgent(agentId);
    const lower = normalizeHandle(handle).toLowerCase();
    return Boolean(state && (state.clones.has(lower) || state.deletedClones.has(lower)));
  }

  listPreservedCloneHandles(agentId: string): string[] {
    const state = this.getLoadedOrPersistedAgent(agentId);
    if (!state) return [];
    return [...state.clones.values(), ...state.deletedClones.values()].map((c) => c.handle);
  }

  purgeExpiredDeletedClones(agentId: string, now = Date.now()): { handles: string[]; hasRemainingClones: boolean } {
    const loaded = this.agents.get(agentId);
    if (loaded) {
      const handles = this.purgeExpiredInLoadedAgent(agentId, loaded, now);
      return { handles, hasRemainingClones: loaded.clones.size + loaded.deletedClones.size > 0 };
    }
    const filePath = this.clonesFilePath(agentId);
    return fs.existsSync(filePath)
      ? purgeExpiredPersistedClonesFile(this.stateDir, filePath, this.softDeleteTtlMs, now)
      : { handles: [], hasRemainingClones: false };
  }

  purgeAllExpiredDeletedClones(now = Date.now(), onError?: (agentId: string, error: unknown) => void): PurgedDeletedAgentClones[] {
    const results: PurgedDeletedAgentClones[] = [];
    const loadedSanitized = new Set<string>();
    for (const [agentId, state] of this.agents) {
      loadedSanitized.add(sanitizeAgentId(agentId));
      try {
        const handles = this.purgeExpiredInLoadedAgent(agentId, state, now);
        if (handles.length > 0) results.push({ agentId, handles, hasRemainingClones: state.clones.size + state.deletedClones.size > 0 });
      } catch (err) {
        onError?.(agentId, err);
      }
    }
    results.push(...purgeExpiredPersistedClonesOnDisk(this.stateDir, loadedSanitized, this.softDeleteTtlMs, now, onError));
    return results;
  }

  listMembers(
    agentId: string,
    mainMember: { handle: string; name: string; online: boolean; status?: { emoji?: string; text?: string } },
  ): ServerMember[] {
    return buildLocalMembersList(this.listClones(agentId), mainMember);
  }

  appendMessage(agentId: string, input: AppendMessageInput): AppendMessageResult {
    const text = input.text;
    const hasAttachments = Array.isArray(input.attachments) && input.attachments.length > 0;
    if (typeof text !== "string" || (text.trim().length === 0 && !hasAttachments)) {
      throw new LocalClonesError(400, "empty_message", "message text is required");
    }
    if (Buffer.byteLength(text, "utf8") > LOCAL_CLONES_MAX_TEXT_BYTES) {
      throw new LocalClonesError(
        413,
        "message_too_large",
        `message text exceeds 256 KiB (${LOCAL_CLONES_MAX_TEXT_BYTES} UTF-8 bytes) limit`,
      );
    }

    const state = this.getOrLoadAgent(agentId);
    const threadSeq = input.threadSeq;
    if (threadSeq !== null) {
      const exists = state.index.some(
        (e) => (e.threadSeq === null && e.seq === threadSeq) || e.threadSeq === threadSeq,
      );
      if (!exists) {
        throw new LocalClonesError(404, "thread_not_found", `local thread ${this.channelBaseFor(agentId)}/#${threadSeq} not found`);
      }
    }

    const senderNorm = normalizeHandle(input.senderHandle);
    const senderLower = input.senderHandle.toLowerCase() === "@system" ? "@system" : senderNorm.toLowerCase();
    const mainNorm = normalizeHandle(input.mainHandle);
    const mainLower = mainNorm.toLowerCase();

    let replyTo: { seq: string; sender: string } | undefined;
    if (input.replyToSeq !== undefined) {
      const targetEntry = state.index.find((e) => e.seq === input.replyToSeq && e.threadSeq === threadSeq);
      if (targetEntry) {
        const targetRow = readEntriesFromFile(state.filePath, [targetEntry])[0];
        if (targetRow) {
          const targetSender = targetRow.sender.startsWith("@") ? targetRow.sender : `@${targetRow.sender}`;
          replyTo = { seq: `#${targetRow.seq}`, sender: targetSender };
        }
      }
    }

    const { everyone, handlesLower } = extractMentionTargets(text, [
      mainNorm,
      ...[...state.clones.values()].map((c) => c.handle),
    ]);

    const seq = state.nextSeq++;
    const senderRole: "main" | "clone" | "system" = senderLower === "@system"
      ? "system"
      : input.isMain
        ? "main"
        : "clone";
    const stored: StoredLocalMessage = {
      seq,
      threadSeq,
      sender: senderRole === "system" ? "@system" : senderNorm,
      senderRole,
      text,
      ...(hasAttachments ? { attachments: input.attachments } : {}),
      ...(replyTo ? { replyTo } : {}),
      time: new Date().toISOString(),
    };
    const message = this.appendRawRecord(
      agentId,
      state,
      stored,
      threadSeq === null ? { everyone, handlesLower } : undefined,
    );

    let shouldPersistClones = false;
    if (senderRole !== "system") {
      const mKey = memberKey(senderNorm, input.isMain);
      const cKey = cursorKey(mKey, threadSeq);
      state.cursors.set(cKey, seq);
      state.deliveredSeqs.set(cKey, seq);
      if (!input.isMain) {
        let threads = state.cloneThreads.get(senderLower);
        if (!threads) {
          threads = new Set([null]);
          state.cloneThreads.set(senderLower, threads);
        }
        threads.add(threadSeq);
        const senderClone = state.clones.get(senderLower);
        if (senderClone) {
          senderClone.lastSpokeAt = Date.now();
          shouldPersistClones = true;
        }
      }
    }

    // Resolve recipients:
    // - Root (`threadSeq === null`): main + ONLY clones explicitly hit by `@handle` or `@everyone`
    //   (invalid/deleted handles drop silently and never fall back to broadcast).
    // - Side thread (`threadSeq !== null`): main + existing thread participants + newly
    //   `@handle` / `@everyone` mentioned clones (excluding sender).
    const wakesMain = senderLower !== mainLower;
    const wakeClones: string[] = [];

    for (const clone of state.clones.values()) {
      const lower = clone.handle.toLowerCase();
      if (lower === senderLower) continue;
      const inSideThread = threadSeq !== null && Boolean(state.cloneThreads.get(lower)?.has(threadSeq));
      if (inSideThread || everyone || handlesLower.has(lower)) {
        wakeClones.push(clone.handle);
      }
    }

    // Circuit breaker: cap consecutive clone-only turns per thread (excluding @system; applies even on @everyone).
    if (!input.isMain && senderRole === "clone" && wakeClones.length > 0) {
      let consecutiveCloneTurns = 0;
      for (let i = state.index.length - 1; i >= 0; i -= 1) {
        const entry = state.index[i]!;
        if (entry.threadSeq !== threadSeq) continue;
        if (entry.senderRole === "system" || entry.mainOnly) continue;
        if (entry.senderRole === "main") break;
        consecutiveCloneTurns += 1;
        if (consecutiveCloneTurns >= this.maxConsecutiveCloneTurns) break;
      }
      if (consecutiveCloneTurns >= this.maxConsecutiveCloneTurns) {
        if (shouldPersistClones) this.persistClones(agentId, state);
        const noticeSeq = state.nextSeq++;
        const noticeRecord: StoredLocalMessage = {
          seq: noticeSeq,
          threadSeq,
          sender: "@system",
          senderRole: "system",
          text: `Paused automatic clone-to-clone replies after ${this.maxConsecutiveCloneTurns} consecutive clone turns in this thread. @${mainNorm} please review or steer to resume.`,
          time: new Date().toISOString(),
        };
        const circuitBreakerNotice = this.appendRawRecord(agentId, state, noticeRecord);
        return {
          message,
          threadSeq,
          wakeTargets: [mainNorm],
          circuitBreakerNotice,
        };
      }
    }

    // Register thread participation ONLY after circuit breaker allows waking clones.
    for (const cloneHandle of wakeClones) {
      const lower = cloneHandle.toLowerCase();
      let threads = state.cloneThreads.get(lower);
      if (!threads) {
        threads = new Set([null]);
        state.cloneThreads.set(lower, threads);
      }
      if (threadSeq !== null && !threads.has(threadSeq)) {
        shouldPersistClones = true;
      }
      threads.add(threadSeq);
    }
    if (shouldPersistClones) {
      this.persistClones(agentId, state);
    }

    const wakeTargets: string[] = [];
    if (wakesMain) wakeTargets.push(mainNorm);
    for (const cloneHandle of wakeClones) wakeTargets.push(cloneHandle);
    return { message, threadSeq, wakeTargets };
  }

  appendCloneNotice(
    agentId: string,
    cloneHandle: string,
    mainHandle: string,
    threadSeq: number | null,
    text: string,
  ): Message {
    const state = this.getOrLoadAgent(agentId);
    const seq = state.nextSeq++;
    return this.appendRawRecord(agentId, state, {
      seq,
      threadSeq,
      sender: normalizeHandle(cloneHandle),
      senderRole: "clone",
      mainOnly: true,
      text: `${text} @${normalizeHandle(mainHandle)}`,
      time: new Date().toISOString(),
    });
  }

  readHistory(
    agentId: string,
    query: {
      threadSeq: number | null;
      before?: number;
      after?: number;
      around?: number;
      limit?: number;
    },
  ): Page<Message> {
    const state = this.getOrLoadAgent(agentId);
    const limit = Math.min(100, Math.max(1, query.limit ?? 50));
    const scoped = state.indexByThread.get(query.threadSeq) ?? [];
    const { selected, hasMore } = selectHistorySlice(scoped, query, limit);

    const channelBase = this.channelBaseFor(agentId);
    const rows = readEntriesFromFile(state.filePath, selected);
    return {
      items: rows.map((row) => toWireMessage(row, channelBase)),
      hasMore,
    };
  }

  private collectUnreadEntries(
    state: AgentLocalState,
    memberHandle: string,
    isMain: boolean,
    includeDelivered: boolean,
  ): MsgIndexEntry[] {
    const mKey = memberKey(memberHandle, isMain);
    const allowedThreads = isMain ? null : state.cloneThreads.get(mKey);
    if (!isMain && (!allowedThreads || allowedThreads.size === 0)) return [];
    const bornAtSeq = isMain ? 0 : (state.cloneBornAtSeq.get(mKey) ?? 0);
    return collectUnreadFromIndex({
      indexByThread: state.indexByThread,
      cursors: state.cursors,
      deliveredSeqs: state.deliveredSeqs,
      allowedThreads: allowedThreads ?? null,
      mKey,
      isMain,
      includeDelivered,
      bornAtSeq,
    });
  }

  hasLocalBeacon(agentId: string, memberHandle: string, beaconId: string, isMain = false): boolean {
    const state = this.agents.get(agentId);
    return state ? hasLocalBeaconInMap(state.beacons, memberKey(memberHandle, isMain), beaconId) : false;
  }

  ackBeacon(agentId: string, memberHandle: string, beaconId: string, isMain = false): Cursor[] | null {
    const state = this.agents.get(agentId);
    if (!state) return null;
    return ackLocalBeaconInMap(state.beacons, state.cursors, state.deliveredSeqs, memberKey(memberHandle, isMain), beaconId, this.channelBaseFor(agentId));
  }

  hasUnreadForMember(agentId: string, memberHandle: string, isMain = true): boolean {
    const state = this.agents.get(agentId);
    return state ? this.collectUnreadEntries(state, memberHandle, isMain, true).length > 0 : false;
  }

  hasUndeliveredForClone(agentId: string, cloneHandle: string): boolean {
    const state = this.agents.get(agentId);
    if (!state) return false;
    const cloud = state.cloudUnread.get(memberKey(cloneHandle, false));
    return this.collectUnreadEntries(state, cloneHandle, false, false).length > 0
      || Boolean(cloud && cloud.latestSeq > cloud.admittedSeq);
  }

  checkAlignment(
    agentId: string,
    memberHandle: string,
    threadSeq: number | null,
    isMain = false,
  ): LocalAlignmentCheck {
    const state = this.getOrLoadAgent(agentId);
    const mKey = memberKey(memberHandle, isMain);
    const channel = formatLocalChannelRef(threadSeq, this.channelBaseFor(agentId));
    // Clones only align on threads they participate in (matches pullInbox thread scoping, preventing 409 deadlock).
    if (!isMain && !state.cloneThreads.get(mKey)?.has(threadSeq)) {
      return { blocked: false, unreadCount: 0, channel };
    }
    const bornAtSeq = isMain ? 0 : (state.cloneBornAtSeq.get(mKey) ?? 0);
    const lastRead = Math.max(state.cursors.get(cursorKey(mKey, threadSeq)) ?? 0, bornAtSeq);
    const entries = state.indexByThread.get(threadSeq);
    let unreadCount = 0;
    let latestSeq = 0;
    if (entries && entries.length > 0) {
      const start = lowerBoundSeq(entries, lastRead + 1);
      for (let i = start; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (!isEntryRelevantToMember(entry, mKey, isMain)) continue;
        unreadCount += 1;
        if (entry.seq > latestSeq) latestSeq = entry.seq;
      }
    }
    if (unreadCount === 0) return { blocked: false, unreadCount: 0, channel };
    return { blocked: true, unreadCount, latestMsgRef: `${channel}#${latestSeq}`, channel };
  }

  /** Prepare an unread wake batch (`autoAck: true` advances cursors on commit; else issues `[ack:lxxx]` or `[ack:rxxx]`). */
  issueUnreadBatch(
    agentId: string,
    memberHandle: string,
    options: { isMain: boolean; max?: number; maxBytes?: number; autoAck?: boolean },
  ): PullUnreadResult {
    const state = this.getOrLoadAgent(agentId);
    const mKey = memberKey(memberHandle, options.isMain);
    const unread = this.collectUnreadEntries(state, memberHandle, options.isMain, false);
    const cloud = !options.isMain ? state.cloudUnread.get(mKey) : undefined;
    const cloudSeq = cloud && cloud.latestSeq > cloud.admittedSeq ? cloud.latestSeq : 0;
    if (unread.length === 0 && !cloudSeq) {
      return { messages: [], hasMore: false, ackBeaconId: null, commitDelivery: () => {}, revertDelivery: () => {} };
    }

    const limit = Math.max(1, options.max ?? 20);
    const localLimit = cloudSeq ? Math.max(0, limit - 1) : limit;
    const maxBytes = options.maxBytes ?? 32 * 1024;
    const batch: MsgIndexEntry[] = [];
    let batchBytes = 0;
    for (const entry of unread) {
      if (batch.length >= localLimit || (batch.length > 0 && batchBytes + entry.length > maxBytes)) break;
      batch.push(entry);
      batchBytes += entry.length;
    }
    const maxSeqByThread = new Map<number | null, number>();
    for (const entry of batch) {
      if (entry.seq > (maxSeqByThread.get(entry.threadSeq) ?? 0)) maxSeqByThread.set(entry.threadSeq, entry.seq);
    }

    const autoAck = options.autoAck === true;
    const channelBase = this.channelBaseFor(agentId);
    const ackBeaconId = autoAck || maxSeqByThread.size === 0
      ? null
      : allocateLocalBeacon(state.beacons, mKey, maxSeqByThread, "l", MAX_BEACONS_PER_MEMBER);
    const messages = readEntriesFromFile(state.filePath, batch).map((row) => toWireMessage(row, channelBase));
    if (cloud && cloudSeq) {
      messages.push({
        seq: `#${cloudSeq}`, channel: cloud.channel, sender: "@system", time: cloud.time,
        content: { text: `New unread in ${cloud.channel} (up to #${cloudSeq}). Run \`alook inbox pull\` to read.` },
      });
    }
    const prevDelivered = new Map<string, number>();
    const prevCursors = new Map<string, number>();
    let prevCloudAdmitted: number | null = null;
    let committed = false;
    return {
      messages,
      hasMore: batch.length < unread.length,
      ackBeaconId,
      commitDelivery: () => {
        if (!options.isMain && !state.clones.has(mKey)) return;
        for (const [threadSeq, seq] of maxSeqByThread) {
          const cKey = cursorKey(mKey, threadSeq);
          const prevDel = setMaxSeq(state.deliveredSeqs, cKey, seq);
          if (!prevDelivered.has(cKey)) prevDelivered.set(cKey, prevDel);
          if (autoAck) {
            const prevCur = setMaxSeq(state.cursors, cKey, seq);
            if (!prevCursors.has(cKey)) prevCursors.set(cKey, prevCur);
          }
        }
        if (autoAck) pruneSatisfiedBeaconsInMap(state.beacons, state.cursors, mKey);
        if (cloud && cloudSeq && state.cloudUnread.get(mKey) === cloud) {
          prevCloudAdmitted ??= cloud.admittedSeq;
          cloud.admittedSeq = Math.max(cloud.admittedSeq, cloudSeq);
        }
        committed = true;
      },
      revertDelivery: () => {
        if (!committed || (!options.isMain && !state.clones.has(mKey))) return;
        for (const [threadSeq] of maxSeqByThread) {
          const cKey = cursorKey(mKey, threadSeq);
          if (autoAck && prevCursors.has(cKey)) setOrDeleteSeq(state.cursors, cKey, prevCursors.get(cKey)!);
          const floor = Math.max(prevDelivered.get(cKey) ?? 0, state.cursors.get(cKey) ?? 0);
          setOrDeleteSeq(state.deliveredSeqs, cKey, floor);
        }
        if (cloud && prevCloudAdmitted !== null && state.cloudUnread.get(mKey) === cloud && cloud.admittedSeq === cloudSeq) {
          cloud.admittedSeq = prevCloudAdmitted;
        }
        prevCloudAdmitted = null;
        committed = false;
      },
    };
  }

  /** Standard `alook inbox pull [--ack <id|ref>]` against the local clones store. */
  pullInbox(
    agentId: string,
    memberHandle: string,
    options: { isMain: boolean; ack?: string; max?: number; threadSeq?: number | null },
  ): LocalInboxPullResult {
    const state = this.getOrLoadAgent(agentId);
    const mKey = memberKey(memberHandle, options.isMain);
    const beaconApplied = typeof options.ack === "string" && options.ack.trim().length > 0
      ? this.ackBeacon(agentId, memberHandle, options.ack, options.isMain)
      : null;

    const allUnread = this.collectUnreadEntries(state, memberHandle, options.isMain, true);
    const unread = options.threadSeq !== undefined
      ? allUnread.filter((entry) => entry.threadSeq === options.threadSeq)
      : allUnread;
    const limit = Math.min(100, Math.max(1, options.max ?? 50));
    const batch = unread.slice(0, limit);
    const appliedByChannel = new Map<string, number>();
    for (const c of beaconApplied ?? []) setMaxSeq(appliedByChannel, c.channel, c.seq);

    const channelBase = this.channelBaseFor(agentId);
    for (const entry of batch) {
      const cKey = cursorKey(mKey, entry.threadSeq);
      setMaxSeq(state.cursors, cKey, entry.seq);
      setMaxSeq(state.deliveredSeqs, cKey, entry.seq);
      setMaxSeq(appliedByChannel, formatLocalChannelRef(entry.threadSeq, channelBase), entry.seq);
    }
    pruneSatisfiedBeaconsInMap(state.beacons, state.cursors, mKey);

    return {
      messages: readEntriesFromFile(state.filePath, batch).map((row) => toWireMessage(row, channelBase)),
      hasMore: unread.length > limit,
      markedCount: 0,
      ackApplied: [...appliedByChannel.entries()].map(([channel, seq]) => ({ channel, seq })),
      ackFailed: [],
      ackedLocalBeacon: beaconApplied !== null,
    };
  }

  /** Permanently deletes an agent's in-memory state and persisted JSONL history (called on `bot:removed`). */
  wipeAgent(agentId: string): void {
    const paths = [
      this.agentFilePath(agentId),
      this.clonesFilePath(agentId),
      pendingOwnerDmDeletesFilePath(this.stateDir, agentId),
    ];
    this.agents.delete(agentId);
    for (const file of paths) { try { fs.rmSync(file, { force: true }); } catch {} }
  }

  /** Clears in-memory active clones on daemon shutdown while keeping persisted JSONL histories intact. */
  closeAll(): void { this.agents.clear(); }
}
