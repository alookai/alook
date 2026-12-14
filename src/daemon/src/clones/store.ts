import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  LOCAL_CLONES_REF,
  type Cursor,
  type Message,
  type Page,
  type ServerMember,
} from "../server/contract.js";
import {
  CLONE_HANDLE_RE,
  appendJsonlRecord,
  compactJsonlFile,
  cursorKey,
  extractMentionTargets,
  formatLocalChannelRef,
  loadJsonlIndex,
  loadPersistedClones,
  normalizeHandle,
  parseLastSpokeAt,
  readEntriesFromFile,
  sanitizeAgentId,
  savePersistedClones,
  toWireMessage,
  type MsgIndexEntry,
  type PersistedCloneRecord,
  type StoredLocalMessage,
} from "./jsonl-log.js";

export { extractMentionTargets, normalizeHandle };

export type LocalCloneStatus = "idle" | "working";

export interface LocalCloneRecord {
  handle: string;
  purpose: string;
  status: LocalCloneStatus;
  createdAt: string;
  lastSpokeAt: number;
  externalSessionId?: string;
  backendId?: string;
}

export interface LocalClonesStoreOptions {
  maxMessagesPerAgent?: number;
  maxFileBytes?: number;
  maxConsecutiveCloneTurns?: number;
  maxClonesPerAgent?: number;
  onAgentLoaded?: (agentId: string, activeCloneHandles: readonly string[]) => void;
}

export class LocalClonesError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "LocalClonesError";
  }
}

interface LocalBeaconEntry {
  id: string;
  cursors: Map<number | null, number>;
}

interface AgentLocalState {
  filePath: string;
  fileSize: number;
  nextSeq: number;
  index: MsgIndexEntry[];
  clones: Map<string, LocalCloneRecord>;
  usedHandles: Set<string>;
  cloneThreads: Map<string, Set<number | null>>;
  cloneBornAtSeq: Map<string, number>;
  cursors: Map<string, number>;
  deliveredSeqs: Map<string, number>;
  beacons: Map<string, LocalBeaconEntry[]>;
}

const DEFAULT_MAX_MESSAGES_PER_AGENT = 5_000;
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_CONSECUTIVE_CLONE_TURNS = 6;
const DEFAULT_MAX_CLONES_PER_AGENT = 32;
const MAX_PURPOSE_CHARS = 500;
const MAIN_MEMBER_KEY = "__main__";

function memberKey(memberHandle: string, isMain: boolean): string {
  return isMain ? MAIN_MEMBER_KEY : normalizeHandle(memberHandle).toLowerCase();
}

export interface AppendMessageInput {
  senderHandle: string;
  isMain: boolean;
  mainHandle: string;
  threadSeq: number | null;
  text: string;
  replyToSeq?: number;
}

export interface AppendMessageResult {
  message: Message;
  threadSeq: number | null;
  wakeTargets: string[];
  circuitBreakerNotice?: Message;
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

const MAX_BEACONS_PER_MEMBER = 32;

export class LocalClonesStore {
  private readonly agents = new Map<string, AgentLocalState>();
  private readonly reservedHandleCounts = new Map<string, number>();
  private readonly maxMessagesPerAgent: number;
  private readonly maxFileBytes: number;
  private readonly maxConsecutiveCloneTurns: number;
  private readonly onAgentLoaded?: (agentId: string, activeCloneHandles: readonly string[]) => void;
  readonly maxClonesPerAgent: number;

  constructor(
    private readonly stateDir: string,
    options: LocalClonesStoreOptions = {},
  ) {
    this.maxMessagesPerAgent = options.maxMessagesPerAgent ?? DEFAULT_MAX_MESSAGES_PER_AGENT;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxConsecutiveCloneTurns = options.maxConsecutiveCloneTurns ?? DEFAULT_MAX_CONSECUTIVE_CLONE_TURNS;
    this.maxClonesPerAgent = options.maxClonesPerAgent ?? DEFAULT_MAX_CLONES_PER_AGENT;
    this.onAgentLoaded = options.onAgentLoaded;
    // Intentionally lazy: do NOT read any per-bot JSONL files at startup (0 startup RAM).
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
    const records: PersistedCloneRecord[] = [];
    for (const [lower, clone] of state.clones) {
      const sideThreads = [...(state.cloneThreads.get(lower) ?? [])]
        .filter((t): t is number => t !== null)
        .sort((a, b) => a - b);
      records.push({
        handle: clone.handle,
        purpose: clone.purpose,
        createdAt: clone.createdAt,
        lastSpokeAt: clone.lastSpokeAt,
        ...(clone.externalSessionId ? { externalSessionId: clone.externalSessionId } : {}),
        ...(clone.backendId ? { backendId: clone.backendId } : {}),
        ...(sideThreads.length > 0 ? { threads: sideThreads } : {}),
      });
    }
    savePersistedClones(this.stateDir, this.clonesFilePath(agentId), records);
  }

  private isHandleReserved(agentId: string, lower: string): boolean {
    return (this.reservedHandleCounts.get(`${agentId}::${lower}`) ?? 0) > 0;
  }

  private isHandleReferencedInLog(state: AgentLocalState, lower: string): boolean {
    if (state.index.some((e) => e.senderLower === lower)) return true;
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
        if (state && !state.clones.has(lower) && !this.isHandleReferencedInLog(state, lower)) {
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
      clones: new Map(),
      usedHandles: loaded.usedHandles,
      cloneThreads: new Map(),
      cloneBornAtSeq: new Map(),
      cursors: loaded.cursors,
      deliveredSeqs: loaded.deliveredSeqs,
      beacons: new Map(),
    };
    const reservePrefix = `${agentId}::`;
    for (const key of this.reservedHandleCounts.keys()) {
      if (key.startsWith(reservePrefix)) state.usedHandles.add(key.slice(reservePrefix.length));
    }
    for (const persisted of loadPersistedClones(this.clonesFilePath(agentId))) {
      const lower = normalizeHandle(persisted.handle).toLowerCase();
      if (!lower || state.clones.has(lower)) continue;
      state.clones.set(lower, {
        handle: persisted.handle,
        purpose: persisted.purpose,
        status: "idle",
        createdAt: persisted.createdAt,
        lastSpokeAt: parseLastSpokeAt(persisted.lastSpokeAt, persisted.createdAt),
        ...(persisted.externalSessionId ? { externalSessionId: persisted.externalSessionId } : {}),
        ...(persisted.backendId ? { backendId: persisted.backendId } : {}),
      });
      state.usedHandles.add(lower);
      const threads = new Set<number | null>([null, ...(persisted.threads ?? [])]);
      if (persisted.threads === undefined) {
        for (const entry of state.index) {
          if (entry.senderLower === lower && entry.threadSeq !== null) {
            threads.add(entry.threadSeq);
          }
        }
      }
      state.cloneThreads.set(lower, threads);
      state.cloneBornAtSeq.set(lower, state.nextSeq - 1);
    }
    this.agents.set(agentId, state);
    if (state.index.length > this.maxMessagesPerAgent || state.fileSize > this.maxFileBytes) {
      this.compact(agentId, state);
    }
    this.onAgentLoaded?.(agentId, [...state.clones.values()].map((c) => c.handle));
    return state;
  }

  private rebuildUsedHandles(agentId: string, state: AgentLocalState): void {
    const used = new Set<string>(state.clones.keys());
    const reservePrefix = `${agentId}::`;
    for (const key of this.reservedHandleCounts.keys()) {
      if (key.startsWith(reservePrefix)) used.add(key.slice(reservePrefix.length));
    }
    for (const entry of state.index) {
      if (entry.senderRole === "clone") used.add(entry.senderLower);
    }
    if (state.index.length > 0) {
      for (const msg of readEntriesFromFile(state.filePath, state.index)) {
        for (const handle of extractMentionTargets(msg.text).handlesLower) {
          if (CLONE_HANDLE_RE.test(handle)) used.add(handle);
        }
      }
    }
    state.usedHandles = used;
  }

  private allocateCloneHandle(agentId: string, state: AgentLocalState, mainHandle: string): string | null {
    const claim = (suffixNum: number): string | null => {
      const candidate = `${mainHandle}#${String(suffixNum).padStart(4, "0")}`;
      const lower = candidate.toLowerCase();
      if (state.usedHandles.has(lower) || state.clones.has(lower) || this.isHandleReserved(agentId, lower)) {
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
    state.fileSize = compacted.fileSize;
    this.rebuildUsedHandles(agentId, state);
  }

  private appendRawRecord(agentId: string, state: AgentLocalState, record: StoredLocalMessage): Message {
    const appended = appendJsonlRecord(this.stateDir, state.filePath, state.fileSize, record);
    state.index.push(appended.entry);
    state.fileSize = appended.nextFileSize;
    if (state.index.length > this.maxMessagesPerAgent || state.fileSize > this.maxFileBytes) {
      this.compact(agentId, state);
    }
    return toWireMessage(record);
  }

  createClone(agentId: string, mainHandleRaw: string, purposeRaw: string): LocalCloneRecord {
    const purpose = purposeRaw.trim();
    if (!purpose) {
      throw new LocalClonesError(400, "purpose_required", "clone create requires a non-empty --purpose");
    }
    if (purpose.length > MAX_PURPOSE_CHARS) {
      throw new LocalClonesError(400, "purpose_too_long", `clone purpose must be <= ${MAX_PURPOSE_CHARS} characters`);
    }
    const state = this.getOrLoadAgent(agentId);
    if (state.clones.size >= this.maxClonesPerAgent) {
      throw new LocalClonesError(
        409,
        "clone_limit_reached",
        `maximum concurrent clones (${this.maxClonesPerAgent}) reached; delete a finished clone first`,
      );
    }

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
    };
    state.clones.set(allocated.toLowerCase(), record);
    state.cloneThreads.set(allocated.toLowerCase(), new Set([null]));
    state.cloneBornAtSeq.set(allocated.toLowerCase(), state.nextSeq - 1);
    this.persistClones(agentId, state);
    return { ...record };
  }

  getClone(agentId: string, handle: string): LocalCloneRecord | null {
    const state = this.getLoadedOrPersistedAgent(agentId);
    if (!state) return null;
    const found = state.clones.get(normalizeHandle(handle).toLowerCase());
    return found ? { ...found } : null;
  }

  listClones(agentId: string): LocalCloneRecord[] {
    const state = this.getLoadedOrPersistedAgent(agentId);
    if (!state) return [];
    return [...state.clones.values()].map((c) => ({ ...c }));
  }

  loadedAgentIdsWithClones(): string[] {
    const ids: string[] = [];
    for (const [agentId, state] of this.agents) {
      if (state.clones.size > 0) ids.push(agentId);
    }
    return ids;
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
  ): void {
    const state = this.getLoadedOrPersistedAgent(agentId);
    const clone = state?.clones.get(normalizeHandle(handle).toLowerCase());
    if (!state || !clone) return;
    const normalized = typeof externalSessionId === "string" && externalSessionId.trim().length > 0
      ? externalSessionId.trim()
      : undefined;
    const nextBackendId = backendId !== undefined
      ? (typeof backendId === "string" && backendId.trim().length > 0 ? backendId.trim() : undefined)
      : (normalized ? clone.backendId : undefined);
    if (clone.externalSessionId === normalized && clone.backendId === nextBackendId) return;
    if (normalized) clone.externalSessionId = normalized;
    else delete clone.externalSessionId;
    if (nextBackendId) clone.backendId = nextBackendId;
    else delete clone.backendId;
    this.persistClones(agentId, state);
  }

  private removeCloneFromState(agentId: string, state: AgentLocalState, lower: string): LocalCloneRecord | null {
    const existing = state.clones.get(lower);
    if (!existing) return null;
    state.clones.delete(lower);
    state.cloneThreads.delete(lower);
    state.cloneBornAtSeq.delete(lower);
    state.beacons.delete(lower);
    const prefix = `${lower}::`;
    for (const key of [...state.cursors.keys()]) {
      if (key.startsWith(prefix)) state.cursors.delete(key);
    }
    for (const key of [...state.deliveredSeqs.keys()]) {
      if (key.startsWith(prefix)) state.deliveredSeqs.delete(key);
    }
    if (!this.isHandleReserved(agentId, lower) && !this.isHandleReferencedInLog(state, lower)) {
      state.usedHandles.delete(lower);
    }
    return { ...existing };
  }

  deleteClone(agentId: string, handle: string): LocalCloneRecord | null {
    const state = this.getLoadedOrPersistedAgent(agentId);
    if (!state) return null;
    const removed = this.removeCloneFromState(agentId, state, normalizeHandle(handle).toLowerCase());
    if (removed) this.persistClones(agentId, state);
    return removed;
  }

  listMembers(
    agentId: string,
    mainMember: { handle: string; name: string; online: boolean; status?: { emoji?: string; text?: string } },
  ): ServerMember[] {
    const clones = this.listClones(agentId);
    const entries: ServerMember[] = [
      {
        handle: normalizeHandle(mainMember.handle),
        role: "owner",
        nickname: mainMember.name,
        online: mainMember.online,
        status: {
          emoji: mainMember.status?.emoji ?? "🧠",
          text: mainMember.status?.text ?? "Main",
        },
      },
    ];
    for (const clone of clones) {
      entries.push({
        handle: clone.handle,
        role: "member",
        online: true,
        status: {
          emoji: clone.status === "working" ? "⚙️" : "💤",
          text: `${clone.status}: ${clone.purpose}`,
        },
      });
    }
    return entries;
  }

  appendMessage(agentId: string, input: AppendMessageInput): AppendMessageResult {
    const text = input.text;
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new LocalClonesError(400, "empty_message", "message text is required");
    }

    const state = this.getOrLoadAgent(agentId);
    const threadSeq = input.threadSeq;
    if (threadSeq !== null) {
      const exists = state.index.some(
        (e) => (e.threadSeq === null && e.seq === threadSeq) || e.threadSeq === threadSeq,
      );
      if (!exists) {
        throw new LocalClonesError(404, "thread_not_found", `local thread ${LOCAL_CLONES_REF}/#${threadSeq} not found`);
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
      ...(replyTo ? { replyTo } : {}),
      time: new Date().toISOString(),
    };
    const message = this.appendRawRecord(agentId, state, stored);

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

    // Resolve recipients under cloud `/.group/<id>` `all`-notification parity:
    // - Root (`threadSeq === null`): all members (main + all clones, excluding sender).
    // - Side thread (`threadSeq !== null`): main + existing thread participants + newly
    //   `@handle` / `@everyone` mentioned clones (excluding sender).
    const { everyone, handlesLower } = extractMentionTargets(text, [
      mainNorm,
      ...[...state.clones.values()].map((c) => c.handle),
    ]);
    const wakesMain = senderLower !== mainLower;
    const wakeClones: string[] = [];

    for (const clone of state.clones.values()) {
      const lower = clone.handle.toLowerCase();
      if (lower === senderLower) continue;
      const inThread = threadSeq === null || Boolean(state.cloneThreads.get(lower)?.has(threadSeq));
      if (inThread || everyone || handlesLower.has(lower)) {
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
    const scoped = state.index.filter((e) => e.threadSeq === query.threadSeq);

    let selected: MsgIndexEntry[];
    let hasMore = false;

    if (query.around !== undefined) {
      const target = query.around;
      let pivot = scoped.findIndex((e) => e.seq >= target);
      if (pivot === -1) pivot = scoped.length;
      const halfBefore = Math.floor(limit / 2);
      const start = Math.max(0, pivot - halfBefore);
      const end = Math.min(scoped.length, start + limit);
      const adjustedStart = Math.max(0, end - limit);
      selected = scoped.slice(adjustedStart, end);
      hasMore = adjustedStart > 0 || end < scoped.length;
    } else if (query.after !== undefined) {
      const matching = scoped.filter((e) => e.seq > query.after!);
      hasMore = matching.length > limit;
      selected = matching.slice(0, limit);
    } else if (query.before !== undefined) {
      const matching = scoped.filter((e) => e.seq < query.before!);
      hasMore = matching.length > limit;
      selected = matching.slice(-limit);
    } else {
      hasMore = scoped.length > limit;
      selected = scoped.slice(-limit);
    }

    const rows = readEntriesFromFile(state.filePath, selected);
    return {
      items: rows.map(toWireMessage),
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
    const unread: MsgIndexEntry[] = [];
    for (const entry of state.index) {
      if (allowedThreads && !allowedThreads.has(entry.threadSeq)) continue;
      if (!isMain && entry.mainOnly) continue;
      if (isMain ? entry.senderRole === "main" : entry.senderLower === mKey) continue;
      const cKey = cursorKey(mKey, entry.threadSeq);
      const stored = includeDelivered
        ? (state.cursors.get(cKey) ?? 0)
        : Math.max(state.cursors.get(cKey) ?? 0, state.deliveredSeqs.get(cKey) ?? 0);
      if (entry.seq > Math.max(stored, bornAtSeq)) unread.push(entry);
    }
    return unread;
  }

  private allocateLocalBeacon(
    state: AgentLocalState,
    mKey: string,
    batchCursors: Map<number | null, number>,
  ): string {
    const list = state.beacons.get(mKey) ?? [];
    const cumulative = new Map<number | null, number>();
    const prev = list.at(-1);
    if (prev) {
      for (const [threadSeq, seq] of prev.cursors) cumulative.set(threadSeq, seq);
    }
    for (const [threadSeq, seq] of batchCursors) {
      const existing = cumulative.get(threadSeq) ?? 0;
      if (seq > existing) cumulative.set(threadSeq, seq);
    }
    const existingIds = new Set(list.map((b) => b.id));
    let id = "";
    // Prefix with 'l' + 3 hex chars so local beacons are mathematically disjoint
    // from cloud's 4-hex `[0-9a-f]{4}` namespace while keeping the 4-char `[ack:xxxx]` UX.
    for (let i = 0; i < 64; i += 1) {
      const candidate = `l${crypto.randomBytes(2).toString("hex").slice(0, 3)}`;
      if (!existingIds.has(candidate)) { id = candidate; break; }
    }
    if (!id) id = `l${crypto.randomBytes(2).toString("hex").slice(0, 3)}`;
    list.push({ id, cursors: cumulative });
    while (list.length > MAX_BEACONS_PER_MEMBER) list.shift();
    state.beacons.set(mKey, list);
    return id;
  }

  hasLocalBeacon(agentId: string, memberHandle: string, beaconId: string, isMain = false): boolean {
    const state = this.agents.get(agentId);
    if (!state) return false;
    const list = state.beacons.get(memberKey(memberHandle, isMain));
    if (!list) return false;
    const clean = beaconId.trim().toLowerCase();
    return list.some((b) => b.id === clean);
  }

  ackBeacon(agentId: string, memberHandle: string, beaconId: string, isMain = false): Cursor[] | null {
    const state = this.agents.get(agentId);
    if (!state) return null;
    const mKey = memberKey(memberHandle, isMain);
    const list = state.beacons.get(mKey);
    if (!list || list.length === 0) return null;
    const clean = beaconId.trim().toLowerCase();
    const idx = list.findIndex((b) => b.id === clean);
    if (idx === -1) return null;
    const target = list[idx]!;
    const applied: Cursor[] = [];
    for (const [threadSeq, seq] of target.cursors) {
      const cKey = cursorKey(mKey, threadSeq);
      const prev = state.cursors.get(cKey) ?? 0;
      if (seq > prev) state.cursors.set(cKey, seq);
      const prevDel = state.deliveredSeqs.get(cKey) ?? 0;
      if (seq > prevDel) state.deliveredSeqs.set(cKey, seq);
      applied.push({ channel: formatLocalChannelRef(threadSeq), seq });
    }
    // Newer beacons cumulatively ack older ones.
    list.splice(0, idx + 1);
    if (list.length === 0) state.beacons.delete(mKey);
    return applied;
  }

  hasUnreadForMain(agentId: string, mainHandle: string): boolean {
    const state = this.agents.get(agentId);
    if (!state) return false;
    return this.collectUnreadEntries(state, mainHandle, true, true).length > 0;
  }

  checkAlignment(
    agentId: string,
    memberHandle: string,
    threadSeq: number | null,
    isMain = false,
  ): LocalAlignmentCheck {
    const state = this.getOrLoadAgent(agentId);
    const mKey = memberKey(memberHandle, isMain);
    const channel = formatLocalChannelRef(threadSeq);
    // Clones only align on threads they participate in (matches pullInbox thread scoping, preventing 409 deadlock).
    if (!isMain && !state.cloneThreads.get(mKey)?.has(threadSeq)) {
      return { blocked: false, unreadCount: 0, channel };
    }
    const bornAtSeq = isMain ? 0 : (state.cloneBornAtSeq.get(mKey) ?? 0);
    const lastRead = Math.max(state.cursors.get(cursorKey(mKey, threadSeq)) ?? 0, bornAtSeq);
    let unreadCount = 0;
    let latestSeq = 0;
    for (const entry of state.index) {
      if (entry.threadSeq !== threadSeq) continue;
      if (!isMain && entry.mainOnly) continue;
      if (isMain ? entry.senderRole === "main" : entry.senderLower === mKey) continue;
      if (entry.seq > lastRead) {
        unreadCount += 1;
        if (entry.seq > latestSeq) latestSeq = entry.seq;
      }
    }
    if (unreadCount === 0) return { blocked: false, unreadCount: 0, channel };
    return {
      blocked: true,
      unreadCount,
      latestMsgRef: `${channel}#${latestSeq}`,
      channel,
    };
  }

  /**
   * Prepare an unread wake batch for a member (main bot or clone) with a local
   * `[ack:xxxx]` beacon. Clones only receive threads they participate in (P0-1).
   * Calling `commitDelivery()` records `deliveredSeqs` once the prompt is accepted;
   * committed `cursors` advance only when `--ack <id>` or `inbox pull` runs.
   */
  issueUnreadBatch(
    agentId: string,
    memberHandle: string,
    options: { isMain: boolean; max?: number; maxBytes?: number },
  ): PullUnreadResult {
    const state = this.getOrLoadAgent(agentId);
    const mKey = memberKey(memberHandle, options.isMain);
    const unread = this.collectUnreadEntries(state, memberHandle, options.isMain, false);
    if (unread.length === 0) {
      return { messages: [], hasMore: false, ackBeaconId: null, commitDelivery: () => {}, revertDelivery: () => {} };
    }

    const limit = Math.max(1, options.max ?? 20);
    const maxBytes = options.maxBytes ?? 32 * 1024;
    const batch: MsgIndexEntry[] = [];
    let batchBytes = 0;
    for (const entry of unread) {
      if (batch.length >= limit) break;
      if (batch.length > 0 && batchBytes + entry.length > maxBytes) break;
      batch.push(entry);
      batchBytes += entry.length;
    }
    const hasMore = batch.length < unread.length;
    const rows = readEntriesFromFile(state.filePath, batch);
    const maxSeqByThread = new Map<number | null, number>();
    for (const entry of batch) {
      const prev = maxSeqByThread.get(entry.threadSeq) ?? 0;
      if (entry.seq > prev) maxSeqByThread.set(entry.threadSeq, entry.seq);
    }

    const ackBeaconId = this.allocateLocalBeacon(state, mKey, maxSeqByThread);
    const prevDelivered = new Map<string, number>();
    let committed = false;
    return {
      messages: rows.map(toWireMessage),
      hasMore,
      ackBeaconId,
      commitDelivery: () => {
        if (!options.isMain && !state.clones.has(mKey)) return;
        for (const [threadSeq, seq] of maxSeqByThread) {
          const cKey = cursorKey(mKey, threadSeq);
          const prev = state.deliveredSeqs.get(cKey) ?? 0;
          if (!prevDelivered.has(cKey)) prevDelivered.set(cKey, prev);
          if (seq > prev) state.deliveredSeqs.set(cKey, seq);
        }
        committed = true;
      },
      revertDelivery: () => {
        if (!committed) return;
        if (!options.isMain && !state.clones.has(mKey)) return;
        for (const [threadSeq] of maxSeqByThread) {
          const cKey = cursorKey(mKey, threadSeq);
          const floor = Math.max(prevDelivered.get(cKey) ?? 0, state.cursors.get(cKey) ?? 0);
          if (floor > 0) state.deliveredSeqs.set(cKey, floor);
          else state.deliveredSeqs.delete(cKey);
        }
        committed = false;
      },
    };
  }

  /**
   * Standard `alook inbox pull [--ack <id>]` against the local clones store:
   * optionally acks a local beacon first, then returns wire-compliant
   * `InboxPullResponse` (`ackApplied` populated so CLI never falls back to cloud `/inbox/ack`).
   */
  pullInbox(
    agentId: string,
    memberHandle: string,
    options: { isMain: boolean; ack?: string; max?: number },
  ): LocalInboxPullResult {
    const state = this.getOrLoadAgent(agentId);
    const mKey = memberKey(memberHandle, options.isMain);
    const beaconApplied = typeof options.ack === "string" && options.ack.trim().length > 0
      ? this.ackBeacon(agentId, memberHandle, options.ack, options.isMain)
      : null;
    const ackedLocalBeacon = beaconApplied !== null;

    const unread = this.collectUnreadEntries(state, memberHandle, options.isMain, true);
    const limit = Math.min(100, Math.max(1, options.max ?? 50));
    const hasMore = unread.length > limit;
    const batch = unread.slice(0, limit);
    const rows = readEntriesFromFile(state.filePath, batch);

    const appliedByChannel = new Map<string, number>();
    for (const c of beaconApplied ?? []) {
      const prev = appliedByChannel.get(c.channel) ?? 0;
      if (c.seq > prev) appliedByChannel.set(c.channel, c.seq);
    }

    for (const entry of batch) {
      const cKey = cursorKey(mKey, entry.threadSeq);
      const prev = state.cursors.get(cKey) ?? 0;
      if (entry.seq > prev) state.cursors.set(cKey, entry.seq);
      const prevDel = state.deliveredSeqs.get(cKey) ?? 0;
      if (entry.seq > prevDel) state.deliveredSeqs.set(cKey, entry.seq);
      const ch = formatLocalChannelRef(entry.threadSeq);
      const prevApplied = appliedByChannel.get(ch) ?? 0;
      if (entry.seq > prevApplied) appliedByChannel.set(ch, entry.seq);
    }
    // Prune any beacons whose cursors are now completely satisfied.
    const beacons = state.beacons.get(mKey);
    if (beacons) {
      const remaining = beacons.filter((b) => {
        for (const [threadSeq, seq] of b.cursors) {
          if ((state.cursors.get(cursorKey(mKey, threadSeq)) ?? 0) < seq) return true;
        }
        return false;
      });
      if (remaining.length === 0) state.beacons.delete(mKey);
      else state.beacons.set(mKey, remaining);
    }

    const ackApplied: Cursor[] = [...appliedByChannel.entries()].map(([channel, seq]) => ({ channel, seq }));
    return {
      messages: rows.map(toWireMessage),
      hasMore,
      markedCount: 0,
      ackApplied,
      ackFailed: [],
      ackedLocalBeacon,
    };
  }

  /**
   * Permanently deletes an agent's in-memory state AND persisted JSONL history.
   * Called ONLY on `bot:removed`.
   */
  wipeAgent(agentId: string): void {
    const filePath = this.agentFilePath(agentId);
    const clonesPath = this.clonesFilePath(agentId);
    this.agents.delete(agentId);
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // ignore
    }
    try {
      fs.rmSync(clonesPath, { force: true });
    } catch {
      // ignore
    }
  }

  /**
   * Clears in-memory active clones on daemon shutdown while keeping persisted
   * per-bot JSONL chat histories intact on disk.
   */
  closeAll(): void {
    this.agents.clear();
  }
}
