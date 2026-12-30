import { formatRef, parseFullMessageRef, parseRef } from "@alook/shared";
import { z } from "zod";
import { computeSha256HexSync } from "./owner-crypto-journal.js";
import { isSafeAlookHandle } from "./owner-message-trust.js";

export const SAFE_SCHEDULE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SHELL_UNSAFE_SCHEDULE_ARG_RE = /[\r\n\t\x00-\x1f\x7f:;`|<>\\$&'"()!{}%^*?[\]]/;
const SHELL_INVISIBLE_OR_SPACE_RE =
  /[\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u00AD\u034F\u061C\u115F\u1160\u180E\u3164\uFFA0]|[^\S ]/u;

export function isShellSafeScheduleArg(value: string): boolean {
  return value.length > 0
    && value === value.trim()
    && !SHELL_UNSAFE_SCHEDULE_ARG_RE.test(value)
    && !SHELL_INVISIBLE_OR_SPACE_RE.test(value);
}

export const OwnerSchedulePinSchema = z.strictObject({
  id: z.string().regex(SAFE_SCHEDULE_ID_RE),
  titleHash: z.string().regex(/^[0-9a-f]{64}$/),
  descHash: z.string().regex(/^[0-9a-f]{64}$/),
  boundRefHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type OwnerSchedulePin = z.infer<typeof OwnerSchedulePinSchema>;

export const MAX_AUTHORIZED_SCHEDULES = 256;
export const MAX_SEED_SCHEDULES_PER_BOT = 64;
export const EMPTY_SCHEDULE_HASH = computeSha256HexSync("");

const EXEC_LINE = "Execute this scheduled task now. Do not merely check whether the schedule exists.";
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const RECURRENCE_DESC_RE = new RegExp(
  "^(?:hourly|daily|weekly|monthly|every [1-9]\\d{0,2} (?:hours|days|weeks|months))"
  + "(?: on (?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)(?:, (?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)){0,6})?$",
);
const RECURRING_CONTINUITY_RE = new RegExp(
  "^This is a recurring task\\. Before acting, review recent completed ackResult entries for continuity: "
  + "\\$ALOOK_CLI schedule list --from \"\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z\""
  + " --to \"\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z\""
  + "(?: --creator \"([^\"\\r\\n]{1,80})\")?$",
);

export const scheduleLedgerKey = (botId: string, scheduleId: string): string => `${botId}:${scheduleId}`;
export const hashScheduleField = (value: string): string => computeSha256HexSync(value.trim());
export const hashBoundRef = (value: string): string => computeSha256HexSync(value.trim().toLowerCase());

export function fitSchedulePinsToByteLimit<T extends { authorizedSchedules: Record<string, OwnerSchedulePin> }>(
  record: T,
  maxBytes: number,
): T {
  let cur = record;
  let keys = Object.keys(cur.authorizedSchedules);
  while (keys.length > 0 && Buffer.byteLength(`${JSON.stringify(cur)}\n`, "utf8") > maxBytes) {
    const nextSchedules = { ...cur.authorizedSchedules };
    delete nextSchedules[keys[0]!];
    cur = { ...cur, authorizedSchedules: nextSchedules };
    keys = Object.keys(nextSchedules);
  }
  return cur;
}

export interface SchedulePinPatch {
  title?: string;
  description?: string;
  sourceMessageRef?: string;
}

export function upsertSchedulePin(
  current: Readonly<Record<string, OwnerSchedulePin>>,
  botId: string,
  scheduleId: string,
  patch: SchedulePinPatch,
  isCreate: boolean,
): Record<string, OwnerSchedulePin> | null {
  if (!botId || !SAFE_SCHEDULE_ID_RE.test(scheduleId)) return null;
  if (patch.sourceMessageRef?.trim() && !isShellSafeScheduleArg(patch.sourceMessageRef.trim())) return null;
  const hasField = patch.title !== undefined
    || patch.description !== undefined
    || patch.sourceMessageRef !== undefined;
  if (!isCreate && !hasField) return null;
  const key = scheduleLedgerKey(botId, scheduleId);
  const prev = current[key];
  if (!isCreate && !prev) return null;
  if (isCreate && (!patch.title || !patch.title.trim())) return null;
  const titleHash = patch.title !== undefined ? hashScheduleField(patch.title) : prev!.titleHash;
  if (titleHash === EMPTY_SCHEDULE_HASH) return null;
  const descHash = patch.description !== undefined
    ? hashScheduleField(patch.description)
    : (isCreate ? EMPTY_SCHEDULE_HASH : prev!.descHash);
  const boundRefHash = patch.sourceMessageRef !== undefined
    ? hashBoundRef(patch.sourceMessageRef)
    : (isCreate ? EMPTY_SCHEDULE_HASH : prev!.boundRefHash);
  if (
    prev
    && prev.id === scheduleId
    && prev.titleHash === titleHash
    && prev.descHash === descHash
    && prev.boundRefHash === boundRefHash
  ) {
    return null;
  }
  const next: Record<string, OwnerSchedulePin> = { ...current };
  if (!Object.hasOwn(next, key) && Object.keys(next).length >= MAX_AUTHORIZED_SCHEDULES) {
    const oldest = Object.keys(next)[0];
    if (oldest) delete next[oldest];
  }
  next[key] = { id: scheduleId, titleHash, descHash, boundRefHash };
  return next;
}

export interface SeedScheduleItem {
  botId: string;
  scheduleId: string;
  title: string;
  description: string;
  sourceMessageRef: string;
}

export function seedSchedulePins(
  current: Readonly<Record<string, OwnerSchedulePin>>,
  items: readonly SeedScheduleItem[],
): Record<string, OwnerSchedulePin> | null {
  if (items.length === 0) return null;
  const next: Record<string, OwnerSchedulePin> = { ...current };
  const perBot = new Map<string, number>();
  let changed = false;
  for (const item of items) {
    if (Object.keys(next).length >= MAX_AUTHORIZED_SCHEDULES) break;
    const count = perBot.get(item.botId) ?? 0;
    if (count >= MAX_SEED_SCHEDULES_PER_BOT) continue;
    if (!item.botId || !SAFE_SCHEDULE_ID_RE.test(item.scheduleId)) continue;
    if (item.sourceMessageRef.trim() && !isShellSafeScheduleArg(item.sourceMessageRef.trim())) continue;
    const title = item.title.trim();
    if (!title) continue;
    const key = scheduleLedgerKey(item.botId, item.scheduleId);
    if (Object.hasOwn(next, key)) continue;
    next[key] = {
      id: item.scheduleId,
      titleHash: hashScheduleField(title),
      descHash: hashScheduleField(item.description),
      boundRefHash: hashBoundRef(item.sourceMessageRef),
    };
    perBot.set(item.botId, count + 1);
    changed = true;
  }
  return changed ? next : null;
}

export function verifyScheduledTaskPrompt(
  prompt: string,
  lookupPin: (scheduleId: string) => OwnerSchedulePin | undefined,
): boolean {
  const lines = prompt.split("\n");
  if (lines.length < 6 || lines[0] !== "[Scheduled Task — Execute Now]") return false;
  const taskMatch = (lines[1] ?? "").match(/^Task: (.+) \(([^()\s]+)\)$/);
  if (!taskMatch) return false;
  const title = taskMatch[1]!.trim();
  const scheduleId = taskMatch[2]!.trim();
  if (!SAFE_SCHEDULE_ID_RE.test(scheduleId)) return false;
  const pin = lookupPin(scheduleId);
  if (!pin || pin.id !== scheduleId || hashScheduleField(title) !== pin.titleHash) return false;

  const schedLine = lines[2] ?? "";
  let isRecurring = false;
  if (schedLine !== "Schedule: One-time") {
    const recMatch = schedLine.match(/^Schedule: Recurring \((.+)\)$/);
    if (!recMatch || !RECURRENCE_DESC_RE.test(recMatch[1]!)) return false;
    isRecurring = true;
  }

  const timeMatch = (lines[3] ?? "").match(/^Scheduled time \(UTC\): (.+)$/);
  if (!timeMatch || !ISO_UTC_RE.test(timeMatch[1]!)) return false;

  let idx = 4;
  let boundParts: { channelRef: string; seq: number } | null = null;
  if (pin.boundRefHash !== EMPTY_SCHEDULE_HASH) {
    const bm = (lines[idx] ?? "").match(/^Bound message: (.+)$/);
    if (!bm) return false;
    const boundRef = bm[1]!.trim();
    if (hashBoundRef(boundRef) !== pin.boundRefHash) return false;
    const parsed = parseFullMessageRef(boundRef);
    if (!parsed || !isShellSafeScheduleArg(parsed.channelRef)) return false;
    boundParts = parsed;
    idx += 1;
  } else if ((lines[idx] ?? "").startsWith("Bound message:")) {
    return false;
  }

  if (pin.descHash !== EMPTY_SCHEDULE_HASH) {
    if (lines[idx] !== "Instructions:") return false;
    const execIdx = lines.lastIndexOf(EXEC_LINE);
    if (execIdx <= idx) return false;
    const desc = lines.slice(idx + 1, execIdx).join("\n");
    if (hashScheduleField(desc) !== pin.descHash) return false;
    idx = execIdx + 1;
  } else {
    if (lines[idx] !== EXEC_LINE) return false;
    idx += 1;
  }

  let isForumOpener = false;
  let forumTarget: string | null = null;
  if (boundParts) {
    const { channelRef, seq } = boundParts;
    const parsedChan = parseRef(channelRef);
    if (parsedChan && parsedChan.threadRootSeq === undefined) {
      forumTarget = formatRef({ ...parsedChan, threadRootSeq: seq });
      if (!isShellSafeScheduleArg(forumTarget)) return false;
    }
    const normalHist = `Inspect context if needed: $ALOOK_CLI channel history --channel "${channelRef}"`
      + ` --around ${seq} --limit 5`;
    const forumHist = forumTarget
      ? `Inspect context if needed: $ALOOK_CLI channel history --channel "${forumTarget}" --limit 10`
      : null;
    if (lines[idx] === normalHist) {
      isForumOpener = false;
    } else if (forumHist && lines[idx] === forumHist) {
      isForumOpener = true;
    } else {
      return false;
    }
    idx += 1;
  }

  if (isRecurring && (lines[idx] ?? "").startsWith("This is a recurring task.")) {
    const contMatch = lines[idx]!.match(RECURRING_CONTINUITY_RE);
    if (!contMatch) return false;
    if (contMatch[1] !== undefined && (!isSafeAlookHandle(contMatch[1]) || !isShellSafeScheduleArg(contMatch[1]))) {
      return false;
    }
    idx += 1;
  }

  if (boundParts) {
    const expectedReply = isForumOpener && forumTarget
      ? `Reply to the bound conversation with: $ALOOK_CLI message send --target "${forumTarget}" --stdin`
      : `Reply to the bound conversation with: $ALOOK_CLI message send --target "${boundParts.channelRef}"`
        + ` --reply "#${boundParts.seq}" --stdin`;
    if (lines[idx] !== expectedReply) return false;
    idx += 1;
  }

  const expectedFinal = "After finishing this scheduled task, mark it done with a concise result summary "
    + `(<= 1 KiB): $ALOOK_CLI schedule update ${scheduleId} --ack "<short result>"`;
  return idx === lines.length - 1 && lines[idx] === expectedFinal;
}

export async function fetchSchedulesForSeed(
  apiBaseUrl: string,
  botIds: readonly string[],
  getRunnerKey: (botId: string) => string | undefined,
): Promise<{ items: SeedScheduleItem[]; allOk: boolean }> {
  const items: SeedScheduleItem[] = [];
  let allOk = true;
  const base = apiBaseUrl.replace(/\/+$/, "");
  for (const botId of botIds) {
    const key = getRunnerKey(botId);
    if (!key) {
      allOk = false;
      continue;
    }
    try {
      const url = `${base}/api/community/schedule/events?creatorId=${encodeURIComponent(botId)}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        allOk = false;
        continue;
      }
      const body = (await res.json()) as { events?: unknown[] };
      let addedForBot = 0;
      for (const ev of Array.isArray(body?.events) ? body.events : []) {
        if (addedForBot >= MAX_SEED_SCHEDULES_PER_BOT) break;
        const r = ev && typeof ev === "object" ? (ev as Record<string, unknown>) : null;
        const createdBy = r?.createdBy && typeof r.createdBy === "object"
          ? (r.createdBy as Record<string, unknown>)
          : null;
        if (
          !r
          || createdBy?.id !== botId
          || typeof r.id !== "string"
          || !SAFE_SCHEDULE_ID_RE.test(r.id)
          || typeof r.title !== "string"
        ) continue;
        const src = r.sourceMessage && typeof r.sourceMessage === "object"
          ? (r.sourceMessage as Record<string, unknown>)
          : null;
        const sourceMessageRef = typeof src?.ref === "string" ? src.ref : "";
        if (sourceMessageRef.trim() && !isShellSafeScheduleArg(sourceMessageRef.trim())) continue;
        items.push({
          botId,
          scheduleId: r.id,
          title: r.title,
          description: typeof r.description === "string" ? r.description : "",
          sourceMessageRef,
        });
        addedForBot += 1;
      }
    } catch {
      allOk = false;
    }
  }
  return { items, allOk };
}
