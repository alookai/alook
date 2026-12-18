import * as fs from "node:fs";
import { dirname } from "node:path";
import type { ContextTimelineEntry, SystemEntryType, TimelineMessage } from "./types.js";

export const TIMELINE_MAX_AGENT_RESPONSES = 5;
export const TIMELINE_MAX_BYTES = 1_048_576;
export const TIMELINE_READ_CHUNK_BYTES = 65_536;
export const DEFAULT_TIMELINE_RETENTION_DAYS = 90;
export const DATE_FILENAME_PATTERN = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

export interface TimelineLine {
  text: string;
  bytes: number;
  entry: ContextTimelineEntry;
  barrier: boolean;
}

export interface NewEntryFields {
  /** The messages the agent saw this turn (verbatim agent-facing payload). */
  messages: TimelineMessage[];
  sessionId?: string | null;
  provider?: string | null;
}

export function createTimelineEntry(fields: NewEntryFields): ContextTimelineEntry {
  return {
    session_id: fields.sessionId ?? null,
    messages: fields.messages,
    agent_responses: [],
    provider: fields.provider ?? null,
  };
}

/**
 * Build a system entry. System rows are inlined in the JSONL alongside turns
 * so the resume walker and any agent-facing reader see them in place.
 */
export function createSystemEntry(
  type: SystemEntryType,
  time: string,
  backendSessionId?: string,
  no?: number,
): ContextTimelineEntry {
  return {
    session_id: null,
    messages: [],
    agent_responses: [],
    provider: null,
    system: {
      type,
      time,
      ...(backendSessionId ? { backend_session_id: backendSessionId } : {}),
      ...(type === "commit" ? { no } : {}),
    },
  };
}

export function isBarrier(entry: ContextTimelineEntry): boolean {
  return entry.system !== undefined && entry.system.type !== "commit";
}

export function canonicalTimelineEntry(value: unknown): ContextTimelineEntry | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Partial<ContextTimelineEntry>;
  if (entry.system) {
    if (
      (
        entry.system.type !== "commit"
        && entry.system.type !== "reset_session"
        && entry.system.type !== "nap"
        && entry.system.type !== "stall_recovery_attempt"
        && entry.system.type !== "stall_recovery_clear"
        && entry.system.type !== "stall_recovery"
      )
      || (entry.system.type === "commit" && (!Number.isSafeInteger(entry.system.no) || entry.system.no! < 0))
      || typeof entry.system.time !== "string"
      || (
        entry.system.backend_session_id !== undefined
        && typeof entry.system.backend_session_id !== "string"
      )
    ) return null;
    return createSystemEntry(
      entry.system.type,
      entry.system.time,
      entry.system.backend_session_id,
      entry.system.no,
    );
  }
  if (entry.session_id !== null && typeof entry.session_id !== "string") return null;
  if (entry.provider !== null && typeof entry.provider !== "string") return null;
  if (!Array.isArray(entry.messages) || !Array.isArray(entry.agent_responses)) return null;
  if (!entry.agent_responses.every((response) => typeof response === "string")) return null;
  return {
    session_id: entry.session_id,
    messages: entry.messages,
    agent_responses: entry.agent_responses.slice(-TIMELINE_MAX_AGENT_RESPONSES),
    provider: entry.provider,
  };
}

export function timelineLine(entry: ContextTimelineEntry): TimelineLine | null {
  const boundedEntry = entry.system
    ? createSystemEntry(entry.system.type, entry.system.time, entry.system.backend_session_id, entry.system.no)
    : { ...entry, agent_responses: entry.agent_responses.slice(-TIMELINE_MAX_AGENT_RESPONSES) };
  const text = JSON.stringify(boundedEntry);
  const bytes = Buffer.byteLength(text, "utf8") + 1;
  if (bytes > TIMELINE_MAX_BYTES) return null;
  return { text, bytes, entry: boundedEntry, barrier: isBarrier(boundedEntry) };
}

export function compactLines(input: readonly TimelineLine[]): TimelineLine[] {
  let head = 0;
  let bytes = input.reduce((total, line) => total + line.bytes, 0);
  let latestEvictedBarrier: TimelineLine | null = null;
  while (bytes > TIMELINE_MAX_BYTES && head < input.length) {
    const removed = input[head++]!;
    bytes -= removed.bytes;
    if (removed.barrier) latestEvictedBarrier = removed;
  }
  let suffix = input.slice(head);
  if (!suffix.some((line) => line.barrier) && latestEvictedBarrier) {
    let suffixHead = 0;
    while (latestEvictedBarrier.bytes + bytes > TIMELINE_MAX_BYTES && suffixHead < suffix.length) {
      bytes -= suffix[suffixHead++]!.bytes;
    }
    suffix = [latestEvictedBarrier, ...suffix.slice(suffixHead)];
  }
  return suffix;
}

export function filenameForDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}.jsonl`;
}

export function recentFilenames(maxDays: number, now: Date): string[] {
  const out: string[] = [];
  for (let i = 0; i < maxDays; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    out.push(filenameForDate(d));
  }
  return out;
}

export function cutoffFilenameForRetention(retentionDays: number, now: Date): string {
  const days = Number.isFinite(retentionDays) && retentionDays >= 1
    ? Math.floor(retentionDays)
    : DEFAULT_TIMELINE_RETENTION_DAYS;
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  d.setDate(d.getDate() - (days - 1));
  return filenameForDate(d);
}

export function isRealDirectory(path: string): boolean {
  try {
    return fs.lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

export type TimelineDirectoryState = "safe" | "missing" | "unsafe";

export function timelineDirectoryState(timelineDir: string): TimelineDirectoryState {
  if (!isRealDirectory(dirname(timelineDir))) return "unsafe";
  try {
    return fs.lstatSync(timelineDir).isDirectory() ? "safe" : "unsafe";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe";
  }
}

export function prepareTimelineDirectory(timelineDir: string): boolean {
  const state = timelineDirectoryState(timelineDir);
  if (state === "safe") return true;
  if (state === "unsafe") return false;
  try {
    fs.mkdirSync(timelineDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
  }
  return timelineDirectoryState(timelineDir) === "safe";
}
