import * as crypto from "node:crypto";
import type { Cursor } from "../server/contract.js";
import { cursorKey, formatLocalChannelRef } from "./jsonl-log.js";

export const MAX_BEACONS_PER_MEMBER = 32;

export interface LocalClonesErrorOptions {
  hint?: string;
  details?: Record<string, unknown>;
}

export interface LocalBeaconEntry {
  id: string;
  cursors: Map<number | null, number>;
}

export interface CloudUnreadEntry {
  channelId: string;
  channel: string;
  latestSeq: number;
  admittedSeq: number;
  confirmedSeq: number;
  time: string;
}

export function settleCloudUnreadInMap(
  cloudUnread: Map<string, CloudUnreadEntry>,
  mKey: string,
  outcome: "confirm" | "rollback",
): boolean {
  const cloud = cloudUnread.get(mKey);
  if (!cloud) return false;
  if (outcome === "confirm") {
    cloud.confirmedSeq = Math.max(cloud.confirmedSeq, cloud.admittedSeq);
    return false;
  }
  if (cloud.admittedSeq <= cloud.confirmedSeq) return false;
  cloud.admittedSeq = cloud.confirmedSeq;
  return cloud.latestSeq > cloud.admittedSeq;
}

export function revertMemberDeliveredToCursors(
  deliveredSeqs: Map<string, number>,
  cursors: ReadonlyMap<string, number>,
  mKey: string,
): boolean {
  const prefix = `${mKey}::`;
  let reverted = false;
  for (const [cKey, seq] of [...deliveredSeqs]) {
    if (!cKey.startsWith(prefix)) continue;
    const cur = cursors.get(cKey) ?? 0;
    if (seq > cur) {
      setOrDeleteSeq(deliveredSeqs, cKey, cur);
      reverted = true;
    }
  }
  return reverted;
}

export class LocalClonesError extends Error {
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    options?: LocalClonesErrorOptions,
  ) {
    super(message);
    this.name = "LocalClonesError";
    if (options?.hint !== undefined) this.hint = options.hint;
    if (options?.details !== undefined) this.details = options.details;
  }
}

export function setMaxSeq(map: Map<string, number>, key: string, seq: number): number {
  const prev = map.get(key) ?? 0;
  if (seq > prev) map.set(key, seq);
  return prev;
}

export function setOrDeleteSeq(map: Map<string, number>, key: string, seq: number): void {
  if (seq > 0) map.set(key, seq);
  else map.delete(key);
}

export function allocateLocalBeacon(
  beacons: Map<string, LocalBeaconEntry[]>,
  mKey: string,
  batchCursors: Map<number | null, number>,
  prefix: string,
  maxPerMember = MAX_BEACONS_PER_MEMBER,
): string {
  const list = beacons.get(mKey) ?? [];
  const cumulative = new Map<number | null, number>(list.at(-1)?.cursors);
  const existingIds = new Set(list.map((b) => b.id));
  for (const [threadSeq, seq] of batchCursors) {
    if (seq > (cumulative.get(threadSeq) ?? 0)) cumulative.set(threadSeq, seq);
  }
  let id = "";
  for (let i = 0; i < 64 && !id; i += 1) {
    const candidate = `${prefix}${crypto.randomBytes(2).toString("hex").slice(0, 3)}`;
    if (!existingIds.has(candidate)) id = candidate;
  }
  if (!id) {
    id = `${prefix}${crypto.randomBytes(2).toString("hex").slice(0, 3)}`;
  }
  list.push({ id, cursors: cumulative });
  while (list.length > maxPerMember) list.shift();
  beacons.set(mKey, list);
  return id;
}

export function hasLocalBeaconInMap(
  beacons: Map<string, LocalBeaconEntry[]>,
  mKey: string,
  beaconId: string,
): boolean {
  const normalized = beaconId.trim().toLowerCase();
  return Boolean(beacons.get(mKey)?.some((b) => b.id.toLowerCase() === normalized));
}

export function ackLocalBeaconInMap(
  beacons: Map<string, LocalBeaconEntry[]>,
  cursors: Map<string, number>,
  deliveredSeqs: Map<string, number>,
  mKey: string,
  beaconId: string,
  channelBase: string,
): Cursor[] | null {
  const list = beacons.get(mKey);
  const normalized = beaconId.trim().toLowerCase();
  const idx = list ? list.findIndex((b) => b.id.toLowerCase() === normalized) : -1;
  if (!list || idx === -1) return null;
  const applied: Cursor[] = [];
  for (const [threadSeq, seq] of list[idx]!.cursors) {
    const cKey = cursorKey(mKey, threadSeq);
    setMaxSeq(cursors, cKey, seq);
    setMaxSeq(deliveredSeqs, cKey, seq);
    applied.push({ channel: formatLocalChannelRef(threadSeq, channelBase), seq });
  }
  list.splice(0, idx + 1);
  if (list.length === 0) beacons.delete(mKey);
  return applied;
}

export function pruneSatisfiedBeaconsInMap(
  beacons: Map<string, LocalBeaconEntry[]>,
  cursors: Map<string, number>,
  mKey: string,
): void {
  const list = beacons.get(mKey);
  if (!list) return;
  const remaining = list.filter((b) =>
    [...b.cursors].some(([threadSeq, seq]) => (cursors.get(cursorKey(mKey, threadSeq)) ?? 0) < seq),
  );
  if (remaining.length === 0) beacons.delete(mKey);
  else beacons.set(mKey, remaining);
}

export function serializeClonesError(
  err: unknown,
  fallbackMessage = "local clones error",
): { status: number; body: Record<string, unknown> } {
  if (err instanceof LocalClonesError) {
    const hint =
      err.hint
      ?? (err.code === "channel_not_aligned"
        ? "Run `alook inbox pull` and READ the new messages before deciding whether to resend, adjust, or skip your message."
        : undefined);
    return {
      status: err.status,
      body: {
        error: err.message,
        code: err.code,
        ...(hint !== undefined ? { hint } : {}),
        ...(err.details ?? {}),
      },
    };
  }
  return {
    status: 500,
    body: {
      error: err instanceof Error ? err.message : fallbackMessage,
      code: "internal_error",
    },
  };
}
