import * as fs from "node:fs";
import { writePrivateJsonAtomic } from "../cli/private-json-file.js";
import { readBoundedRegularFileUtf8 } from "../util/security.js";
import { E2EE_PIN_STORE_CORRUPT_CODE, E2EE_UPGRADE_REQUIRED_CODE } from "./e2ee-trust.js";

const DEFAULT_OUTBOX_MAX_ENTRIES = 128;
const DEFAULT_OUTBOX_MAX_PER_AGENT = 64;
const DEFAULT_OUTBOX_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_OUTBOX_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 512;
const DEFAULT_IDEMPOTENCY_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_BACKOFF_BASE_MS = 2_000;
const DEFAULT_BACKOFF_MAX_MS = 60_000;
const DEFAULT_JITTER_RATIO = 0.2;
const MAX_DRAIN_LANE_CONCURRENCY = 4;

export type TunnelDurabilityErrorCode = "OUTBOX_FULL" | "TUNNEL_STORE_SYMLINK" | "TUNNEL_STORE_UNREADABLE";

export class TunnelDurabilityStoreError extends Error {
  constructor(
    readonly code: TunnelDurabilityErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TunnelDurabilityStoreError";
  }
}

export interface TunnelFailureClassification {
  retryable: boolean;
  purgeAgent?: boolean;
  purgeTarget?: boolean;
}

export function classifyTunnelFailure(
  status: number | null | undefined,
  code?: string | null,
): TunnelFailureClassification {
  const c = typeof code === "string" ? code : "";
  if (c === E2EE_PIN_STORE_CORRUPT_CODE) return { retryable: false };
  if (c === "REMOTE_MACHINES_DISABLED") return { retryable: false, purgeAgent: true };
  if ((status === 403 || status === 404) && (c === "BOT_NOT_FOUND" || c === "BOT_INACTIVE")) {
    return { retryable: false, purgeAgent: true };
  }
  if (status === 404 && c === "MACHINE_NOT_FOUND") return { retryable: false, purgeTarget: true };
  if (status === 426 || c === E2EE_UPGRADE_REQUIRED_CODE) return { retryable: false };
  if (status === 400 || status === 403 || status === 404 || status === 409 || status === 413 || status === 422 || status === 500) {
    return { retryable: false };
  }
  if (status === 429 || status === 502 || status === 503 || status === 504 || status === 0 || status == null) {
    return { retryable: true };
  }
  return { retryable: status >= 500 && status <= 599 };
}

function assertRegularOrMissing(filePath: string): void {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new TunnelDurabilityStoreError("TUNNEL_STORE_SYMLINK", `refusing non-regular tunnel store file: ${filePath}`);
    }
  } catch (err) {
    if (err instanceof TunnelDurabilityStoreError) throw err;
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new TunnelDurabilityStoreError("TUNNEL_STORE_UNREADABLE", `unable to stat tunnel store file: ${filePath}`);
  }
}

function isFileMissing(filePath: string | undefined): boolean {
  if (!filePath) return true;
  try {
    fs.lstatSync(filePath);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function readPrivateStoreEntries(
  filePath: string,
  maxBytes: number,
  label: string,
  onWarn?: (msg: string) => void,
): unknown[] {
  assertRegularOrMissing(filePath);
  const rawText = readBoundedRegularFileUtf8(filePath, maxBytes);
  if (rawText === null) {
    assertRegularOrMissing(filePath);
    if (!isFileMissing(filePath)) onWarn?.(`ignoring oversized or unreadable ${label}: ${filePath}`);
    return [];
  }
  let parsed: { version?: unknown; entries?: unknown } | null = null;
  try {
    parsed = JSON.parse(rawText) as { version?: unknown; entries?: unknown } | null;
  } catch {
    onWarn?.(`ignoring corrupt ${label} JSON: ${filePath}`);
    return [];
  }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    onWarn?.(`ignoring invalid ${label} schema: ${filePath}`);
    return [];
  }
  return parsed.entries;
}

function writePrivateStoreJson(filePath: string, value: object): void {
  assertRegularOrMissing(filePath);
  writePrivateJsonAtomic(filePath, value);
}

interface IdempotencyRecord {
  key: string;
  agentId: string;
  value: unknown;
  expiresAt: number;
}

export interface TunnelIdempotencyStoreOptions {
  maxEntries?: number;
  maxBytes?: number;
  ttlMs?: number;
  now?: () => number;
  onWarn?: (msg: string) => void;
}

export function tunnelIdempotencyKey(parts: {
  kind: "rpc" | "wake";
  agentId: string;
  sourceMachineId: string;
  scope: string;
  requestId: string;
}): string {
  return `${parts.kind}\0${parts.agentId}\0${parts.sourceMachineId}\0${parts.scope}\0${parts.requestId}`;
}

export class TunnelIdempotencyStore {
  private readonly entries = new Map<string, IdempotencyRecord>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private loaded = false;

  constructor(
    private readonly filePath?: string,
    private readonly opts: TunnelIdempotencyStoreOptions = {},
  ) {}

  private maxBytes(): number { return this.opts.maxBytes ?? DEFAULT_IDEMPOTENCY_MAX_BYTES; }
  private now(): number { return (this.opts.now ?? Date.now)(); }

  private ensureLoaded(): void {
    if (this.loaded) return;
    if (this.filePath) {
      const nowMs = this.now();
      for (const item of readPrivateStoreEntries(this.filePath, this.maxBytes(), "tunnel idempotency store", this.opts.onWarn)) {
        const rec = item as Partial<IdempotencyRecord> | null;
        if (
          rec && typeof rec.key === "string" && typeof rec.agentId === "string"
          && typeof rec.expiresAt === "number" && Number.isFinite(rec.expiresAt)
          && rec.expiresAt > nowMs && "value" in rec
        ) {
          this.entries.set(rec.key, { key: rec.key, agentId: rec.agentId, value: rec.value, expiresAt: rec.expiresAt });
        }
      }
    }
    this.loaded = true;
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, rec] of this.entries) {
      if (rec.expiresAt <= nowMs) this.entries.delete(key);
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const maxEntries = this.opts.maxEntries ?? DEFAULT_IDEMPOTENCY_MAX_ENTRIES;
    while (this.entries.size > maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    let payload = { version: 1 as const, entries: [...this.entries.values()] };
    while (Buffer.byteLength(JSON.stringify(payload), "utf8") > this.maxBytes() && this.entries.size > 0) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      payload = { version: 1 as const, entries: [...this.entries.values()] };
    }
    writePrivateStoreJson(this.filePath, payload);
  }

  get<T>(key: string): T | undefined {
    this.ensureLoaded();
    this.pruneExpired(this.now());
    return this.entries.get(key)?.value as T | undefined;
  }

  set(key: string, agentId: string, value: unknown): void {
    this.ensureLoaded();
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const rec: IdempotencyRecord = { key, agentId, value, expiresAt: nowMs + (this.opts.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS) };
    if (Buffer.byteLength(JSON.stringify(rec), "utf8") > this.maxBytes()) return;
    this.entries.delete(key);
    this.entries.set(key, rec);
    this.persist();
  }

  async runOnce<T>(key: string, agentId: string, fn: () => Promise<T>, shouldCache: (result: T) => boolean): Promise<T> {
    const cached = this.get<T>(key);
    if (cached !== undefined) return cached;
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;
    const promise = fn().then((res) => {
      if (shouldCache(res)) this.set(key, agentId, res);
      return res;
    });
    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    }
  }

  purgeAgent(agentId: string): boolean {
    if (!this.loaded && isFileMissing(this.filePath)) return false;
    this.ensureLoaded();
    let changed = false;
    for (const [key, rec] of this.entries) {
      if (rec.agentId === agentId) {
        this.entries.delete(key);
        changed = true;
      }
    }
    if (changed) this.persist();
    return changed;
  }

  size(): number {
    this.ensureLoaded();
    this.pruneExpired(this.now());
    return this.entries.size;
  }
}

export interface TunnelOutboxEntry {
  requestId: string;
  kind: "rpc" | "wake";
  agentId: string;
  targetMachineId: string;
  payload: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  nextAttemptAt: number;
}

export type OutboxDeliveryResult =
  | { outcome: "delivered" }
  | { outcome: "retryable"; status?: number; code?: string; error?: string }
  | { outcome: "terminal"; status?: number; code?: string; error?: string; purgeAgent?: boolean; purgeTarget?: boolean };

export type OutboxHandler = (entry: TunnelOutboxEntry) => Promise<OutboxDeliveryResult>;

export interface TunnelOutboxOptions {
  maxEntries?: number;
  maxPerAgent?: number;
  maxBytes?: number;
  ttlMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  jitterRatio?: number;
  now?: () => number;
  random?: () => number;
  onWarn?: (msg: string) => void;
  onDeadLetter?: (entry: TunnelOutboxEntry, reason: string) => void;
}

export class TunnelOutbox {
  private entries: TunnelOutboxEntry[] = [];
  private loaded = false;
  private closing = false;
  private draining = false;
  private drainRequested = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly handlers = new Map<"rpc" | "wake", OutboxHandler>();

  constructor(
    private readonly filePath?: string,
    private readonly opts: TunnelOutboxOptions = {},
  ) {}

  private maxBytes(): number { return this.opts.maxBytes ?? DEFAULT_OUTBOX_MAX_BYTES; }
  private now(): number { return (this.opts.now ?? Date.now)(); }

  setHandler(kind: "rpc" | "wake", handler: OutboxHandler): void {
    this.handlers.set(kind, handler);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    if (this.filePath) {
      const nowMs = this.now();
      for (const item of readPrivateStoreEntries(this.filePath, this.maxBytes(), "tunnel outbox store", this.opts.onWarn)) {
        const e = item as Partial<TunnelOutboxEntry> | null;
        if (
          e && typeof e.requestId === "string" && (e.kind === "rpc" || e.kind === "wake")
          && typeof e.agentId === "string" && typeof e.targetMachineId === "string"
          && e.payload && typeof e.payload === "object" && !Array.isArray(e.payload)
          && typeof e.createdAt === "number" && typeof e.expiresAt === "number" && e.expiresAt > nowMs
          && typeof e.attempts === "number" && typeof e.nextAttemptAt === "number"
        ) {
          this.entries.push({ ...(e as TunnelOutboxEntry) });
        }
      }
    }
    this.loaded = true;
  }

  private persist(): void {
    if (this.filePath) writePrivateStoreJson(this.filePath, { version: 1, entries: this.entries });
  }

  private computeBackoffMs(attempts: number): number {
    const base = this.opts.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    const cap = this.opts.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
    const jitter = this.opts.jitterRatio ?? DEFAULT_JITTER_RATIO;
    const exp = Math.min(cap, base * 2 ** Math.max(0, attempts - 1));
    if (jitter <= 0) return exp;
    return Math.max(10, Math.round(exp * (1 + ((this.opts.random ?? Math.random)() * 2 - 1) * jitter)));
  }

  private pruneExpired(nowMs: number): void {
    const expired: TunnelOutboxEntry[] = [];
    this.entries = this.entries.filter((e) => {
      if (e.expiresAt <= nowMs) {
        expired.push(e);
        return false;
      }
      return true;
    });
    if (expired.length === 0) return;
    this.persist();
    for (const entry of expired) this.opts.onDeadLetter?.(entry, "outbox TTL expired");
  }

  private groupActiveLanes(): TunnelOutboxEntry[][] {
    const lanes = new Map<string, TunnelOutboxEntry[]>();
    for (const entry of this.entries) {
      if (!this.handlers.has(entry.kind)) continue;
      const laneKey = `${entry.agentId}\0${entry.targetMachineId}`;
      const list = lanes.get(laneKey) ?? [];
      list.push(entry);
      lanes.set(laneKey, list);
    }
    return [...lanes.values()];
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleTimer(): void {
    this.clearTimer();
    if (this.closing || this.entries.length === 0) return;
    let earliest = Infinity;
    for (const lane of this.groupActiveLanes()) {
      const head = lane[0]!;
      if (head.nextAttemptAt < earliest) earliest = head.nextAttemptAt;
    }
    if (!Number.isFinite(earliest)) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.drain();
    }, Math.max(0, earliest - this.now()));
    this.timer.unref?.();
  }

  private filterEntries(keep: (entry: TunnelOutboxEntry) => boolean): boolean {
    if (!this.loaded && isFileMissing(this.filePath)) return false;
    this.ensureLoaded();
    const before = this.entries.length;
    this.entries = this.entries.filter(keep);
    if (this.entries.length === before) return false;
    this.persist();
    this.scheduleTimer();
    return true;
  }

  enqueue(input: {
    requestId: string;
    kind: "rpc" | "wake";
    agentId: string;
    targetMachineId: string;
    payload: Record<string, unknown>;
    initialDelayMs?: number;
  }): TunnelOutboxEntry {
    this.ensureLoaded();
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const existing = this.entries.find(
      (e) => e.kind === input.kind && e.agentId === input.agentId && e.targetMachineId === input.targetMachineId && e.requestId === input.requestId,
    );
    if (existing) return existing;
    const maxEntries = this.opts.maxEntries ?? DEFAULT_OUTBOX_MAX_ENTRIES;
    const maxPerAgent = this.opts.maxPerAgent ?? DEFAULT_OUTBOX_MAX_PER_AGENT;
    if (this.entries.length >= maxEntries || this.entries.filter((e) => e.agentId === input.agentId).length >= maxPerAgent) {
      throw new TunnelDurabilityStoreError(
        "OUTBOX_FULL",
        "Cross-machine tunnel outbox is full; wait for pending deliveries to drain or clear offline tasks.",
      );
    }
    const entry: TunnelOutboxEntry = {
      requestId: input.requestId,
      kind: input.kind,
      agentId: input.agentId,
      targetMachineId: input.targetMachineId,
      payload: input.payload,
      createdAt: nowMs,
      expiresAt: nowMs + (this.opts.ttlMs ?? DEFAULT_OUTBOX_TTL_MS),
      attempts: 1,
      nextAttemptAt: nowMs + (input.initialDelayMs ?? this.computeBackoffMs(1)),
    };
    const nextEntries = [...this.entries, entry];
    if (Buffer.byteLength(JSON.stringify({ version: 1, entries: nextEntries }), "utf8") > this.maxBytes()) {
      throw new TunnelDurabilityStoreError(
        "OUTBOX_FULL",
        "Cross-machine tunnel outbox byte limit reached; wait for pending deliveries to drain.",
      );
    }
    this.entries = nextEntries;
    this.persist();
    this.scheduleTimer();
    return entry;
  }

  kick(targetMachineId?: string): Promise<void> {
    if (this.closing || (!this.loaded && isFileMissing(this.filePath))) return Promise.resolve();
    try {
      this.ensureLoaded();
    } catch (err) {
      this.opts.onWarn?.(err instanceof Error ? err.message : String(err));
      return Promise.resolve();
    }
    if (this.entries.length === 0) return Promise.resolve();
    const nowMs = this.now();
    for (const entry of this.entries) {
      if (!targetMachineId || entry.targetMachineId === targetMachineId) {
        entry.nextAttemptAt = Math.min(entry.nextAttemptAt, nowMs);
      }
    }
    return this.drain();
  }

  async drain(): Promise<void> {
    if (this.closing) return;
    if (this.draining) {
      this.drainRequested = true;
      return;
    }
    this.draining = true;
    this.clearTimer();
    try {
      do {
        this.drainRequested = false;
        try {
          this.ensureLoaded();
        } catch (err) {
          this.opts.onWarn?.(err instanceof Error ? err.message : String(err));
          return;
        }
        this.pruneExpired(this.now());
        const queues = this.groupActiveLanes();
        let cursor = 0;
        await Promise.all(
          Array.from({ length: Math.min(MAX_DRAIN_LANE_CONCURRENCY, queues.length) }, async () => {
            while (!this.closing && cursor < queues.length) {
              for (const entry of queues[cursor++]!) {
                if (this.closing) return;
                if (!this.entries.includes(entry)) continue;
                if (entry.nextAttemptAt > this.now()) break;
                const handler = this.handlers.get(entry.kind);
                if (!handler) break;
                let res: OutboxDeliveryResult;
                try {
                  res = await handler(entry);
                } catch (err) {
                  res = { outcome: "retryable", error: err instanceof Error ? err.message : String(err) };
                }
                const liveIdx = this.entries.indexOf(entry);
                if (liveIdx === -1) continue;
                if (res.outcome === "delivered") {
                  this.entries.splice(liveIdx, 1);
                  this.persist();
                  continue;
                }
                if (res.outcome === "terminal") {
                  if (res.purgeAgent) {
                    this.purgeAgent(entry.agentId);
                    break;
                  }
                  if (res.purgeTarget) {
                    this.purgeTarget(entry.targetMachineId);
                    break;
                  }
                  this.entries.splice(liveIdx, 1);
                  this.persist();
                  this.opts.onDeadLetter?.(entry, res.error ?? res.code ?? "terminal tunnel error");
                  continue;
                }
                entry.attempts += 1;
                entry.nextAttemptAt = this.now() + this.computeBackoffMs(entry.attempts);
                this.persist();
                break;
              }
            }
          }),
        );
      } while (this.drainRequested && !this.closing);
    } finally {
      this.draining = false;
      this.scheduleTimer();
    }
  }

  purgeAgent(agentId: string): boolean { return this.filterEntries((e) => e.agentId !== agentId); }
  purgeTarget(targetMachineId: string): boolean { return this.filterEntries((e) => e.targetMachineId !== targetMachineId); }
  pruneWakes(agentId: string, shouldDrop: (entry: TunnelOutboxEntry) => boolean): boolean {
    return this.filterEntries((e) => !(e.kind === "wake" && e.agentId === agentId && shouldDrop(e)));
  }

  list(agentId?: string): TunnelOutboxEntry[] {
    this.ensureLoaded();
    this.pruneExpired(this.now());
    return (agentId ? this.entries.filter((e) => e.agentId === agentId) : this.entries).map((e) => ({ ...e }));
  }

  size(): number {
    this.ensureLoaded();
    this.pruneExpired(this.now());
    return this.entries.length;
  }

  close(): void {
    this.closing = true;
    this.clearTimer();
  }
}
