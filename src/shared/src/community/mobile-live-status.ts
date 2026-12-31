import { parseOpenPanelDeepLink } from "./app-action";

export const LIVE_STATUS_SCHEMA_VERSION = 1 as const;
export const LIVE_STATUS_MAX_BYTES = 1536;
export const LIVE_STATUS_MAX_ITEMS = 2;
export const LIVE_STATUS_MAX_LIVE_BOTS = 4;
export const LIVE_STATUS_MAX_BOT_NAME_CHARS = 32;
export const LIVE_STATUS_MAX_TITLE_CHARS = 48;
export const LIVE_STATUS_MAX_SUBTITLE_CHARS = 36;

export type LiveStatusTasksGlyphState = "running" | "blocked_by_you" | "blocked" | "idle";
export type LiveStatusPhase = "active" | "ended";
export type LiveStatusRowKind = "needs_you" | "task" | "live_bot";
export type LiveStatusProgressKind = "needs_you" | "blocked" | "running" | "live_bot";
export type LiveStatusRowAccent = "amber" | "green" | "neutral";

export interface LiveStatusBotV1 {
  id: string;
  name: string;
  avatarUrl?: string;
}

export interface LiveStatusRowV1 {
  kind: LiveStatusRowKind;
  title: string;
  subtitle: string;
  deepLink: string;
  accent: LiveStatusRowAccent;
  updatedAtMs: number;
}

export interface LiveStatusSnapshotV1 {
  version: typeof LIVE_STATUS_SCHEMA_VERSION;
  revision: number;
  updatedAtMs: number;
  liveCount: number;
  tasksCount: number;
  needsYouCount: number;
  tasksGlyphState: LiveStatusTasksGlyphState;
  phase: LiveStatusPhase;
  liveBots: LiveStatusBotV1[];
  items: LiveStatusRowV1[];
}

export interface LiveStatusPhaseInput {
  liveCount: number;
  tasksCount: number;
  needsYouCount: number;
}

export interface LiveStatusTasksGlyphInput {
  blockedByYouCount: number;
  runningCount: number;
  blockedOtherCount: number;
}

export interface BuildLiveStatusSnapshotInput {
  revision: number;
  updatedAtMs: number;
  liveCount: number;
  activeTasksCount: number;
  needsYouCount: number;
  blockedOtherCount?: number;
  holdTasksCount?: number;
  liveBots?: readonly LiveStatusBotV1[];
  items?: readonly LiveStatusRowV1[];
}

const VALID_GLYPH_STATES = new Set<LiveStatusTasksGlyphState>([
  "running",
  "blocked_by_you",
  "blocked",
  "idle",
]);
const VALID_PHASES = new Set<LiveStatusPhase>(["active", "ended"]);
const VALID_ROW_KINDS = new Set<LiveStatusRowKind>(["needs_you", "task", "live_bot"]);
const VALID_ROW_ACCENTS = new Set<LiveStatusRowAccent>(["amber", "green", "neutral"]);

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const CANONICAL_DEEP_LINK_RE =
  /^\/c\/(?:me\/bots|me\/[A-Za-z0-9_-]{1,128}|channels\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_-]{1,128})(?:\?seq=[1-9]\d*)?$/;
const CANONICAL_AVATAR_URL_RE =
  /^\/api\/community\/users\/[A-Za-z0-9_-]{1,128}\/avatar(?:\?v=[1-9]\d*)?$/;
const DISCRIMINATOR_RE = /#\d{4}\b/g;
const HAS_DISCRIMINATOR_RE = /#\d{4}\b/;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const HAS_CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const WHITESPACE_RE = /\s+/g;
const URL_RE = /https?:\/\/\S+/gi;
const INLINE_MARKDOWN_RE = /[*_`~#>]+/g;
const WAITING_ON_YOU_FILLER_RE = /^waiting on you[.!?]*$/i;
const PROGRESS_FALLBACK_LABELS: Readonly<Record<LiveStatusProgressKind, string>> = {
  needs_you: "Review ready",
  blocked: "Blocked",
  running: "Working",
  live_bot: "Live",
};
const textEncoder = new TextEncoder();

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), 9999);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 9999;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

export function sanitizeLiveStatusText(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(CONTROL_AND_BIDI_RE, " ")
    .replace(DISCRIMINATOR_RE, "")
    .replace(WHITESPACE_RE, " ")
    .trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

function clipLiveStatusClause(raw: string, maxChars: number): string {
  const chars = Array.from(raw);
  if (chars.length <= maxChars) return raw;
  const budget = Math.max(1, maxChars - 1);
  const sliced = chars.slice(0, budget).join("");
  const lastSpace = sliced.lastIndexOf(" ");
  const boundary = lastSpace >= Math.floor(budget * 0.55) ? sliced.slice(0, lastSpace) : sliced;
  return `${boundary.trimEnd()}…`;
}

function matchLinkSchemeLength(raw: string, start: number): number {
  if (raw.startsWith("https://", start)) return 8;
  if (raw.startsWith("http://", start)) return 7;
  if (raw.startsWith("mailto:", start)) return 7;
  return 0;
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || code === 160;
}

function stripMarkdownLinks(raw: string): string {
  let out = "";
  let cursor = 0;
  while (cursor < raw.length) {
    const close = raw.indexOf("](", cursor);
    if (close === -1) {
      out += raw.slice(cursor);
      break;
    }
    let open = -1;
    for (let i = close - 1; i >= cursor; i -= 1) {
      const ch = raw.charCodeAt(i);
      if (ch === 93 || ch === 10 || ch === 13) break;
      if (ch === 91) open = i;
    }
    const urlStart = close + 2;
    const schemeLen = open !== -1 && open + 1 < close ? matchLinkSchemeLength(raw, urlStart) : 0;
    if (schemeLen === 0) {
      out += raw.slice(cursor, urlStart);
      cursor = urlStart;
      continue;
    }
    let p = urlStart + schemeLen;
    let foundClose = false;
    while (p < raw.length) {
      const code = raw.charCodeAt(p);
      if (code === 41) {
        foundClose = true;
        break;
      }
      if (isWhitespaceCode(code)) break;
      p += 1;
    }
    if (foundClose && p > urlStart + schemeLen) {
      out += raw.slice(cursor, open) + raw.slice(open + 1, close);
      cursor = p + 1;
    } else if (p >= raw.length) {
      out += raw.slice(cursor);
      break;
    } else {
      out += raw.slice(cursor, p + 1);
      cursor = p + 1;
    }
  }
  return out;
}

export function formatLiveStatusRowCopy(input: {
  kind: LiveStatusProgressKind;
  botNames: readonly string[];
  note?: string | null;
  activeSessions?: number;
}): { title: string; subtitle: string } {
  const uniqueBots: string[] = [];
  const seen = new Set<string>();
  for (const rawName of input.botNames) {
    const clean = sanitizeLiveStatusText(rawName, LIVE_STATUS_MAX_BOT_NAME_CHARS);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueBots.push(clean);
  }
  const title = uniqueBots.length === 0
    ? "Alook"
    : uniqueBots.length === 1
      ? uniqueBots[0]!
      : sanitizeLiveStatusText(`${uniqueBots[0]!} +${uniqueBots.length - 1}`, LIVE_STATUS_MAX_TITLE_CHARS);

  if (input.kind === "live_bot" && typeof input.activeSessions === "number" && input.activeSessions > 1) {
    return { title, subtitle: `${Math.floor(input.activeSessions)} active` };
  }

  const rawNote = typeof input.note === "string"
    ? stripMarkdownLinks(input.note)
        .replace(URL_RE, "")
        .replace(INLINE_MARKDOWN_RE, " ")
    : "";
  const sanitizedNote = sanitizeLiveStatusText(rawNote, LIVE_STATUS_MAX_SUBTITLE_CHARS * 2);
  const usableNote = sanitizedNote && !WAITING_ON_YOU_FILLER_RE.test(sanitizedNote)
    ? clipLiveStatusClause(sanitizedNote, LIVE_STATUS_MAX_SUBTITLE_CHARS)
    : "";

  return {
    title,
    subtitle: usableNote || PROGRESS_FALLBACK_LABELS[input.kind],
  };
}

export function isValidLiveStatusDeepLink(path: string): boolean {
  if (typeof path !== "string" || path.length === 0 || path.length > 300 || path.includes("..")) {
    return false;
  }
  return CANONICAL_DEEP_LINK_RE.test(path) || parseOpenPanelDeepLink(path) !== null;
}

/**
 * Only canonical user-scoped avatar paths are allowed so Hide My Bots never
 * leaks bot-specific `/api/community/bots/...` paths or external URLs.
 */
export function isValidLiveStatusAvatarUrl(url: string): boolean {
  return typeof url === "string"
    && url.length > 0
    && url.length <= 180
    && !url.includes("..")
    && CANONICAL_AVATAR_URL_RE.test(url);
}

/**
 * Centralized auto-dismiss predicate so phase policy stays in one place.
 * Hold tasks are intentionally excluded from keeping live surfaces pinned.
 */
export function resolveLiveStatusPhase(input: LiveStatusPhaseInput): LiveStatusPhase {
  const liveCount = clampNonNegativeInt(input.liveCount);
  const tasksCount = clampNonNegativeInt(input.tasksCount);
  const needsYouCount = clampNonNegativeInt(input.needsYouCount);
  return liveCount === 0 && tasksCount === 0 && needsYouCount === 0 ? "ended" : "active";
}

export function resolveLiveStatusTasksGlyphState(
  input: LiveStatusTasksGlyphInput,
): LiveStatusTasksGlyphState {
  if (clampNonNegativeInt(input.blockedByYouCount) > 0) return "blocked_by_you";
  if (clampNonNegativeInt(input.runningCount) > 0) return "running";
  if (clampNonNegativeInt(input.blockedOtherCount) > 0) return "blocked";
  return "idle";
}

function normalizeLiveBot(bot: LiveStatusBotV1): LiveStatusBotV1 | null {
  if (typeof bot.id !== "string" || !SAFE_ID_RE.test(bot.id)) return null;
  const name = sanitizeLiveStatusText(bot.name, LIVE_STATUS_MAX_BOT_NAME_CHARS);
  if (!name) return null;
  if (typeof bot.avatarUrl === "string" && isValidLiveStatusAvatarUrl(bot.avatarUrl)) {
    return { id: bot.id, name, avatarUrl: bot.avatarUrl };
  }
  return { id: bot.id, name };
}

function normalizeRow(row: LiveStatusRowV1, fallbackUpdatedAtMs: number): LiveStatusRowV1 | null {
  if (!VALID_ROW_KINDS.has(row.kind) || !VALID_ROW_ACCENTS.has(row.accent)) return null;
  if (!isValidLiveStatusDeepLink(row.deepLink)) return null;
  const title = sanitizeLiveStatusText(row.title, LIVE_STATUS_MAX_TITLE_CHARS);
  if (!title) return null;
  const subtitle = sanitizeLiveStatusText(row.subtitle, LIVE_STATUS_MAX_SUBTITLE_CHARS);
  const updatedAtMs = isPositiveSafeInt(row.updatedAtMs) ? row.updatedAtMs : fallbackUpdatedAtMs;
  return {
    kind: row.kind,
    title,
    subtitle,
    deepLink: row.deepLink,
    accent: row.accent,
    updatedAtMs,
  };
}

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function buildLiveStatusSnapshot(input: BuildLiveStatusSnapshotInput): LiveStatusSnapshotV1 {
  const revision = isPositiveSafeInt(input.revision) ? input.revision : 1;
  const updatedAtMs = isPositiveSafeInt(input.updatedAtMs) ? input.updatedAtMs : 1;
  const liveCount = clampNonNegativeInt(input.liveCount);
  const needsYouCount = clampNonNegativeInt(input.needsYouCount);
  const activeTasksCount = clampNonNegativeInt(input.activeTasksCount);
  const blockedOtherCount = clampNonNegativeInt(input.blockedOtherCount ?? 0);
  // Hold tasks are excluded from tasksCount and auto-dismiss phase by spec.
  const tasksCount = clampNonNegativeInt(activeTasksCount + needsYouCount);
  const phase = resolveLiveStatusPhase({ liveCount, tasksCount, needsYouCount });
  const runningCount = Math.max(0, activeTasksCount - blockedOtherCount);
  const tasksGlyphState = phase === "ended"
    ? "idle"
    : resolveLiveStatusTasksGlyphState({
        blockedByYouCount: needsYouCount,
        runningCount,
        blockedOtherCount,
      });

  const liveBots: LiveStatusBotV1[] = [];
  if (phase === "active" && liveCount > 0 && input.liveBots) {
    const seenBotIds = new Set<string>();
    const maxBots = Math.min(LIVE_STATUS_MAX_LIVE_BOTS, liveCount);
    for (const rawBot of input.liveBots) {
      if (liveBots.length >= maxBots) break;
      const normalized = normalizeLiveBot(rawBot);
      if (!normalized || seenBotIds.has(normalized.id)) continue;
      seenBotIds.add(normalized.id);
      liveBots.push(normalized);
    }
  }

  // Zero mixed rows invariant:
  // - When tasksCount > 0 || needsYouCount > 0, items contains ONLY task rows
  //   (needs_you pinned top, then task).
  // - Only when liveCount > 0 && tasksCount === 0 && needsYouCount === 0,
  //   items contains live_bot rows so the expanded card is never empty.
  const normalizedItems: LiveStatusRowV1[] = [];
  if (phase === "active" && input.items) {
    const hasTasks = tasksCount > 0 || needsYouCount > 0;
    if (hasTasks) {
      const needsYouRows: LiveStatusRowV1[] = [];
      const taskRows: LiveStatusRowV1[] = [];
      for (const raw of input.items) {
        const item = normalizeRow(raw, updatedAtMs);
        if (!item) continue;
        if (item.kind === "needs_you") {
          needsYouRows.push(item);
        } else if (item.kind === "task") {
          taskRows.push(item);
        }
      }
      normalizedItems.push(...needsYouRows, ...taskRows);
      normalizedItems.splice(LIVE_STATUS_MAX_ITEMS);
    } else if (liveCount > 0) {
      for (const raw of input.items) {
        if (normalizedItems.length >= LIVE_STATUS_MAX_ITEMS) break;
        const item = normalizeRow(raw, updatedAtMs);
        if (item && item.kind === "live_bot") normalizedItems.push(item);
      }
    }
  }

  const snapshot: LiveStatusSnapshotV1 = {
    version: LIVE_STATUS_SCHEMA_VERSION,
    revision,
    updatedAtMs,
    liveCount,
    tasksCount,
    needsYouCount,
    tasksGlyphState,
    phase,
    liveBots,
    items: normalizedItems,
  };

  while (
    utf8ByteLength(serializeLiveStatusSnapshot(snapshot)) > LIVE_STATUS_MAX_BYTES
    && snapshot.items.length > 0
  ) {
    snapshot.items = snapshot.items.slice(0, snapshot.items.length - 1);
  }
  if (utf8ByteLength(serializeLiveStatusSnapshot(snapshot)) > LIVE_STATUS_MAX_BYTES) {
    snapshot.liveBots = snapshot.liveBots.map(({ id, name }) => ({ id, name }));
  }
  while (
    utf8ByteLength(serializeLiveStatusSnapshot(snapshot)) > LIVE_STATUS_MAX_BYTES
    && snapshot.liveBots.length > 0
  ) {
    snapshot.liveBots = snapshot.liveBots.slice(0, snapshot.liveBots.length - 1);
  }
  return snapshot;
}

export function serializeLiveStatusSnapshot(snapshot: LiveStatusSnapshotV1): string {
  return JSON.stringify({
    version: snapshot.version,
    revision: snapshot.revision,
    updatedAtMs: snapshot.updatedAtMs,
    liveCount: snapshot.liveCount,
    tasksCount: snapshot.tasksCount,
    needsYouCount: snapshot.needsYouCount,
    tasksGlyphState: snapshot.tasksGlyphState,
    phase: snapshot.phase,
    liveBots: snapshot.liveBots.map((bot) => (
      bot.avatarUrl !== undefined
        ? { id: bot.id, name: bot.name, avatarUrl: bot.avatarUrl }
        : { id: bot.id, name: bot.name }
    )),
    items: snapshot.items.map((item) => ({
      kind: item.kind,
      title: item.title,
      subtitle: item.subtitle,
      deepLink: item.deepLink,
      accent: item.accent,
      updatedAtMs: item.updatedAtMs,
    })),
  });
}

function parseLiveBot(raw: unknown): LiveStatusBotV1 | null {
  if (!isRecord(raw)) return null;
  const hasAvatar = Object.prototype.hasOwnProperty.call(raw, "avatarUrl");
  const expectedKeys = hasAvatar ? ["id", "name", "avatarUrl"] : ["id", "name"];
  if (!hasExactKeys(raw, expectedKeys)) return null;
  if (typeof raw.id !== "string" || !SAFE_ID_RE.test(raw.id) || typeof raw.name !== "string") {
    return null;
  }
  const nameChars = Array.from(raw.name);
  if (
    nameChars.length === 0
    || nameChars.length > LIVE_STATUS_MAX_BOT_NAME_CHARS
    || HAS_CONTROL_AND_BIDI_RE.test(raw.name)
    || HAS_DISCRIMINATOR_RE.test(raw.name)
  ) {
    return null;
  }
  if (hasAvatar) {
    if (typeof raw.avatarUrl !== "string" || !isValidLiveStatusAvatarUrl(raw.avatarUrl)) {
      return null;
    }
    return { id: raw.id, name: raw.name, avatarUrl: raw.avatarUrl };
  }
  return { id: raw.id, name: raw.name };
}

function parseRow(raw: unknown): LiveStatusRowV1 | null {
  if (!isRecord(raw) || !hasExactKeys(raw, ["kind", "title", "subtitle", "deepLink", "accent", "updatedAtMs"])) {
    return null;
  }
  if (
    typeof raw.kind !== "string"
    || !VALID_ROW_KINDS.has(raw.kind as LiveStatusRowKind)
    || typeof raw.accent !== "string"
    || !VALID_ROW_ACCENTS.has(raw.accent as LiveStatusRowAccent)
    || typeof raw.title !== "string"
    || typeof raw.subtitle !== "string"
    || typeof raw.deepLink !== "string"
    || !isPositiveSafeInt(raw.updatedAtMs)
    || !isValidLiveStatusDeepLink(raw.deepLink)
  ) {
    return null;
  }
  const titleChars = Array.from(raw.title);
  const subtitleChars = Array.from(raw.subtitle);
  if (
    titleChars.length === 0
    || titleChars.length > LIVE_STATUS_MAX_TITLE_CHARS
    || subtitleChars.length > LIVE_STATUS_MAX_SUBTITLE_CHARS
    || HAS_CONTROL_AND_BIDI_RE.test(raw.title)
    || HAS_CONTROL_AND_BIDI_RE.test(raw.subtitle)
    || HAS_DISCRIMINATOR_RE.test(raw.title)
    || HAS_DISCRIMINATOR_RE.test(raw.subtitle)
  ) {
    return null;
  }
  return {
    kind: raw.kind as LiveStatusRowKind,
    title: raw.title,
    subtitle: raw.subtitle,
    deepLink: raw.deepLink,
    accent: raw.accent as LiveStatusRowAccent,
    updatedAtMs: raw.updatedAtMs,
  };
}

export function parseLiveStatusSnapshot(input: string | unknown): LiveStatusSnapshotV1 | null {
  let value: unknown = input;
  if (typeof input === "string") {
    if (utf8ByteLength(input) > LIVE_STATUS_MAX_BYTES) return null;
    try {
      value = JSON.parse(input);
    } catch {
      return null;
    }
  }
  if (
    !isRecord(value)
    || !hasExactKeys(value, [
      "version",
      "revision",
      "updatedAtMs",
      "liveCount",
      "tasksCount",
      "needsYouCount",
      "tasksGlyphState",
      "phase",
      "liveBots",
      "items",
    ])
  ) {
    return null;
  }
  if (
    value.version !== LIVE_STATUS_SCHEMA_VERSION
    || !isPositiveSafeInt(value.revision)
    || !isPositiveSafeInt(value.updatedAtMs)
    || !isNonNegativeSafeInt(value.liveCount)
    || !isNonNegativeSafeInt(value.tasksCount)
    || !isNonNegativeSafeInt(value.needsYouCount)
    || value.needsYouCount > value.tasksCount
    || typeof value.tasksGlyphState !== "string"
    || !VALID_GLYPH_STATES.has(value.tasksGlyphState as LiveStatusTasksGlyphState)
    || typeof value.phase !== "string"
    || !VALID_PHASES.has(value.phase as LiveStatusPhase)
    || !Array.isArray(value.liveBots)
    || value.liveBots.length > LIVE_STATUS_MAX_LIVE_BOTS
    || value.liveBots.length > value.liveCount
    || !Array.isArray(value.items)
    || value.items.length > LIVE_STATUS_MAX_ITEMS
  ) {
    return null;
  }
  const expectedPhase = resolveLiveStatusPhase({
    liveCount: value.liveCount,
    tasksCount: value.tasksCount,
    needsYouCount: value.needsYouCount,
  });
  if (value.phase !== expectedPhase) return null;
  if (value.phase === "ended" && (value.items.length > 0 || value.liveBots.length > 0)) return null;

  const liveBots: LiveStatusBotV1[] = [];
  const seenBotIds = new Set<string>();
  for (const rawBot of value.liveBots) {
    const parsedBot = parseLiveBot(rawBot);
    if (!parsedBot || seenBotIds.has(parsedBot.id)) return null;
    seenBotIds.add(parsedBot.id);
    liveBots.push(parsedBot);
  }

  const hasTasks = value.tasksCount > 0 || value.needsYouCount > 0;
  let sawNonNeedsYouTask = false;
  const items: LiveStatusRowV1[] = [];
  for (const rawItem of value.items) {
    const parsed = parseRow(rawItem);
    if (!parsed) return null;
    if (hasTasks) {
      if (parsed.kind === "live_bot") return null;
      if (parsed.kind === "task") {
        sawNonNeedsYouTask = true;
      } else if (sawNonNeedsYouTask) {
        return null;
      }
    } else if (parsed.kind !== "live_bot") {
      return null;
    }
    items.push(parsed);
  }

  const snapshot: LiveStatusSnapshotV1 = {
    version: LIVE_STATUS_SCHEMA_VERSION,
    revision: value.revision,
    updatedAtMs: value.updatedAtMs,
    liveCount: value.liveCount,
    tasksCount: value.tasksCount,
    needsYouCount: value.needsYouCount,
    tasksGlyphState: value.tasksGlyphState as LiveStatusTasksGlyphState,
    phase: value.phase as LiveStatusPhase,
    liveBots,
    items,
  };
  if (utf8ByteLength(serializeLiveStatusSnapshot(snapshot)) > LIVE_STATUS_MAX_BYTES) {
    return null;
  }
  return snapshot;
}

/**
 * Deterministic semantic content hash (ignores volatile revision/updatedAtMs)
 * for coalescing identical live-status projections before APNs/FCM fan-out.
 */
export function hashLiveStatusSnapshot(snapshot: LiveStatusSnapshotV1): string {
  const canonical = JSON.stringify([
    snapshot.version,
    snapshot.phase,
    snapshot.liveCount,
    snapshot.tasksCount,
    snapshot.needsYouCount,
    snapshot.tasksGlyphState,
    snapshot.liveBots.map((bot) => [bot.id, bot.name, bot.avatarUrl ?? ""]),
    snapshot.items.map((item) => [item.kind, item.title, item.subtitle, item.deepLink, item.accent]),
  ]);
  const bytes = textEncoder.encode(canonical);
  // Dual 32-bit FNV-1a (64-bit hex digest) — synchronous, zero Node/WebCrypto deps.
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (b ^ ((i * 31) & 0xff));
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}
