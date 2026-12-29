import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { acquireLock, lockPathFor, releaseLock } from "./filelock.js";
import type { ContextTimelineEntry, SystemEntryType } from "./types.js";
import { timelineDirectoryState } from "./timeline-format.js";

const RESUME_CONTROL_FILENAME = ".resume-control.json";
const RESUME_CONTROL_MAX_BYTES = 4_096;
const MAX_PENDING_IDLE_RESET_EVENTS = 32;

interface ResumeSessionOwner {
  sessionId: string;
  accountId: string | null;
  sessionScope?: string;
}

export interface ResumeControlState {
  version: 1;
  attemptedSessionId: string | null;
  fencedSessionId: string | null;
  fullBarrier: "reset_session" | "nap" | null;
  /** Session ID + account pool entry owning the active persisted session (`undefined` = legacy). */
  sessionOwner?: ResumeSessionOwner;
  /** Stable completions committed atomically with their idle-reset barrier. */
  pendingIdleResetEvents: Array<{ eventId: string; occurredAt: string }>;
}

export type ResumeControlReadResult =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "state"; state: ResumeControlState };

const EMPTY_RESUME_CONTROL: ResumeControlState = {
  version: 1,
  attemptedSessionId: null,
  fencedSessionId: null,
  fullBarrier: null,
  pendingIdleResetEvents: [],
};

/** Latest durable resume-control row across the complete retained timeline. */
function validPendingIdleResetEvents(value: unknown): value is ResumeControlState["pendingIdleResetEvents"] {
  return Array.isArray(value) && value.length <= MAX_PENDING_IDLE_RESET_EVENTS
    && value.every((event) => event && typeof event === "object"
      && typeof event.eventId === "string" && event.eventId.length >= 1 && event.eventId.length <= 128
      && typeof event.occurredAt === "string"
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(event.occurredAt)
      && Number.isFinite(Date.parse(event.occurredAt)))
    && new Set(value.map((event) => event.eventId)).size === value.length;
}

export function readResumeControlState(timelineDir: string): ResumeControlReadResult {
  if (timelineDirectoryState(timelineDir) !== "safe") return { kind: "missing" };
  const filePath = join(timelineDir, RESUME_CONTROL_FILENAME);
  let source: fs.Stats;
  try {
    source = fs.lstatSync(filePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "invalid" };
  }
  if (!source.isFile() || source.size <= 0 || source.size > RESUME_CONTROL_MAX_BYTES) {
    return { kind: "invalid" };
  }
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > RESUME_CONTROL_MAX_BYTES) {
      return { kind: "invalid" };
    }
    const bounded = Buffer.allocUnsafe(stat.size + 1);
    let bytesRead = 0;
    while (bytesRead < bounded.length) {
      const count = fs.readSync(fd, bounded, bytesRead, bounded.length - bytesRead, bytesRead);
      if (count <= 0) break;
      bytesRead += count;
    }
    if (bytesRead !== stat.size) return { kind: "invalid" };
    const raw = bounded.subarray(0, bytesRead).toString("utf8");
    const value = JSON.parse(raw) as Partial<ResumeControlState>;
    const validSessionId = (candidate: unknown): candidate is string | null =>
      candidate === null || (typeof candidate === "string" && candidate.length > 0 && candidate.length <= 512);
    const validAccountId = (candidate: unknown): candidate is string | null =>
      candidate === null
      || (typeof candidate === "string" && candidate.length > 0 && candidate.length <= 128);
    const validSessionScope = (candidate: unknown): candidate is string | undefined =>
      candidate === undefined
      || (typeof candidate === "string" && candidate.length > 0 && candidate.length <= 128);
    const validSessionOwner = (candidate: unknown): candidate is ResumeSessionOwner | undefined => {
      if (candidate === undefined) return true;
      if (!candidate || typeof candidate !== "object") return false;
      const { sessionId, accountId, sessionScope } = candidate as Partial<ResumeSessionOwner>;
      return typeof sessionId === "string" && sessionId.length > 0 && sessionId.length <= 512
        && validAccountId(accountId)
        && validSessionScope(sessionScope);
    };
    const pendingIdleResetEvents = value.pendingIdleResetEvents === undefined
      ? []
      : value.pendingIdleResetEvents;
    if (
      value.version !== 1
      || !validSessionId(value.attemptedSessionId)
      || !validSessionId(value.fencedSessionId)
      || !validSessionOwner(value.sessionOwner)
      || !validPendingIdleResetEvents(pendingIdleResetEvents)
      || (
        value.fullBarrier !== null
        && value.fullBarrier !== "reset_session"
        && value.fullBarrier !== "nap"
      )
    ) return { kind: "invalid" };
    return {
      kind: "state",
      state: {
        version: 1,
        attemptedSessionId: value.attemptedSessionId,
        fencedSessionId: value.fencedSessionId,
        fullBarrier: value.fullBarrier,
        ...(value.sessionOwner !== undefined
          ? {
              sessionOwner: {
                sessionId: value.sessionOwner.sessionId,
                accountId: value.sessionOwner.accountId,
                ...(value.sessionOwner.sessionScope !== undefined
                  ? { sessionScope: value.sessionOwner.sessionScope }
                  : {}),
              },
            }
          : {}),
        pendingIdleResetEvents,
      },
    };
  } catch {
    return { kind: "invalid" };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {  }
    }
  }
}

export function updateResumeControlState(
  timelineDir: string,
  update: (state: ResumeControlState) => ResumeControlState,
): boolean {
  if (timelineDirectoryState(timelineDir) !== "safe") return false;
  const lockPath = lockPathFor(timelineDir, RESUME_CONTROL_FILENAME);
  if (!acquireLock(lockPath)) return false;
  try {
    const current = readResumeControlState(timelineDir);
    const base = current.kind === "state" ? current.state : EMPTY_RESUME_CONTROL;
    const next = update({
      ...base,
      pendingIdleResetEvents: [...base.pendingIdleResetEvents],
    });
    if (!validPendingIdleResetEvents(next.pendingIdleResetEvents)) return false;
    const canonical: ResumeControlState = {
      version: 1,
      attemptedSessionId: next.attemptedSessionId,
      fencedSessionId: next.fencedSessionId,
      fullBarrier: next.fullBarrier,
      ...(next.sessionOwner !== undefined ? { sessionOwner: next.sessionOwner } : {}),
      pendingIdleResetEvents: next.pendingIdleResetEvents,
    };
    const body = JSON.stringify(canonical) + "\n";
    if (Buffer.byteLength(body, "utf8") > RESUME_CONTROL_MAX_BYTES) return false;
    const filePath = join(timelineDir, RESUME_CONTROL_FILENAME);
    const tempPath = join(
      timelineDir,
      `.${RESUME_CONTROL_FILENAME}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`,
    );
    let fd: number | null = null;
    try {
      fd = fs.openSync(tempPath, "wx", 0o600);
      fs.writeFileSync(fd, body, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tempPath, filePath);
      return true;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {  }
      }
      try { fs.unlinkSync(tempPath); } catch {  }
    }
  } catch {
    return false;
  } finally {
    releaseLock(lockPath);
  }
}

/**
 * The agent's most recent session id — the resume target so its next launch
 * continues the prior runtime session. `rows` are in time order
 * (`readRecentEntries` preserves day-file order = append order = time order),
 * so the resume target is simply the LAST row carrying a session_id,
 * optionally constrained to a provider (don't resume a claude session into
 * a codex launch). One session per agent and each timeline lives in that
 * agent's own workdir, so there's no thread keying.
 *
 * Reset/nap rows are full barriers. A `stall_recovery` row fences only its
 * exact backend session, while attempt/clear rows carry the bounded retry
 * state across daemon restarts without disabling healthy persistence.
 */
export type ResumeSessionResolution =
  | {
      kind: "session";
      sessionId: string;
      stalledSessionId: string | null;
      fencedSessionId: string | null;
      sessionOwner?: ResumeSessionOwner;
    }
  | {
      kind: "barrier";
      type: SystemEntryType;
      forgottenSessionId: string | null;
      fencedSessionId: string | null;
      sessionOwner?: ResumeSessionOwner;
    }
  | {
      kind: "none";
      stalledSessionId: string | null;
      fencedSessionId: string | null;
      sessionOwner?: ResumeSessionOwner;
    };

export interface ResumableSessionScanner {
  /** Feed one entry in reverse chronological order. Returns true when resolution is final. */
  feed(entry: ContextTimelineEntry): boolean;
  finish(): ResumeSessionResolution;
}

export function createResumableSessionScanner(provider?: string): ResumableSessionScanner {
  let candidateSessionId: string | null = null;
  let recoveryMarkerSeen = false;
  let stalledSessionId: string | null = null;
  let fencedSessionId: string | null = null;
  let settled: ResumeSessionResolution | null = null;

  const sessionResult = (): ResumeSessionResolution => ({
    kind: "session",
    sessionId: candidateSessionId!,
    stalledSessionId: stalledSessionId === candidateSessionId ? stalledSessionId : null,
    fencedSessionId,
  });

  return {
    feed(e: ContextTimelineEntry): boolean {
      if (settled !== null) return true;
      if (e.system) {
        if (e.system.type === "commit") return false;
        if (e.system.type === "stall_recovery_attempt") {
          if (!recoveryMarkerSeen) {
            recoveryMarkerSeen = true;
            stalledSessionId = e.system.backend_session_id ?? null;
          }
          return false;
        }
        if (e.system.type === "stall_recovery_clear") {
          if (!recoveryMarkerSeen) recoveryMarkerSeen = true;
          return false;
        }
        if (e.system.type === "stall_recovery" && fencedSessionId === null) {
          fencedSessionId = e.system.backend_session_id ?? null;
        }
        settled = candidateSessionId !== null
          ? sessionResult()
          : {
              kind: "barrier",
              type: e.system.type,
              forgottenSessionId: e.system.backend_session_id ?? null,
              fencedSessionId,
            };
        return true;
      }
      if (!e.session_id || (provider && e.provider !== provider)) return false;
      if (candidateSessionId === null) {
        candidateSessionId = e.session_id;
        return false;
      }
      if (candidateSessionId !== e.session_id) {
        settled = sessionResult();
        return true;
      }
      return false;
    },
    finish(): ResumeSessionResolution {
      if (settled !== null) return settled;
      return candidateSessionId !== null
        ? sessionResult()
        : { kind: "none", stalledSessionId, fencedSessionId };
    },
  };
}

export function resolveResumableSession(
  rows: ContextTimelineEntry[],
  provider?: string,
): ResumeSessionResolution {
  const scanner = createResumableSessionScanner(provider);
  for (let i = rows.length - 1; i >= 0; i--) {
    if (scanner.feed(rows[i]!)) break;
  }
  return scanner.finish();
}

export function findResumableSession(rows: ContextTimelineEntry[], provider?: string): string | null {
  const resolution = resolveResumableSession(rows, provider);
  return resolution.kind === "session" ? resolution.sessionId : null;
}
