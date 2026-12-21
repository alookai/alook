import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensurePrivateDir, writePrivateJsonAtomic } from "../cli/private-json-file.js";
import { E2EE_PUBKEY_RE, type MachineTunnelReqFrame } from "../server/contract.js";
import { readBoundedRegularFileUtf8 } from "../util/security.js";

export const E2EE_MAX_CLOCK_SKEW_MS = 120_000;
const E2EE_REPLAY_TTL_PADDING_MS = 10_000;
const E2EE_MAX_REPLAY_ENTRIES = 4096;
export const E2EE_TRUST_STORE_MAX_BYTES = 512 * 1024;

export const E2EE_KEY_PIN_MISMATCH_CODE = "E2EE_KEY_PIN_MISMATCH";
export const E2EE_KEY_MISMATCH_ACTIONABLE_ERROR =
  "Peer machine security key changed. Toggle 'Allow remote machines' off and back on in Bot Settings to re-trust this machine.";
export const E2EE_KEY_PIN_MISMATCH_ERROR = E2EE_KEY_MISMATCH_ACTIONABLE_ERROR;

export const E2EE_UPGRADE_REQUIRED_CODE = "E2EE_UPGRADE_REQUIRED";
export const E2EE_UPGRADE_REQUIRED_ERROR =
  "Peer daemon requires upgrade to support E2EE v2";

export const E2EE_PIN_STORE_CORRUPT_CODE = "E2EE_PIN_STORE_CORRUPT";
export const E2EE_PIN_STORE_CORRUPT_ERROR =
  "Local peer security key store is corrupt or unreadable.";

export const E2EE_REPLAY_STORE_CORRUPT_CODE = "E2EE_REPLAY_STORE_CORRUPT";
export const E2EE_REPLAY_STORE_CORRUPT_ERROR =
  "Local replay protection store is corrupt or unreadable.";

export const E2EE_REPLAY_CAPACITY_EXCEEDED_CODE = "E2EE_REPLAY_CAPACITY_EXCEEDED";
export const E2EE_REPLAY_CAPACITY_EXCEEDED_ERROR =
  "Remote tunnel replay protection cache is temporarily full; retry shortly.";

export type E2eeTrustStoreErrorCode =
  | typeof E2EE_PIN_STORE_CORRUPT_CODE
  | typeof E2EE_REPLAY_STORE_CORRUPT_CODE
  | typeof E2EE_REPLAY_CAPACITY_EXCEEDED_CODE;

export class E2eeTrustStoreError extends Error {
  constructor(
    readonly code: E2eeTrustStoreErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface PersistedPinEntry {
  pubKey: string;
  pinnedAt: number;
}

interface PersistedPinStoreFile {
  version: 1;
  pins: Record<string, Record<string, PersistedPinEntry>>;
}

interface PersistedReplayFile {
  version: 1;
  entries: Array<[string, number]>;
}

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function readTrustStoreFile(
  filePath: string,
  corruptCode: typeof E2EE_PIN_STORE_CORRUPT_CODE | typeof E2EE_REPLAY_STORE_CORRUPT_CODE,
  corruptMessage: string,
): string | null {
  try {
    const lst = fs.lstatSync(filePath);
    if (!lst.isFile() || lst.size > E2EE_TRUST_STORE_MAX_BYTES) {
      throw new E2eeTrustStoreError(corruptCode, corruptMessage);
    }
  } catch (err) {
    if (err instanceof E2eeTrustStoreError) throw err;
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new E2eeTrustStoreError(corruptCode, corruptMessage);
  }
  const content = readBoundedRegularFileUtf8(filePath, E2EE_TRUST_STORE_MAX_BYTES);
  if (content === null) {
    try {
      fs.lstatSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    }
    throw new E2eeTrustStoreError(corruptCode, corruptMessage);
  }
  return content;
}

async function renameWithRetryAsync(src: string, dst: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.promises.rename(src, dst);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === 4) throw err;
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
}

async function writePrivateJsonFastAsync(filePath: string, json: string): Promise<void> {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(12).toString("hex")}.tmp`,
  );
  try {
    await fs.promises.writeFile(tempPath, json, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") {
      await fs.promises.chmod(tempPath, 0o600);
    }
    await renameWithRetryAsync(tempPath, filePath);
  } finally {
    try {
      await fs.promises.unlink(tempPath);
    } catch {}
  }
}

export class PeerKeyPinStore {
  private readonly pins = new Map<string, Map<string, PersistedPinEntry>>();
  private lastContentHash: string | null | undefined = undefined;
  private clearEpoch = 0;

  constructor(private readonly filePath?: string) {}

  revision(): number {
    this.syncFromDisk();
    return this.clearEpoch;
  }

  private syncFromDisk(): void {
    if (!this.filePath) return;
    const rawText = readTrustStoreFile(
      this.filePath,
      E2EE_PIN_STORE_CORRUPT_CODE,
      E2EE_PIN_STORE_CORRUPT_ERROR,
    );
    const hadLoaded = this.lastContentHash !== undefined;
    if (rawText === null) {
      if (this.lastContentHash === null) return;
      this.pins.clear();
      this.lastContentHash = null;
      if (hadLoaded) this.clearEpoch += 1;
      return;
    }
    const hash = sha256Hex(rawText);
    if (hash === this.lastContentHash) return;
    let raw: Partial<PersistedPinStoreFile> | null;
    try {
      raw = JSON.parse(rawText) as Partial<PersistedPinStoreFile> | null;
    } catch {
      throw new E2eeTrustStoreError(E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR);
    }
    if (!raw || raw.version !== 1 || !raw.pins || typeof raw.pins !== "object" || Array.isArray(raw.pins)) {
      throw new E2eeTrustStoreError(E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR);
    }
    const loaded = new Map<string, Map<string, PersistedPinEntry>>();
    for (const [agentId, byMachine] of Object.entries(raw.pins)) {
      if (!byMachine || typeof byMachine !== "object" || Array.isArray(byMachine)) {
        throw new E2eeTrustStoreError(E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR);
      }
      const machineMap = new Map<string, PersistedPinEntry>();
      for (const [machineId, entry] of Object.entries(byMachine)) {
        if (
          !entry
          || typeof entry !== "object"
          || typeof entry.pubKey !== "string"
          || !E2EE_PUBKEY_RE.test(entry.pubKey)
          || typeof entry.pinnedAt !== "number"
          || !Number.isFinite(entry.pinnedAt)
        ) {
          throw new E2eeTrustStoreError(E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR);
        }
        machineMap.set(machineId, { pubKey: entry.pubKey, pinnedAt: entry.pinnedAt });
      }
      if (machineMap.size > 0) loaded.set(agentId, machineMap);
    }
    this.pins.clear();
    for (const [agentId, machineMap] of loaded) {
      this.pins.set(agentId, machineMap);
    }
    this.lastContentHash = hash;
    if (hadLoaded) this.clearEpoch += 1;
  }

  private persist(): void {
    if (!this.filePath) return;
    const out: Record<string, Record<string, PersistedPinEntry>> = {};
    for (const [agentId, machineMap] of this.pins) {
      if (machineMap.size === 0) continue;
      const byMachine: Record<string, PersistedPinEntry> = {};
      for (const [machineId, entry] of machineMap) {
        byMachine[machineId] = entry;
      }
      out[agentId] = byMachine;
    }
    const payload: PersistedPinStoreFile = { version: 1, pins: out };
    writePrivateJsonAtomic(this.filePath, payload);
    this.lastContentHash = sha256Hex(JSON.stringify(payload));
  }

  get(agentId: string, machineId: string): string | undefined {
    this.syncFromDisk();
    return this.pins.get(agentId)?.get(machineId)?.pubKey;
  }

  hasOtherMachinePin(agentId: string, machineId: string): boolean {
    this.syncFromDisk();
    const machineMap = this.pins.get(agentId);
    if (!machineMap) return false;
    for (const existingMachineId of machineMap.keys()) {
      if (existingMachineId !== machineId) return true;
    }
    return false;
  }

  check(
    agentId: string,
    machineId: string,
    pubKey: string,
  ): { ok: true; pinned: boolean } | { ok: false; pinnedPubKey: string } {
    const existing = this.get(agentId, machineId);
    if (!existing) return { ok: true, pinned: false };
    if (existing !== pubKey) return { ok: false, pinnedPubKey: existing };
    return { ok: true, pinned: true };
  }

  pin(agentId: string, machineId: string, pubKey: string, now = Date.now()): void {
    if (!E2EE_PUBKEY_RE.test(pubKey)) {
      throw new Error("invalid X25519 public key encoding");
    }
    this.syncFromDisk();
    let machineMap = this.pins.get(agentId);
    const existing = machineMap?.get(machineId);
    if (existing) {
      if (existing.pubKey !== pubKey) {
        throw new Error(E2EE_KEY_PIN_MISMATCH_ERROR);
      }
      return;
    }
    if (!machineMap) {
      machineMap = new Map();
      this.pins.set(agentId, machineMap);
    }
    machineMap.set(machineId, { pubKey, pinnedAt: now });
    this.persist();
  }

  clear(agentId: string, machineId?: string): boolean {
    this.syncFromDisk();
    const machineMap = this.pins.get(agentId);
    let changed = false;
    if (machineMap) {
      if (machineId !== undefined) {
        changed = machineMap.delete(machineId);
        if (machineMap.size === 0) this.pins.delete(agentId);
      } else {
        changed = this.pins.delete(agentId);
      }
    }
    this.clearEpoch += 1;
    if (changed) {
      this.persist();
    }
    return changed;
  }
}

export function tunnelReplayKey(
  cmd: Pick<MachineTunnelReqFrame, "kind" | "sourceMachineId" | "agentId" | "requestId">,
): string {
  return `${cmd.kind}\0${cmd.sourceMachineId}\0${cmd.agentId}\0${cmd.requestId}`;
}

export class TunnelReplayGuard {
  private readonly seen = new Map<string, number>();
  private lastContentHash: string | null | undefined = undefined;
  private lastNow = 0;
  private dirty = false;
  private persistInFlight: Promise<void> | null = null;

  constructor(
    private readonly filePath?: string,
    private readonly maxEntries = E2EE_MAX_REPLAY_ENTRIES,
  ) {}

  private prune(now: number): void {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt <= now) this.seen.delete(key);
    }
  }

  private syncFromDisk(now: number): void {
    if (!this.filePath || this.dirty || this.persistInFlight) {
      this.prune(now);
      return;
    }
    const rawText = readTrustStoreFile(
      this.filePath,
      E2EE_REPLAY_STORE_CORRUPT_CODE,
      E2EE_REPLAY_STORE_CORRUPT_ERROR,
    );
    if (rawText === null) {
      this.seen.clear();
      this.lastContentHash = null;
      return;
    }
    const hash = sha256Hex(rawText);
    if (hash === this.lastContentHash) {
      this.prune(now);
      return;
    }
    let raw: Partial<PersistedReplayFile> | null;
    try {
      raw = JSON.parse(rawText) as Partial<PersistedReplayFile> | null;
    } catch {
      throw new E2eeTrustStoreError(E2EE_REPLAY_STORE_CORRUPT_CODE, E2EE_REPLAY_STORE_CORRUPT_ERROR);
    }
    if (!raw || raw.version !== 1 || !Array.isArray(raw.entries)) {
      throw new E2eeTrustStoreError(E2EE_REPLAY_STORE_CORRUPT_CODE, E2EE_REPLAY_STORE_CORRUPT_ERROR);
    }
    const loaded = new Map<string, number>();
    for (const entry of raw.entries) {
      if (
        !Array.isArray(entry)
        || entry.length !== 2
        || typeof entry[0] !== "string"
        || typeof entry[1] !== "number"
        || !Number.isFinite(entry[1])
      ) {
        throw new E2eeTrustStoreError(E2EE_REPLAY_STORE_CORRUPT_CODE, E2EE_REPLAY_STORE_CORRUPT_ERROR);
      }
      if (entry[1] > now) {
        loaded.set(entry[0], entry[1]);
      }
    }
    this.seen.clear();
    for (const [key, expiresAt] of loaded) {
      this.seen.set(key, expiresAt);
    }
    this.lastContentHash = hash;
  }

  private schedulePersist(): Promise<void> {
    if (!this.filePath) return Promise.resolve();
    if (this.persistInFlight) return this.persistInFlight;
    const filePath = this.filePath;
    const run = (async () => {
      while (this.dirty) {
        this.dirty = false;
        if (this.lastNow > 0) this.prune(this.lastNow);
        const json = JSON.stringify({
          version: 1,
          entries: [...this.seen.entries()],
        } satisfies PersistedReplayFile);
        await writePrivateJsonFastAsync(filePath, json);
        this.lastContentHash = sha256Hex(json);
      }
    })().finally(() => {
      if (this.persistInFlight === run) this.persistInFlight = null;
      if (this.dirty) void this.schedulePersist().catch(() => {});
    });
    this.persistInFlight = run;
    return run;
  }

  async flush(): Promise<void> {
    if (!this.filePath) return;
    while (this.dirty || this.persistInFlight) {
      const pending = this.persistInFlight ?? this.schedulePersist();
      await pending;
    }
  }

  isDuplicate(key: string, now = Date.now()): boolean {
    this.syncFromDisk(now);
    return (this.seen.get(key) ?? 0) > now;
  }

  claim(key: string, issuedAt: number, now = Date.now()): boolean {
    this.syncFromDisk(now);
    if ((this.seen.get(key) ?? 0) > now) return false;
    this.prune(now);
    if (this.seen.size >= this.maxEntries) {
      throw new E2eeTrustStoreError(
        E2EE_REPLAY_CAPACITY_EXCEEDED_CODE,
        E2EE_REPLAY_CAPACITY_EXCEEDED_ERROR,
      );
    }
    const maxWindowEnd = now + 2 * E2EE_MAX_CLOCK_SKEW_MS + E2EE_REPLAY_TTL_PADDING_MS;
    const expiresAt = Math.min(
      maxWindowEnd,
      Math.max(now, issuedAt) + E2EE_MAX_CLOCK_SKEW_MS + E2EE_REPLAY_TTL_PADDING_MS,
    );
    this.lastNow = now;
    this.seen.set(key, expiresAt);
    if (this.filePath) {
      this.dirty = true;
      void this.schedulePersist().catch(() => {});
    }
    return true;
  }
}
