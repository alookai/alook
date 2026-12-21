import * as fs from "node:fs";
import { writePrivateJsonAtomic } from "../cli/private-json-file.js";
import { E2EE_PUBKEY_RE, type MachineTunnelReqFrame, type MachineTunnelResFrame } from "../server/contract.js";
import { readBoundedRegularFileUtf8 } from "../util/security.js";

export const E2EE_MAX_CLOCK_SKEW_MS = 120_000;
const E2EE_REPLAY_TTL_PADDING_MS = 10_000;
const E2EE_MAX_REPLAY_ENTRIES = 4096;
export const E2EE_TRUST_STORE_MAX_BYTES = 512 * 1024;

export const E2EE_KEY_PIN_MISMATCH_CODE = "E2EE_KEY_PIN_MISMATCH";
export const E2EE_KEY_MISMATCH_ACTIONABLE_ERROR =
  "Peer machine security key changed. Toggle 'Allow remote machines' off and back on in Bot Settings to re-trust this machine.";
export const E2EE_UPGRADE_REQUIRED_CODE = "E2EE_UPGRADE_REQUIRED";
export const E2EE_UPGRADE_REQUIRED_ERROR = "Peer daemon requires upgrade to support E2EE v2";
export const E2EE_PIN_STORE_CORRUPT_CODE = "E2EE_PIN_STORE_CORRUPT";
export const E2EE_PIN_STORE_CORRUPT_ERROR = "Local peer security key store is corrupt or unreadable.";
export const E2EE_REPLAY_CAPACITY_EXCEEDED_CODE = "E2EE_REPLAY_CAPACITY_EXCEEDED";

export class E2eeTrustStoreError extends Error {
  constructor(
    readonly code: typeof E2EE_PIN_STORE_CORRUPT_CODE | typeof E2EE_REPLAY_CAPACITY_EXCEEDED_CODE,
    message: string,
  ) {
    super(message);
  }
}

export const tunnelErrFrame = (
  requestId: string,
  status: number,
  code: string,
  error: string,
): MachineTunnelResFrame => ({ type: "machine:tunnel_res", requestId, status, error, code });

type PinEntry = { pubKey: string; pinnedAt: number };
type PinFile = { version: 1; pins: Record<string, Record<string, PinEntry>> };

const corruptPinStore = (): E2eeTrustStoreError =>
  new E2eeTrustStoreError(E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR);

function readPinStoreFile(filePath: string): string | null {
  try {
    const lst = fs.lstatSync(filePath);
    if (!lst.isFile() || lst.size > E2EE_TRUST_STORE_MAX_BYTES) throw corruptPinStore();
  } catch (err) {
    if (err instanceof E2eeTrustStoreError) throw err;
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw corruptPinStore();
  }
  const content = readBoundedRegularFileUtf8(filePath, E2EE_TRUST_STORE_MAX_BYTES);
  if (content !== null) return content;
  try { fs.lstatSync(filePath); } catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return null; }
  throw corruptPinStore();
}

export class PeerKeyPinStore {
  private readonly pins = new Map<string, Map<string, PinEntry>>();
  private loaded = false;

  constructor(private readonly filePath?: string) {}

  private ensureLoaded(): void {
    if (this.loaded) return;
    if (!this.filePath) {
      this.loaded = true;
      return;
    }
    const rawText = readPinStoreFile(this.filePath);
    if (rawText === null) {
      this.loaded = true;
      return;
    }
    let raw: Partial<PinFile> | null = null;
    try { raw = JSON.parse(rawText) as Partial<PinFile> | null; } catch { throw corruptPinStore(); }
    if (!raw || raw.version !== 1 || !raw.pins || typeof raw.pins !== "object" || Array.isArray(raw.pins)) {
      throw corruptPinStore();
    }
    for (const [agentId, byMachine] of Object.entries(raw.pins)) {
      if (!byMachine || typeof byMachine !== "object" || Array.isArray(byMachine)) throw corruptPinStore();
      const map = new Map<string, PinEntry>();
      for (const [machineId, e] of Object.entries(byMachine)) {
        if (!e || typeof e !== "object" || typeof e.pubKey !== "string" || !E2EE_PUBKEY_RE.test(e.pubKey) || typeof e.pinnedAt !== "number" || !Number.isFinite(e.pinnedAt)) {
          throw corruptPinStore();
        }
        map.set(machineId, { pubKey: e.pubKey, pinnedAt: e.pinnedAt });
      }
      if (map.size > 0) this.pins.set(agentId, map);
    }
    this.loaded = true;
  }

  private persist(): void {
    if (!this.filePath) return;
    const pins: PinFile["pins"] = {};
    for (const [agentId, map] of this.pins) {
      if (map.size > 0) pins[agentId] = Object.fromEntries(map);
    }
    writePrivateJsonAtomic(this.filePath, { version: 1, pins } satisfies PinFile);
  }

  get(agentId: string, machineId: string): string | undefined {
    this.ensureLoaded();
    return this.pins.get(agentId)?.get(machineId)?.pubKey;
  }

  check(
    agentId: string,
    machineId: string,
    pubKey: string,
    singleHost = false,
  ): { ok: true; pinned: boolean } | { ok: false; pinnedPubKey: string } {
    this.ensureLoaded();
    const map = this.pins.get(agentId);
    if (singleHost && map) {
      for (const [id, entry] of map) {
        if (id !== machineId) return { ok: false, pinnedPubKey: entry.pubKey };
      }
    }
    const existing = map?.get(machineId)?.pubKey;
    if (!existing) return { ok: true, pinned: false };
    return existing === pubKey ? { ok: true, pinned: true } : { ok: false, pinnedPubKey: existing };
  }

  pin(agentId: string, machineId: string, pubKey: string, singleHost = false, now = Date.now()): void {
    if (!E2EE_PUBKEY_RE.test(pubKey)) throw new Error("invalid X25519 public key encoding");
    const verdict = this.check(agentId, machineId, pubKey, singleHost);
    if (!verdict.ok) throw new Error(E2EE_KEY_MISMATCH_ACTIONABLE_ERROR);
    if (verdict.pinned) return;
    let map = this.pins.get(agentId);
    if (!map) {
      map = new Map();
      this.pins.set(agentId, map);
    }
    map.set(machineId, { pubKey, pinnedAt: now });
    this.persist();
  }

  clear(agentId: string, machineId?: string): boolean {
    this.ensureLoaded();
    const map = this.pins.get(agentId);
    if (!map) return false;
    const changed = machineId !== undefined ? map.delete(machineId) : this.pins.delete(agentId);
    if (machineId !== undefined && map.size === 0) this.pins.delete(agentId);
    if (changed) this.persist();
    return changed;
  }
}

export const tunnelReplayKey = (cmd: Pick<MachineTunnelReqFrame, "kind" | "sourceMachineId" | "agentId" | "requestId">): string =>
  `${cmd.kind}\0${cmd.sourceMachineId}\0${cmd.agentId}\0${cmd.requestId}`;

export class TunnelReplayGuard {
  private readonly seen = new Map<string, number>();

  constructor(private readonly maxEntries = E2EE_MAX_REPLAY_ENTRIES) {}

  private prune(now: number): void {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt <= now) this.seen.delete(key);
    }
  }

  isDuplicate(key: string, now = Date.now()): boolean {
    this.prune(now);
    return (this.seen.get(key) ?? 0) > now;
  }

  claim(key: string, issuedAt: number, now = Date.now()): boolean {
    this.prune(now);
    if ((this.seen.get(key) ?? 0) > now) return false;
    if (this.seen.size >= this.maxEntries) {
      throw new E2eeTrustStoreError(
        E2EE_REPLAY_CAPACITY_EXCEEDED_CODE,
        "Remote tunnel replay protection cache is temporarily full; retry shortly.",
      );
    }
    const expiresAt = Math.min(
      now + 2 * E2EE_MAX_CLOCK_SKEW_MS + E2EE_REPLAY_TTL_PADDING_MS,
      Math.max(now, issuedAt) + E2EE_MAX_CLOCK_SKEW_MS + E2EE_REPLAY_TTL_PADDING_MS,
    );
    this.seen.set(key, expiresAt);
    return true;
  }
}
