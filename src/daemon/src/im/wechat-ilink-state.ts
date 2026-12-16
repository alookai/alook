import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_ILINK_BASE_URL,
  MAX_LOCAL_REPLY_REFS,
  MESSAGE_DEDUP_TTL_MS,
  type WeChatStoredState,
} from "./wechat-ilink-types.js";
import { sanitizeSegment, sanitizeWeChatBaseUrl } from "./wechat-ilink-protocol.js";

export function wechatStateDirPath(stateRootDir: string, botId: string): string {
  return join(stateRootDir, sanitizeSegment(botId), "im");
}

export function wechatStateFilePath(stateRootDir: string, botId: string, triggerId: string): string {
  return join(wechatStateDirPath(stateRootDir, botId), `wechat-${sanitizeSegment(triggerId)}.json`);
}

export function wechatMediaDirPath(stateRootDir: string, botId: string, triggerId: string): string {
  return join(
    stateRootDir,
    sanitizeSegment(botId),
    "im",
    "media",
    sanitizeSegment(triggerId),
  );
}

function emptyWeChatState(): WeChatStoredState {
  return {
    version: 1,
    accountId: null,
    ownerUserId: null,
    token: null,
    baseUrl: DEFAULT_ILINK_BASE_URL,
    cursor: "",
    replyRefs: {},
  };
}

export function loadWeChatState(stateFile: string): WeChatStoredState {
  if (!existsSync(stateFile)) {
    return emptyWeChatState();
  }
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Partial<WeChatStoredState>;
    return {
      version: 1,
      accountId: typeof parsed.accountId === "string" ? parsed.accountId : null,
      ownerUserId: typeof parsed.ownerUserId === "string" ? parsed.ownerUserId : null,
      token: typeof parsed.token === "string" ? parsed.token : null,
      baseUrl: typeof parsed.baseUrl === "string"
        ? (sanitizeWeChatBaseUrl(parsed.baseUrl) ?? DEFAULT_ILINK_BASE_URL)
        : DEFAULT_ILINK_BASE_URL,
      cursor: typeof parsed.cursor === "string" ? parsed.cursor : "",
      replyRefs: parsed.replyRefs && typeof parsed.replyRefs === "object" ? parsed.replyRefs : {},
    };
  } catch {
    return emptyWeChatState();
  }
}

export function saveWeChatState(stateFile: string, stateDir: string, state: WeChatStoredState): void {
  const tmp = join(stateDir, `.wechat-${randomUUID()}.tmp`);
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(stateDir, 0o700);
    // Bound replyRefs to MAX_LOCAL_REPLY_REFS newest entries.
    const entries = Object.entries(state.replyRefs);
    if (entries.length > MAX_LOCAL_REPLY_REFS) {
      entries.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
      state.replyRefs = Object.fromEntries(entries.slice(0, MAX_LOCAL_REPLY_REFS));
    }
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    renameSync(tmp, stateFile);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function deleteWeChatLocalState(stateFile: string, mediaDir: string): void {
  try {
    rmSync(stateFile, { force: true });
    rmSync(mediaDir, { recursive: true, force: true });
  } catch {
    // Best-effort local cleanup.
  }
}

export class WeChatMessageDedup {
  private readonly seenDedupKeys = new Map<string, number>();

  isDuplicate(key: string): boolean {
    const now = Date.now();
    const seenAt = this.seenDedupKeys.get(key);
    return seenAt !== undefined && now - seenAt < MESSAGE_DEDUP_TTL_MS;
  }

  markSeen(keys: readonly string[]): void {
    const now = Date.now();
    for (const key of keys) {
      if (key) this.seenDedupKeys.set(key, now);
    }
    if (this.seenDedupKeys.size > 1_000) {
      for (const [k, ts] of this.seenDedupKeys) {
        if (now - ts >= MESSAGE_DEDUP_TTL_MS) this.seenDedupKeys.delete(k);
      }
    }
  }
}
