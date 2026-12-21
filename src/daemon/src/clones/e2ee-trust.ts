import * as fs from "node:fs";
import { writePrivateJsonAtomic } from "../cli/private-json-file.js";
import { E2EE_PUBKEY_RE, type MachineTunnelReqFrame } from "../server/contract.js";

export const E2EE_MAX_CLOCK_SKEW_MS = 120_000;
const E2EE_REPLAY_TTL_PADDING_MS = 10_000;
const E2EE_MAX_REPLAY_ENTRIES = 4096;

export const E2EE_KEY_PIN_MISMATCH_CODE = "E2EE_KEY_PIN_MISMATCH";
export const E2EE_KEY_MISMATCH_ACTIONABLE_ERROR =
  "E2EE_KEY_MISMATCH: peer machine key changed; re-trust or reset pin to resume";
export const E2EE_KEY_PIN_MISMATCH_ERROR =
  "E2EE_KEY_PIN_MISMATCH: peer machine key changed; re-trust or reset pin to resume";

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

function readDiskStamp(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export class PeerKeyPinStore {
  private readonly pins = new Map<string, Map<string, PersistedPinEntry>>();
  private diskStamp: string | null | undefined = undefined;
  private clearEpoch = 0;

  constructor(private readonly filePath?: string) {}

  revision(): number {
    this.syncFromDisk();
    return this.clearEpoch;
  }

  private syncFromDisk(): void {
    if (!this.filePath) return;
    const stamp = readDiskStamp(this.filePath);
    if (stamp === this.diskStamp) return;
    const hadLoaded = this.diskStamp !== undefined;
    if (stamp === null) {
      this.pins.clear();
      this.diskStamp = null;
      if (hadLoaded) this.clearEpoch += 1;
      return;
    }
    const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PersistedPinStoreFile> | null;
    if (!raw || raw.version !== 1 || !raw.pins || typeof raw.pins !== "object" || Array.isArray(raw.pins)) {
      throw new Error("corrupt E2EE peer key pin store");
    }
    const loaded = new Map<string, Map<string, PersistedPinEntry>>();
    for (const [agentId, byMachine] of Object.entries(raw.pins)) {
      if (!byMachine || typeof byMachine !== "object" || Array.isArray(byMachine)) {
        throw new Error("corrupt E2EE peer key pin store");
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
          throw new Error("corrupt E2EE peer key pin store");
        }
        machineMap.set(machineId, { pubKey: entry.pubKey, pinnedAt: entry.pinnedAt });
      }
      if (machineMap.size > 0) loaded.set(agentId, machineMap);
    }
    this.pins.clear();
    for (const [agentId, machineMap] of loaded) {
      this.pins.set(agentId, machineMap);
    }
    this.diskStamp = stamp;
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
    this.diskStamp = readDiskStamp(this.filePath);
  }

  get(agentId: string, machineId: string): string | undefined {
    this.syncFromDisk();
    return this.pins.get(agentId)?.get(machineId)?.pubKey;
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
    if (!machineMap) return false;
    let changed = false;
    if (machineId !== undefined) {
      changed = machineMap.delete(machineId);
      if (machineMap.size === 0) this.pins.delete(agentId);
    } else {
      changed = this.pins.delete(agentId);
    }
    if (changed) {
      this.clearEpoch += 1;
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
  private diskStamp: string | null | undefined = undefined;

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
    if (!this.filePath) {
      this.prune(now);
      return;
    }
    const stamp = readDiskStamp(this.filePath);
    if (stamp === this.diskStamp) {
      this.prune(now);
      return;
    }
    if (stamp === null) {
      this.seen.clear();
      this.diskStamp = null;
      return;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PersistedReplayFile> | null;
      if (raw?.version === 1 && Array.isArray(raw.entries)) {
        this.seen.clear();
        for (const entry of raw.entries) {
          if (
            Array.isArray(entry)
            && entry.length === 2
            && typeof entry[0] === "string"
            && typeof entry[1] === "number"
            && Number.isFinite(entry[1])
            && entry[1] > now
          ) {
            this.seen.set(entry[0], entry[1]);
          }
        }
      }
    } catch {
      this.seen.clear();
    }
    this.diskStamp = stamp;
  }

  private persist(): void {
    if (!this.filePath) return;
    const payload: PersistedReplayFile = {
      version: 1,
      entries: [...this.seen.entries()],
    };
    writePrivateJsonAtomic(this.filePath, payload);
    this.diskStamp = readDiskStamp(this.filePath);
  }

  isDuplicate(key: string, now = Date.now()): boolean {
    this.syncFromDisk(now);
    return (this.seen.get(key) ?? 0) > now;
  }

  claim(key: string, issuedAt: number, now = Date.now()): boolean {
    this.syncFromDisk(now);
    if ((this.seen.get(key) ?? 0) > now) return false;
    const maxWindowEnd = now + 2 * E2EE_MAX_CLOCK_SKEW_MS + E2EE_REPLAY_TTL_PADDING_MS;
    const expiresAt = Math.min(
      maxWindowEnd,
      Math.max(now, issuedAt) + E2EE_MAX_CLOCK_SKEW_MS + E2EE_REPLAY_TTL_PADDING_MS,
    );
    this.seen.set(key, expiresAt);
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    this.persist();
    return true;
  }
}
