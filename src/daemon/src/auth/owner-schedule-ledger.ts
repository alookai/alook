import { formatRef, parseFullMessageRef, parseRef } from "@alook/shared";
import { z } from "zod";
import { stripTrailingSlashes } from "../credentials/credential-broker.js";
import {
  INVISIBLE_CHAR_SOURCE, computeSha256HexSync, isSafeAlookHandle,
} from "./owner-crypto-journal.js";

export const SAFE_SCHEDULE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// Disallow control chars, newlines, quotes, backticks, escapes, expansions, and
// shell chaining/redirection while permitting valid Alook community-name
// punctuation (`'`, `(`, `)`, `&`, `!`) which is inert inside double-quoted args.
const SHELL_UNSAFE_SCHEDULE_ARG_RE = /[\r\n\t\x00-\x1f\x7f:;`|<>\\$"{}%^*?[\]]/;
const SHELL_INVISIBLE_OR_SPACE_RE = new RegExp(`${INVISIBLE_CHAR_SOURCE}|[^\\S ]`, "u");

function isShellSafeScheduleArg(value: string): boolean {
  return value.length > 0
    && value === value.trim()
    && !SHELL_UNSAFE_SCHEDULE_ARG_RE.test(value)
    && !SHELL_INVISIBLE_OR_SPACE_RE.test(value);
}

const isValidScheduleSource = (ref?: string): boolean => !ref?.trim() || isShellSafeScheduleArg(ref.trim());

export const OwnerSchedulePinSchema = z.strictObject({
  id: z.string().regex(SAFE_SCHEDULE_ID_RE),
  titleHash: z.string().regex(/^[0-9a-f]{64}$/),
  descHash: z.string().regex(/^[0-9a-f]{64}$/),
  boundRefHash: z.string().regex(/^[0-9a-f]{64}$/),
  isRecurring: z.boolean().optional(),
});
export type OwnerSchedulePin = z.infer<typeof OwnerSchedulePinSchema>;

const MAX_AUTHORIZED_SCHEDULES = 256;
const MAX_SEED_SCHEDULES_PER_BOT = 64;
const EMPTY_SCHEDULE_HASH = computeSha256HexSync("");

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
const hashScheduleField = (value: string): string => computeSha256HexSync(value.trim());
const hashBoundRef = (value: string): string => computeSha256HexSync(value.trim().toLowerCase());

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
  isRecurring?: boolean;
}

export function upsertSchedulePin(
  current: Readonly<Record<string, OwnerSchedulePin>>,
  botId: string,
  scheduleId: string,
  patch: SchedulePinPatch,
  isCreate: boolean,
): Record<string, OwnerSchedulePin> | null {
  if (!botId || !SAFE_SCHEDULE_ID_RE.test(scheduleId) || !isValidScheduleSource(patch.sourceMessageRef)) return null;
  const hasField = patch.title !== undefined
    || patch.description !== undefined
    || patch.sourceMessageRef !== undefined
    || patch.isRecurring !== undefined;
  const key = scheduleLedgerKey(botId, scheduleId);
  const prev = current[key];
  if (!isCreate && (!hasField || !prev)) return null;
  if (isCreate && !patch.title?.trim()) return null;
  const isRecurring = patch.isRecurring !== undefined ? patch.isRecurring : (isCreate ? undefined : prev?.isRecurring);
  const pin: OwnerSchedulePin = {
    id: scheduleId,
    titleHash: patch.title !== undefined ? hashScheduleField(patch.title) : prev!.titleHash,
    descHash: patch.description !== undefined
      ? hashScheduleField(patch.description)
      : (isCreate ? EMPTY_SCHEDULE_HASH : prev!.descHash),
    boundRefHash: patch.sourceMessageRef !== undefined
      ? hashBoundRef(patch.sourceMessageRef)
      : (isCreate ? EMPTY_SCHEDULE_HASH : prev!.boundRefHash),
    ...(isRecurring !== undefined ? { isRecurring } : {}),
  };
  if (
    pin.titleHash === EMPTY_SCHEDULE_HASH
    || (prev && prev.id === pin.id && prev.titleHash === pin.titleHash
      && prev.descHash === pin.descHash && prev.boundRefHash === pin.boundRefHash
      && prev.isRecurring === pin.isRecurring)
  ) {
    return null;
  }
  const next: Record<string, OwnerSchedulePin> = { ...current };
  if (!Object.hasOwn(next, key) && Object.keys(next).length >= MAX_AUTHORIZED_SCHEDULES) {
    const oldest = Object.keys(next)[0];
    if (oldest) delete next[oldest];
  }
  next[key] = pin;
  return next;
}

export interface SeedScheduleItem {
  botId: string;
  scheduleId: string;
  title: string;
  description: string;
  sourceMessageRef: string;
  isRecurring?: boolean;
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
    if (
      count >= MAX_SEED_SCHEDULES_PER_BOT || !item.botId || !SAFE_SCHEDULE_ID_RE.test(item.scheduleId)
      || !isValidScheduleSource(item.sourceMessageRef) || !item.title.trim()
    ) continue;
    const key = scheduleLedgerKey(item.botId, item.scheduleId);
    if (Object.hasOwn(next, key)) continue;
    next[key] = {
      id: item.scheduleId,
      titleHash: hashScheduleField(item.title),
      descHash: hashScheduleField(item.description),
      boundRefHash: hashBoundRef(item.sourceMessageRef),
      ...(item.isRecurring !== undefined ? { isRecurring: item.isRecurring } : {}),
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
  if (pin.isRecurring !== undefined && pin.isRecurring !== isRecurring) return false;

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
  const base = stripTrailingSlashes(apiBaseUrl);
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
        const lastExec = r.lastExecution && typeof r.lastExecution === "object"
          ? (r.lastExecution as Record<string, unknown>)
          : null;
        if (!r.recurrence && r.nextRunAt === null && lastExec?.status === "completed") continue;
        const src = r.sourceMessage && typeof r.sourceMessage === "object"
          ? (r.sourceMessage as Record<string, unknown>)
          : null;
        const sourceMessageRef = typeof src?.ref === "string" ? src.ref : "";
        if (!isValidScheduleSource(sourceMessageRef)) continue;
        items.push({
          botId,
          scheduleId: r.id,
          title: r.title,
          description: typeof r.description === "string" ? r.description : "",
          sourceMessageRef,
          isRecurring: Boolean(r.recurrence),
        });
        addedForBot += 1;
      }
    } catch {
      allOk = false;
    }
  }
  return { items, allOk };
}

const SCHEDULE_SEED_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000] as const;
const SCHEDULE_SEED_PERIODIC_RETRY_MS = 60_000;

export function createScheduleSeedController(deps: {
  serverUrl: string;
  stopSignal: AbortSignal;
  isStopping: () => boolean;
  needsScheduleSeed: () => boolean;
  seedExistingSchedulesFromCloud: (
    serverUrl: string,
    botIds: readonly string[],
    getKey: (id: string) => string | undefined,
    canMarkSeeded: () => boolean,
  ) => Promise<boolean>;
  isBotCacheReady: () => boolean;
  listBotIds: () => string[];
  getEnrolledKey: (id: string) => string | undefined;
  enrollAgent: (id: string) => Promise<string>;
  isUnknownBotError: (err: unknown) => boolean;
}): { trigger: (attempt?: number) => void; clearTimer: () => void } {
  let inFlight = false;
  let restartRequested = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
  };
  const scheduleRetry = (nextAttempt: number) => {
    if (deps.isStopping() || deps.stopSignal.aborted || !deps.needsScheduleSeed()) return;
    const delayMs = SCHEDULE_SEED_RETRY_DELAYS_MS[nextAttempt] ?? SCHEDULE_SEED_PERIODIC_RETRY_MS;
    timer = setTimeout(() => trigger(nextAttempt + 1), delayMs);
    timer.unref?.();
  };
  const trigger = (attempt = 0) => {
    if (!deps.needsScheduleSeed() || deps.isStopping() || deps.stopSignal.aborted) return;
    if (inFlight) {
      if (attempt === 0) restartRequested = true;
      return;
    }
    clearTimer();
    if (!deps.isBotCacheReady()) {
      scheduleRetry(attempt);
      return;
    }
    const botIds = deps.listBotIds();
    const seededBotIds = new Set(botIds);
    inFlight = true;
    void (async () => {
      let ok = false;
      try {
        let enrollFailed = false;
        const seedableIds: string[] = [];
        for (const id of botIds) {
          if (deps.isStopping() || deps.stopSignal.aborted) return;
          if (!deps.getEnrolledKey(id)) {
            try {
              await deps.enrollAgent(id);
            } catch (err) {
              if (!deps.isUnknownBotError(err)) enrollFailed = true;
              continue;
            }
          }
          seedableIds.push(id);
        }
        if (deps.isStopping() || deps.stopSignal.aborted) return;
        ok = await deps.seedExistingSchedulesFromCloud(
          deps.serverUrl,
          seedableIds,
          (id) => deps.getEnrolledKey(id),
          () => !enrollFailed && deps.listBotIds().every((id) => seededBotIds.has(id)),
        );
      } catch {
        ok = false;
      } finally {
        inFlight = false;
        const restart = restartRequested;
        restartRequested = false;
        if (!deps.isStopping() && !deps.stopSignal.aborted && deps.needsScheduleSeed()) {
          if (restart || deps.listBotIds().some((id) => !seededBotIds.has(id))) trigger(0);
          else if (!ok) scheduleRetry(attempt);
        }
      }
    })();
  };
  return { trigger, clearTimer };
}
