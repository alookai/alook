const DAY_MS = 24 * 60 * 60_000;
const MAX_RELATIVE_WAIT_MS = 365 * DAY_MS;
const FREE_MODEL_RATE_LIMIT_RE = /\bReached free model rate limit\b/i;
const EXHAUSTED_QUOTA_RE = /\busage quota has been exhausted\b/i;
const ABSOLUTE_RESET_UTC_RE = /\bat (\d{1,2}):(\d{2}) UTC\b/i;
const RELATIVE_CUE_RE = /\b(?:in|after|wait)\b/gi;
const NEXT_UNIT_RE = /^(\d+)[ \t]*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\b/i;
const UNIT_SEP_RE = /^(?:[ \t]*,[ \t]*(?:and[ \t]+)?|[ \t]+and[ \t]+|[ \t]*)/i;

interface DevinRateLimitClassification {
  readonly code: "devin.rate_limited" | "devin.quota_exhausted";
  readonly resetsAt?: string;
}

function unitScaleMs(unit: string): number {
  const first = unit[0]?.toLowerCase();
  if (first === "d") return DAY_MS;
  if (first === "h") return 3_600_000;
  if (first === "m") return 60_000;
  return 1_000;
}

function parseRelativeWaitMs(message: string): number | undefined {
  RELATIVE_CUE_RE.lastIndex = 0;
  let cue: RegExpExecArray | null;
  while ((cue = RELATIVE_CUE_RE.exec(message)) !== null) {
    let pos = cue.index + cue[0].length;
    while (pos < message.length && (message[pos] === " " || message[pos] === "\t")) pos += 1;
    let unitMatch = NEXT_UNIT_RE.exec(message.slice(pos));
    if (!unitMatch) continue;
    let deltaMs = 0;
    while (unitMatch) {
      deltaMs += Number(unitMatch[1]) * unitScaleMs(unitMatch[2] ?? "s");
      pos += unitMatch[0].length;
      const sepMatch = UNIT_SEP_RE.exec(message.slice(pos));
      if (!sepMatch) break;
      const nextPos = pos + sepMatch[0].length;
      const nextUnit = NEXT_UNIT_RE.exec(message.slice(nextPos));
      if (!nextUnit) break;
      pos = nextPos;
      unitMatch = nextUnit;
    }
    if (Number.isFinite(deltaMs) && deltaMs > 0 && deltaMs <= MAX_RELATIVE_WAIT_MS) return deltaMs;
  }
  return undefined;
}

export function classifyDevinRateLimitError(
  message: string,
  now = Date.now(),
): DevinRateLimitClassification | null {
  const freeLimit = FREE_MODEL_RATE_LIMIT_RE.test(message);
  const exhausted = EXHAUSTED_QUOTA_RE.test(message);
  if (!freeLimit && !exhausted) return null;
  let resetsAtMs: number | undefined;
  if (Number.isFinite(now)) {
    const deltaMs = parseRelativeWaitMs(message);
    if (deltaMs !== undefined) {
      const candidate = Math.ceil(now + deltaMs);
      if (Number.isFinite(candidate)) resetsAtMs = candidate;
    }
    if (resetsAtMs === undefined) {
      const abs = ABSOLUTE_RESET_UTC_RE.exec(message);
      if (abs) {
        const hour = Number(abs[1]);
        const minute = Number(abs[2]);
        if (hour <= 23 && minute <= 59) {
          const day = new Date(now);
          let reset = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, minute) + 60_000;
          if (reset <= now) reset += DAY_MS;
          if (Number.isFinite(reset)) resetsAtMs = reset;
        }
      }
    }
  }
  const resetsAt = resetsAtMs !== undefined ? new Date(resetsAtMs).toISOString() : undefined;
  return {
    code: freeLimit ? "devin.rate_limited" : "devin.quota_exhausted",
    ...(resetsAt ? { resetsAt } : {}),
  };
}
