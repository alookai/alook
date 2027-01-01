import * as crypto from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import type { HostCommand } from "@alook/shared";
import {
  OwnerSecurityBlockRingStateSchema,
  mapOwnerSecurityBlockHint,
  mergeOwnerSecurityBlockRing,
  pruneOwnerSecurityBlockRing,
  type OwnerSecurityBlockCategory,
  type OwnerSecurityBlockEvent,
  type OwnerSecurityBlockRingState,
} from "@alook/shared/owner-security-blocks";
import { readPrivateRegularFile, writePrivateJsonAtomic } from "../cli/private-json-file.js";

export const OWNER_SECURITY_BLOCKS_FILENAME = "owner-security-blocks.json";
const OWNER_SECURITY_BLOCKS_MAX_BYTES = 64 * 1024;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const SAFE_CHANNEL_REF_RE = /^\/[^\s\x00-\x1f\x7f]{1,159}$/;

function sanitizeText(raw: string | undefined, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

export function sanitizeSafeChannelRef(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!SAFE_CHANNEL_REF_RE.test(trimmed)) return undefined;
  return trimmed;
}

export function classifyWsCommandBlockCategory(cmdType: string): OwnerSecurityBlockCategory {
  switch (cmdType) {
    case "agent:event":
      return "schedule";
    case "im:config_sync":
    case "im:qr_start":
    case "email:connect":
    case "email:approve_send":
    case "local_triggers:manage":
      return "trigger";
    case "local_clones:teardown_remote":
    case "machine:tunnel_req":
      return "remote_machine";
    case "owner:revocation_list":
    case "unknown_command":
      return "security_sync";
    default:
      return "bot_settings";
  }
}

export function extractWsCommandTargetLabel(command: HostCommand): { targetLabel?: string } {
  if (command.type === "bot:added" || command.type === "bot:updated") {
    const label = sanitizeText(command.name, 120);
    return label ? { targetLabel: label } : {};
  }
  if (command.type === "sidechat:renamed") {
    const label = sanitizeText(command.name, 120);
    return label ? { targetLabel: label } : {};
  }
  return {};
}

export interface RecordSecurityBlockInput {
  category: OwnerSecurityBlockCategory;
  errorCode: string;
  targetLabel?: string;
  channelRef?: string;
  messageSeq?: number;
}

export class OwnerSecurityBlockLog {
  private readonly filePath: string;
  private readonly machineId: string;
  private readonly machineLabel: string;
  private readonly nowFn: () => number;
  private onEmit?: (item: OwnerSecurityBlockEvent) => void;
  private state: OwnerSecurityBlockRingState | null = null;

  constructor(opts: {
    daemonDir: string;
    machineId: string;
    machineLabel?: string;
    now?: () => number;
    onEmit?: (item: OwnerSecurityBlockEvent) => void;
  }) {
    this.filePath = path.join(opts.daemonDir, OWNER_SECURITY_BLOCKS_FILENAME);
    this.machineId = opts.machineId;
    this.machineLabel = sanitizeText(opts.machineLabel, 120)
      ?? sanitizeText(os.hostname(), 120)
      ?? sanitizeText(opts.machineId, 120)
      ?? "This computer";
    this.nowFn = opts.now ?? Date.now;
    this.onEmit = opts.onEmit;
  }

  setOnEmit(fn: ((item: OwnerSecurityBlockEvent) => void) | undefined): void {
    this.onEmit = fn;
  }

  private loadFromDisk(nowMs: number): OwnerSecurityBlockRingState {
    const read = readPrivateRegularFile(this.filePath, OWNER_SECURITY_BLOCKS_MAX_BYTES);
    if (!read.ok) return { items: [], clearedBefore: 0 };
    try {
      const parsed = OwnerSecurityBlockRingStateSchema.safeParse(JSON.parse(read.text));
      if (!parsed.success) return { items: [], clearedBefore: 0 };
      const clearedBefore = parsed.data.clearedBefore;
      const items = pruneOwnerSecurityBlockRing(parsed.data.items, { nowMs, clearedBefore });
      return { items, clearedBefore };
    } catch {
      return { items: [], clearedBefore: 0 };
    }
  }

  private ensureState(nowMs: number): OwnerSecurityBlockRingState {
    if (!this.state) {
      this.state = this.loadFromDisk(nowMs);
    } else {
      const items = pruneOwnerSecurityBlockRing(this.state.items, {
        nowMs,
        clearedBefore: this.state.clearedBefore,
      });
      this.state = { items, clearedBefore: this.state.clearedBefore };
    }
    return this.state;
  }

  private persist(next: OwnerSecurityBlockRingState): void {
    this.state = next;
    try {
      writePrivateJsonAtomic(this.filePath, next);
    } catch {
      // Never fail security verification due to best-effort local alert log disk errors.
    }
  }

  record(input: RecordSecurityBlockInput): OwnerSecurityBlockEvent | null {
    const nowMs = this.nowFn();
    const current = this.ensureState(nowMs);
    const targetLabel = sanitizeText(input.targetLabel, 120);
    const channelRef = sanitizeSafeChannelRef(input.channelRef);
    const messageSeq = typeof input.messageSeq === "number"
      && Number.isSafeInteger(input.messageSeq)
      && input.messageSeq > 0
      ? input.messageSeq
      : undefined;

    const candidate: OwnerSecurityBlockEvent = {
      eventId: `blk_${crypto.randomBytes(12).toString("base64url")}`,
      occurredAt: nowMs,
      machineId: this.machineId,
      machineLabel: this.machineLabel,
      category: input.category,
      hint: mapOwnerSecurityBlockHint(input.errorCode),
      count: 1,
      referenceId: `blk_${crypto.randomBytes(6).toString("base64url")}`,
      ...(targetLabel !== undefined ? { targetLabel } : {}),
      ...(channelRef !== undefined ? { channelRef } : {}),
      ...(messageSeq !== undefined ? { messageSeq } : {}),
    };

    const merged = mergeOwnerSecurityBlockRing(current.items, candidate, {
      nowMs,
      clearedBefore: current.clearedBefore,
    });
    if (!merged.changed || !merged.mergedItem) return null;

    this.persist({ items: merged.items, clearedBefore: current.clearedBefore });
    try {
      this.onEmit?.(merged.mergedItem);
    } catch {
      // Best-effort WS frame emit must never break local verification or persistence.
    }
    return merged.mergedItem;
  }

  list(): OwnerSecurityBlockRingState {
    const nowMs = this.nowFn();
    const prevCount = this.state?.items.length ?? -1;
    const current = this.ensureState(nowMs);
    if (prevCount > current.items.length) {
      this.persist(current);
    }
    return {
      items: current.items.map((item) => ({ ...item })),
      clearedBefore: current.clearedBefore,
    };
  }

  clear(): { clearedBefore: number } {
    const nowMs = this.nowFn();
    const current = this.ensureState(nowMs);
    const clearedBefore = Math.max(current.clearedBefore, nowMs);
    this.persist({ items: [], clearedBefore });
    return { clearedBefore };
  }

  handleLocalBridgeRequest(method: string, pathname: string): { status: number; body: Record<string, unknown> } {
    if (method === "GET" && pathname === "/v1/owner-security/blocks") {
      return { status: 200, body: this.list() };
    }
    if (method === "POST" && pathname === "/v1/owner-security/blocks/clear") {
      return { status: 200, body: this.clear() };
    }
    return { status: 404, body: { error: "not found" } };
  }
}

export function createOwnerSecurityBlockLogForStore(
  store: { trustFilePath?: string; machineId?: string } | undefined,
  opts?: { machineLabel?: string; now?: () => number; onEmit?: (item: OwnerSecurityBlockEvent) => void },
): OwnerSecurityBlockLog | undefined {
  if (!store || typeof store.trustFilePath !== "string" || !store.trustFilePath || !store.machineId) {
    return undefined;
  }
  return new OwnerSecurityBlockLog({
    daemonDir: path.dirname(store.trustFilePath),
    machineId: store.machineId,
    machineLabel: opts?.machineLabel,
    now: opts?.now,
    onEmit: opts?.onEmit,
  });
}

export function handleSecurityBlocksBridgeRequest(
  blockLog: OwnerSecurityBlockLog | undefined,
  method: string,
  pathname: string,
  nowFn: () => number,
): { status: number; body: Record<string, unknown> } {
  if (blockLog) return blockLog.handleLocalBridgeRequest(method, pathname);
  if (method === "GET" && pathname === "/v1/owner-security/blocks") {
    return { status: 200, body: { items: [], clearedBefore: 0 } };
  }
  if (method === "POST" && pathname === "/v1/owner-security/blocks/clear") {
    return { status: 200, body: { clearedBefore: nowFn() } };
  }
  return { status: 404, body: { error: "not found" } };
}
