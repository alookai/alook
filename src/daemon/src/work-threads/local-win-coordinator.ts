import type {
  LocalBridgeWorkFrame,
  WorkLocalOrigin,
  WorkReconcileActiveTurn,
  WorkUplinkFrame,
} from "@alook/shared/community-cli-contract";

type WorkSessionFrame = Extract<LocalBridgeWorkFrame, { type: "work:session" }>;
type WorkStreamFrame = Extract<LocalBridgeWorkFrame, { type: "work:stream" }>;
type WorkWaitingInputFrame = Extract<LocalBridgeWorkFrame, { type: "work:waiting_input" }>;
type WorkTurnDoneFrame = Extract<LocalBridgeWorkFrame, { type: "work:turn_done" }>;

const DEFAULT_CLOUD_SYNC_FALLBACK_MS = 5_000;
const DEFAULT_TERMINAL_CACHE_TTL_MS = 30_000;
const MAX_TERMINAL_CACHE_ENTRIES = 64;
const MAX_BUFFERED_STREAM_FRAMES = 128;
const MAX_BUFFERED_STREAM_BYTES = 128 * 1024;
const MAX_KNOWN_LOCAL_TURNS = 128;
const MAX_FALLBACK_ORIGINS = 64;
const MAX_CANCELLED_UNSYNCED = 128;
const MAX_SEEN_DEDUP_KEYS = 256;
const MAX_SETTLED_TURNS = 256;
const MAX_LAST_EXTERNAL_SESSIONS = 512;

export interface PendingLocalTurnMeta {
  runtime: string;
  model: string | null;
  effort: string | null;
  startedAt: string;
}

interface PendingCloudSyncEntry {
  channelId: string;
  turnId: string;
  localOrigin: WorkLocalOrigin;
  meta: PendingLocalTurnMeta;
  timer: ReturnType<typeof setTimeout> | null;
  lastSession: WorkSessionFrame | null;
  lastWaitingInput: WorkWaitingInputFrame | null;
  bufferedStreams: WorkStreamFrame[];
  bufferedStreamBytes: number;
  streamBufferTruncated: boolean;
  bufferedDone: WorkTurnDoneFrame | null;
}

interface CachedExternalSessionEntry {
  runtime: string;
  cwd: string;
  externalSessionId: string;
}

interface CachedTerminalEntry {
  frame: WorkTurnDoneFrame;
  expiresAt: number;
}

export interface LocalWinCoordinatorOpts {
  sendCloudFrame: (frame: WorkUplinkFrame) => void;
  cloudSyncFallbackMs?: number;
  terminalCacheTtlMs?: number;
  now?: () => number;
}

function turnKey(channelId: string, turnId: string): string {
  return `${channelId}:${turnId}`;
}

function addBoundedSet(set: Set<string>, key: string, maxSize: number): boolean {
  if (set.has(key)) return false;
  if (set.size >= maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
  return true;
}

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function stripLocalOrigin(frame: WorkTurnDoneFrame): WorkTurnDoneFrame {
  if (frame.localOrigin === undefined) return frame;
  const copy = { ...frame };
  delete copy.localOrigin;
  return copy;
}

export class LocalWinCoordinator {
  private readonly sendCloudFrame: (frame: WorkUplinkFrame) => void;
  private readonly cloudSyncFallbackMs: number;
  private readonly terminalCacheTtlMs: number;
  private readonly now: () => number;
  private readonly listeners = new Set<(frame: LocalBridgeWorkFrame) => void>();
  private readonly pendingSync = new Map<string, PendingCloudSyncEntry>();
  private readonly fallbackOrigins = new Map<string, WorkLocalOrigin>();
  private readonly cancelledUnsynced = new Set<string>();
  private readonly knownLocalTurns = new Set<string>();
  private readonly terminalCache = new Map<string, CachedTerminalEntry>();
  private readonly seenSteers = new Set<string>();
  private readonly seenResponds = new Set<string>();
  private readonly settledTurns = new Set<string>();
  private readonly lastExternalSessionByChannel = new Map<string, CachedExternalSessionEntry>();

  constructor(opts: LocalWinCoordinatorOpts) {
    this.sendCloudFrame = opts.sendCloudFrame;
    this.cloudSyncFallbackMs = opts.cloudSyncFallbackMs ?? DEFAULT_CLOUD_SYNC_FALLBACK_MS;
    this.terminalCacheTtlMs = opts.terminalCacheTtlMs ?? DEFAULT_TERMINAL_CACHE_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  subscribe(listener: (frame: LocalBridgeWorkFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  registerLocalTurn(
    channelId: string,
    turnId: string,
    localOrigin: WorkLocalOrigin,
    meta: PendingLocalTurnMeta,
  ): void {
    const key = turnKey(channelId, turnId);
    this.cancelledUnsynced.delete(key);
    this.fallbackOrigins.delete(key);
    this.terminalCache.delete(channelId);
    addBoundedSet(this.knownLocalTurns, key, MAX_KNOWN_LOCAL_TURNS);

    const existing = this.pendingSync.get(key);
    if (existing) {
      if (existing.timer) clearTimeout(existing.timer);
      this.pendingSync.delete(key);
    }

    const entry: PendingCloudSyncEntry = {
      channelId,
      turnId,
      localOrigin,
      meta,
      timer: null,
      lastSession: null,
      lastWaitingInput: null,
      bufferedStreams: [],
      bufferedStreamBytes: 0,
      streamBufferTruncated: false,
      bufferedDone: null,
    };

    if (this.cloudSyncFallbackMs > 0) {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        this.releaseByFallback(key);
      }, this.cloudSyncFallbackMs);
      entry.timer.unref?.();
    } else {
      setBoundedMap(this.fallbackOrigins, key, localOrigin, MAX_FALLBACK_ORIGINS);
      return;
    }

    this.pendingSync.set(key, entry);
  }

  isKnownLocalTurn(channelId: string, turnId: string): boolean {
    const key = turnKey(channelId, turnId);
    return this.pendingSync.has(key) || this.fallbackOrigins.has(key) || this.knownLocalTurns.has(key);
  }

  isCancelledUnsynced(channelId: string, turnId: string): boolean {
    return this.cancelledUnsynced.has(turnKey(channelId, turnId));
  }

  ackSync(channelId: string, turnId: string): boolean {
    const key = turnKey(channelId, turnId);
    this.fallbackOrigins.delete(key);
    const entry = this.pendingSync.get(key);
    if (!entry) return false;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.pendingSync.delete(key);
    this.flushBufferedCloud(entry, false);
    return true;
  }

  cancelUnsynced(channelId: string, turnId: string): { cancelled: boolean; stillRunning: boolean } {
    const key = turnKey(channelId, turnId);
    const entry = this.pendingSync.get(key);
    if (!entry) {
      if (!this.fallbackOrigins.has(key)) return { cancelled: false, stillRunning: false };
      this.fallbackOrigins.delete(key);
      this.knownLocalTurns.delete(key);
      const cached = this.terminalCache.get(channelId);
      if (cached?.frame.turnId === turnId) {
        this.terminalCache.delete(channelId);
      }
      addBoundedSet(this.cancelledUnsynced, key, MAX_CANCELLED_UNSYNCED);
      addBoundedSet(this.settledTurns, key, MAX_SETTLED_TURNS);
      return { cancelled: true, stillRunning: true };
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.pendingSync.delete(key);
    this.fallbackOrigins.delete(key);
    this.knownLocalTurns.delete(key);
    const cached = this.terminalCache.get(channelId);
    if (cached?.frame.turnId === turnId) {
      this.terminalCache.delete(channelId);
    }
    addBoundedSet(this.settledTurns, key, MAX_SETTLED_TURNS);
    const stillRunning = entry.bufferedDone === null;
    if (stillRunning) {
      addBoundedSet(this.cancelledUnsynced, key, MAX_CANCELLED_UNSYNCED);
    }
    return { cancelled: true, stillRunning };
  }

  getPendingDoneTurns(): WorkReconcileActiveTurn[] {
    const result: WorkReconcileActiveTurn[] = [];
    for (const entry of this.pendingSync.values()) {
      if (entry.bufferedDone === null) continue;
      result.push({
        channelId: entry.channelId.slice(0, 128),
        turnId: entry.turnId.slice(0, 128),
        runtime: entry.meta.runtime.slice(0, 64),
        model: entry.meta.model,
        effort: entry.meta.effort,
        streamSeq: -1,
        blocks: [],
        startedAt: entry.meta.startedAt,
        pendingInput: null,
        sessionPhase: "running",
      });
    }
    return result;
  }

  hasSettledTurn(channelId: string, turnId: string): boolean {
    return this.settledTurns.has(turnKey(channelId, turnId));
  }

  rememberExternalSession(channelId: string, runtime: string, cwd: string, externalSessionId: string | null): void {
    const trimmed = externalSessionId?.trim();
    if (!trimmed) return;
    setBoundedMap(
      this.lastExternalSessionByChannel,
      channelId,
      { runtime, cwd, externalSessionId: trimmed },
      MAX_LAST_EXTERNAL_SESSIONS,
    );
  }

  getCachedExternalSession(channelId: string, runtime: string, cwd: string): string | null {
    const cached = this.lastExternalSessionByChannel.get(channelId);
    if (!cached || cached.runtime !== runtime || cached.cwd !== cwd) return null;
    return cached.externalSessionId;
  }

  forgetExternalSession(channelId: string): void {
    this.lastExternalSessionByChannel.delete(channelId);
  }

  markSteerFirstSeen(channelId: string, turnId: string, steerId: string): boolean {
    return addBoundedSet(this.seenSteers, `${channelId}:${turnId}:${steerId}`, MAX_SEEN_DEDUP_KEYS);
  }

  markRespondFirstSeen(channelId: string, turnId: string, requestId: string): boolean {
    return addBoundedSet(this.seenResponds, `${channelId}:${turnId}:${requestId}`, MAX_SEEN_DEDUP_KEYS);
  }

  hasSeenRespond(channelId: string, turnId: string, requestId: string): boolean {
    return this.seenResponds.has(`${channelId}:${turnId}:${requestId}`);
  }

  clearTerminalForChannel(channelId: string): void {
    this.terminalCache.delete(channelId);
  }

  getTerminalSnapshot(channelId: string): WorkTurnDoneFrame | null {
    this.pruneExpiredTerminalCache();
    const cached = this.terminalCache.get(channelId);
    if (!cached) return null;
    if (cached.expiresAt <= this.now()) {
      this.terminalCache.delete(channelId);
      return null;
    }
    return cached.frame;
  }

  emitFrame(frame: LocalBridgeWorkFrame): void {
    const localFrame = frame.type === "work:turn_done" ? stripLocalOrigin(frame) : frame;
    this.fanoutLocal(localFrame);

    const key = turnKey(frame.channelId, frame.turnId);
    if (frame.type === "work:turn_done") {
      addBoundedSet(this.settledTurns, key, MAX_SETTLED_TURNS);
    }
    if (this.cancelledUnsynced.has(key)) {
      if (frame.type === "work:turn_done") {
        this.cancelledUnsynced.delete(key);
      }
      return;
    }

    if (localFrame.type === "work:turn_done") {
      this.cacheTerminal(localFrame);
    }

    const pending = this.pendingSync.get(key);
    if (pending) {
      this.bufferCloudFrame(pending, localFrame);
      return;
    }

    if (localFrame.type === "work:turn_done") {
      const origin = this.fallbackOrigins.get(key);
      if (origin) {
        this.fallbackOrigins.delete(key);
        this.sendCloudFrame({ ...localFrame, localOrigin: origin });
        return;
      }
    }

    this.sendCloudFrame(frame);
  }

  forgetExternalSessionsByRuntime(runtimes: ReadonlySet<string>): void {
    for (const [channelId, entry] of this.lastExternalSessionByChannel) {
      if (runtimes.has(entry.runtime)) this.lastExternalSessionByChannel.delete(channelId);
    }
  }

  clearOnShutdown(): void {
    for (const entry of this.pendingSync.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      if (entry.bufferedDone !== null) {
        this.sendCloudFrame({ ...entry.bufferedDone, localOrigin: entry.localOrigin });
      }
    }
    this.pendingSync.clear();
    this.fallbackOrigins.clear();
    this.cancelledUnsynced.clear();
    this.knownLocalTurns.clear();
    this.seenSteers.clear();
    this.seenResponds.clear();
    this.settledTurns.clear();
    this.lastExternalSessionByChannel.clear();
    this.terminalCache.clear();
  }

  private fanoutLocal(frame: LocalBridgeWorkFrame): void {
    if (this.listeners.size === 0) return;
    for (const listener of this.listeners) {
      try {
        listener(frame);
      } catch {
        // Isolate misbehaving local subscribers so turn execution never breaks.
      }
    }
  }

  private bufferCloudFrame(entry: PendingCloudSyncEntry, frame: LocalBridgeWorkFrame): void {
    switch (frame.type) {
      case "work:session":
        entry.lastSession = frame;
        return;
      case "work:waiting_input":
        entry.lastWaitingInput = frame;
        return;
      case "work:stream": {
        if (entry.streamBufferTruncated) return;
        if (entry.bufferedStreams.length >= MAX_BUFFERED_STREAM_FRAMES) {
          entry.streamBufferTruncated = true;
          return;
        }
        const size = Buffer.byteLength(JSON.stringify(frame), "utf8");
        if (entry.bufferedStreamBytes + size > MAX_BUFFERED_STREAM_BYTES) {
          entry.streamBufferTruncated = true;
          return;
        }
        entry.bufferedStreams.push(frame);
        entry.bufferedStreamBytes += size;
        return;
      }
      case "work:turn_done":
        entry.bufferedDone = frame;
        return;
    }
  }

  private releaseByFallback(key: string): void {
    const entry = this.pendingSync.get(key);
    if (!entry) return;
    this.pendingSync.delete(key);
    if (entry.bufferedDone === null) {
      setBoundedMap(this.fallbackOrigins, key, entry.localOrigin, MAX_FALLBACK_ORIGINS);
    }
    this.flushBufferedCloud(entry, true);
  }

  private flushBufferedCloud(entry: PendingCloudSyncEntry, attachLocalOrigin: boolean): void {
    if (entry.bufferedDone) {
      const doneFrame: WorkTurnDoneFrame = attachLocalOrigin
        ? { ...entry.bufferedDone, localOrigin: entry.localOrigin }
        : entry.bufferedDone;
      this.sendCloudFrame(doneFrame);
      return;
    }
    if (entry.lastSession) {
      this.sendCloudFrame(entry.lastSession);
    }
    for (const streamFrame of entry.bufferedStreams) {
      this.sendCloudFrame(streamFrame);
    }
    if (entry.lastWaitingInput) {
      this.sendCloudFrame(entry.lastWaitingInput);
    }
  }

  private cacheTerminal(frame: WorkTurnDoneFrame): void {
    if (this.terminalCacheTtlMs <= 0) return;
    this.pruneExpiredTerminalCache();
    setBoundedMap(
      this.terminalCache,
      frame.channelId,
      { frame, expiresAt: this.now() + this.terminalCacheTtlMs },
      MAX_TERMINAL_CACHE_ENTRIES,
    );
  }

  private pruneExpiredTerminalCache(): void {
    const now = this.now();
    for (const [channelId, cached] of this.terminalCache) {
      if (cached.expiresAt <= now) this.terminalCache.delete(channelId);
    }
  }
}
