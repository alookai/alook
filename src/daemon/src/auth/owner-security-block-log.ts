import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DM_SERVER, GROUP_SERVER, LOCAL_SERVER, parseRef } from "@alook/shared";
import {
  OWNER_SECURITY_BLOCK_RING_MAX_ITEMS, OWNER_SECURITY_BLOCK_TTL_MS, OwnerSecurityBlockRingStateSchema,
  mapOwnerSecurityBlockHint, mergeOwnerSecurityBlockRing, pruneOwnerSecurityBlockRing,
  type OwnerSecurityBlockCategory, type OwnerSecurityBlockEvent, type OwnerSecurityBlockFrame,
  type OwnerSecurityBlockRingState,
} from "@alook/shared/owner-security-blocks";
import { readPrivateRegularFile, writePrivateJsonAtomic } from "../cli/private-json-file.js";
import { isSafeAlookHandle, isSafeRefSegment } from "./owner-crypto-journal.js";

export const OWNER_SECURITY_BLOCKS_FILENAME = "owner-security-blocks.json";
const MAX_DISK_BYTES = 64 * 1024;
const CTRL_RE = /[\x00-\x1f\x7f]/g;
const UNSAFE_REF_RE = /[\r\n\t\v\f\x00-\x1f\x7f]/;
const TRIGGER_CMDS = new Set([
  "im:config_sync",
  "im:qr_start",
  "email:connect",
  "email:approve_send",
  "local_triggers:manage",
]);

function sanitizeLabel(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.replace(CTRL_RE, "").replace(/\s+/g, " ").trim();
  return s ? (s.length > 120 ? s.slice(0, 120).trim() : s) : undefined;
}

function sanitizeChannelRef(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s || s.length > 160 || UNSAFE_REF_RE.test(s)) return undefined;
  try {
    const p = parseRef(s);
    if (p.server === LOCAL_SERVER || !p.channel || p.seq !== undefined) return undefined;
    if (p.server === DM_SERVER) return !p.channel.startsWith("@") && isSafeAlookHandle(p.channel) ? s : undefined;
    return isSafeRefSegment(p.channel) && (p.server === GROUP_SERVER || isSafeRefSegment(p.server)) ? s : undefined;
  } catch {
    return undefined;
  }
}

export function classifyWsCommandBlockCategory(cmdType: string): OwnerSecurityBlockCategory {
  if (cmdType === "agent:event") return "schedule";
  if (TRIGGER_CMDS.has(cmdType)) return "trigger";
  if (cmdType === "local_clones:teardown_remote" || cmdType === "machine:tunnel_req") return "remote_machine";
  if (cmdType === "owner:revocation_list" || cmdType === "unknown_command") return "security_sync";
  return "bot_settings";
}

function normalizeState(
  raw: OwnerSecurityBlockRingState,
  nowMs: number,
): { state: OwnerSecurityBlockRingState; dirty: boolean } {
  const items = pruneOwnerSecurityBlockRing(raw.items, { nowMs, clearedBefore: raw.clearedBefore });
  const clearExpired = items.length === 0
    && raw.clearedBefore > 0
    && nowMs - raw.clearedBefore > OWNER_SECURITY_BLOCK_TTL_MS;
  return {
    state: { items, clearedBefore: clearExpired ? 0 : raw.clearedBefore },
    dirty: clearExpired || items.length !== raw.items.length,
  };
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
    this.machineLabel = sanitizeLabel(opts.machineLabel)
      ?? sanitizeLabel(os.hostname())
      ?? sanitizeLabel(opts.machineId)
      ?? "This computer";
    this.nowFn = opts.now ?? Date.now;
    this.onEmit = opts.onEmit;
  }

  setOnEmit(fn: ((item: OwnerSecurityBlockEvent) => void) | undefined): void {
    this.onEmit = fn;
  }

  private ensureState(nowMs: number): { state: OwnerSecurityBlockRingState; dirty: boolean } {
    if (!this.state) {
      const read = readPrivateRegularFile(this.filePath, MAX_DISK_BYTES);
      let loaded: OwnerSecurityBlockRingState = { items: [], clearedBefore: 0 };
      if (read.ok) {
        try {
          const parsed = OwnerSecurityBlockRingStateSchema.safeParse(JSON.parse(read.text));
          if (parsed.success) loaded = parsed.data;
        } catch {}
      }
      this.state = loaded;
    }
    const norm = normalizeState(this.state, nowMs);
    this.state = norm.state;
    return norm;
  }

  private persist(next: OwnerSecurityBlockRingState): void {
    this.state = next;
    try {
      if (next.items.length === 0 && next.clearedBefore === 0) {
        try { fs.unlinkSync(this.filePath); } catch {}
        return;
      }
      writePrivateJsonAtomic(this.filePath, next);
    } catch {}
  }

  record(input: {
    category: OwnerSecurityBlockCategory;
    errorCode: string;
    targetLabel?: string;
    channelRef?: string;
    messageSeq?: number;
  }): OwnerSecurityBlockEvent | null {
    const nowMs = this.nowFn();
    const { state: current } = this.ensureState(nowMs);
    const targetLabel = sanitizeLabel(input.targetLabel);
    const channelRef = sanitizeChannelRef(input.channelRef);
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
    try { this.onEmit?.(merged.mergedItem); } catch {}
    return merged.mergedItem;
  }

  list(): OwnerSecurityBlockRingState {
    const { state, dirty } = this.ensureState(this.nowFn());
    if (dirty) this.persist(state);
    return { items: state.items.map((i) => ({ ...i })), clearedBefore: state.clearedBefore };
  }

  clear(): { clearedBefore: number } {
    const nowMs = this.nowFn();
    const { state } = this.ensureState(nowMs);
    const clearedBefore = Math.max(state.clearedBefore, nowMs);
    this.persist({ items: [], clearedBefore });
    return { clearedBefore };
  }
}

/** Wires security block emission to WS control channel with bounded offline replay on reconnect. */
export function attachOwnerSecurityBlockReplay(
  ingress: {
    setSecurityBlockEmitter: (fn: ((item: OwnerSecurityBlockEvent) => void) | undefined) => void;
    listSecurityBlocks?: () => { clearedBefore: number };
  },
  channel: {
    reportOwnerSecurityBlock: (frame: OwnerSecurityBlockFrame) => boolean;
    onOpen: (cb: () => void) => void;
  },
): void {
  const pending = new Map<string, OwnerSecurityBlockEvent>();
  ingress.setSecurityBlockEmitter((item) => {
    if (channel.reportOwnerSecurityBlock({ type: "owner:security_block", item })) return;
    if (pending.size >= OWNER_SECURITY_BLOCK_RING_MAX_ITEMS && !pending.has(item.eventId)) {
      const oldest = pending.keys().next().value;
      if (oldest !== undefined) pending.delete(oldest);
    }
    pending.set(item.eventId, item);
  });
  channel.onOpen(() => {
    const clearedBefore = ingress.listSecurityBlocks?.().clearedBefore ?? 0;
    for (const [id, item] of [...pending]) {
      if (clearedBefore > 0 && item.occurredAt <= clearedBefore) {
        pending.delete(id);
        continue;
      }
      if (channel.reportOwnerSecurityBlock({ type: "owner:security_block", item })) pending.delete(id);
    }
  });
}
