import * as fs from "node:fs";
import * as path from "node:path";
import { PRESERVED_SPAWN_ERROR_CODES } from "@alook/agent-driver";
import {
  ANALYTICS_MAX_BATCH_EVENTS,
  ANALYTICS_PUBLIC_MAX_VALUE,
  isPrivacyOptOutExempt,
  normalizeAnalyticsPlatform,
  parseAnalyticsEvent,
  type AnalyticsEventInput,
  type AnalyticsPlatform,
} from "@alook/shared/analytics";
import { ensurePrivateDir, readPrivateRegularFile, writePrivateJsonAtomic } from "../cli/private-json-file.js";
import type { WsControlTelemetryEvent } from "../server/ws-control-channel-types.js";
import { sanitizeAnalyticsSlug, type DaemonOpEvent } from "./op-telemetry-buffer.js";

const NATIVE_ANALYTICS_TIMEOUT_MS = 3_000;
const PENDING_CRASH_FILENAME = "pending-crash.json";
const PENDING_CRASH_MAX_BYTES = 4_096;
const PENDING_CRASH_MAX_ATTEMPTS = 3;
export const DEFAULT_ANALYTICS_SERVER_URL = "https://alook.ai";
export const PENDING_CRASH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function resolveAnalyticsServerUrl(opts: {
  serverUrl?: string;
  wsUrl?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = opts.env ?? process.env;
  const explicitUrl = (opts.serverUrl || env.ALOOK_SERVER_URL || "").trim();
  if (explicitUrl) return explicitUrl;
  const hasCustomWs = Boolean((opts.wsUrl || env.ALOOK_SERVER_WS_URL || "").trim());
  return hasCustomWs ? "" : DEFAULT_ANALYTICS_SERVER_URL;
}

const NATIVE_DAEMON_PLATFORMS = new Set<AnalyticsPlatform>(["macos", "windows", "linux"]);
const LOCAL_HTTP_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
const BOOT_STAGES = ["start", "lock", "activate", "spawn", "runner", "runtime"] as const;
const BOOT_CODES = [
  "lock_busy", "lock_timeout", "activation_timeout", "activation_http_4xx", "activation_http_5xx",
  "activation_error", "receipt_timeout", "spawn_failed", "init_failed",
  "uncaught_exception", "unhandled_rejection",
] as const;
const BOOT_STAGE_SET = new Set<string>(BOOT_STAGES);
const BOOT_CODE_SET = new Set<string>(BOOT_CODES);

export type DaemonBootOrCrashStage = (typeof BOOT_STAGES)[number];
export type DaemonBootOrCrashCode = (typeof BOOT_CODES)[number];
export type WsSocketErrorCode =
  | "dns_not_found" | "dns_temp_fail" | "tls_cert_error" | "conn_refused"
  | "conn_reset" | "conn_timeout" | "proxy_error" | "socket_error";
export type WsUpgradeErrorCode = "http_401" | "http_403" | "http_429" | "http_5xx" | "http_other";
export type ImErrorCode =
  | "auth_failed" | "tls_error" | "network_error" | "proxy_error" | "rate_limited"
  | "label_not_found" | "smtp_rejected" | "imap_error" | "http_4xx" | "http_5xx" | "api_error";

interface PendingCrashMarker {
  schemaVersion: 1;
  name: "daemon.boot" | "daemon.crash";
  stage: DaemonBootOrCrashStage;
  errorCode: DaemonBootOrCrashCode;
  occurredAtMs: number;
  attempts?: number;
}

export interface SendDaemonNativeAnalyticsOptions {
  serverUrl: string;
  events: readonly DaemonOpEvent[];
  appVersion?: string;
  platform?: NodeJS.Platform | string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function bootCrashEvent(
  name: "daemon.boot" | "daemon.crash",
  stage: DaemonBootOrCrashStage,
  errorCode: DaemonBootOrCrashCode,
): DaemonOpEvent {
  return { kind: "lifecycle", name, surface: "daemon_cli", target: stage, outcome: "error", errorCode };
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

export async function sendDaemonNativeAnalytics(opts: SendDaemonNativeAnalyticsOptions): Promise<boolean> {
  try {
    const trimmedUrl = trimTrailingSlashes(opts.serverUrl.trim());
    if (!/^https?:\/\//i.test(trimmedUrl)) return false;
    if (process.env.NODE_ENV === "test" && !opts.fetchImpl && !LOCAL_HTTP_URL_RE.test(trimmedUrl)) return false;
    const normPlat = normalizeAnalyticsPlatform(opts.platform ?? process.platform, "linux");
    const platform = NATIVE_DAEMON_PLATFORMS.has(normPlat) ? normPlat : "linux";
    const events: AnalyticsEventInput[] = [];
    for (const ev of opts.events) {
      if (events.length >= ANALYTICS_MAX_BATCH_EVENTS) break;
      const p = parseAnalyticsEvent({
        ...ev, clientType: "daemon", platform, ...(opts.appVersion ? { appVersion: opts.appVersion } : {}),
      });
      if (!p || !isPrivacyOptOutExempt(p.kind) || !Number.isInteger(p.value) || p.value > ANALYTICS_PUBLIC_MAX_VALUE) {
        continue;
      }
      events.push({
        kind: p.kind, name: p.name, clientType: "daemon", platform: p.platform,
        ...(p.appVersion ? { appVersion: p.appVersion } : {}),
        ...(p.surface ? { surface: p.surface } : {}),
        ...(p.target ? { target: p.target } : {}),
        ...(p.outcome ? { outcome: p.outcome } : {}),
        ...(p.errorCode ? { errorCode: p.errorCode } : {}),
        ...(p.endReason ? { endReason: p.endReason } : {}),
        ...(p.durationMs > 0 ? { durationMs: p.durationMs } : {}),
        ...(p.value !== 1 ? { value: p.value } : {}),
      });
    }
    if (events.length === 0) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, opts.timeoutMs ?? NATIVE_ANALYTICS_TIMEOUT_MS));
    timer.unref?.();
    try {
      const res = await (opts.fetchImpl ?? fetch)(`${trimmedUrl}/api/analytics/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-client": "native" },
        body: JSON.stringify({ events }),
        signal: controller.signal,
      });
      const ok = res.ok;
      void res.body?.cancel?.().catch(() => {});
      return ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

export const pendingCrashMarkerPath = (baseDir: string): string => path.join(baseDir, PENDING_CRASH_FILENAME);
const unlinkQuiet = (target: string): void => { try { fs.unlinkSync(target); } catch {} };

export function writePendingCrashMarker(
  baseDir: string,
  input: {
    name: "daemon.boot" | "daemon.crash";
    stage: DaemonBootOrCrashStage;
    errorCode: DaemonBootOrCrashCode;
    occurredAtMs?: number;
    attempts?: number;
  },
): boolean {
  if ((input.name !== "daemon.boot" && input.name !== "daemon.crash")
    || !BOOT_STAGE_SET.has(input.stage) || !BOOT_CODE_SET.has(input.errorCode)) {
    return false;
  }
  const target = pendingCrashMarkerPath(baseDir);
  try {
    ensurePrivateDir(baseDir);
    try {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile()) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    writePrivateJsonAtomic(target, {
      schemaVersion: 1,
      name: input.name,
      stage: input.stage,
      errorCode: input.errorCode,
      occurredAtMs: input.occurredAtMs ?? Date.now(),
      ...(typeof input.attempts === "number" && input.attempts > 0 ? { attempts: input.attempts } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

function peekPendingCrashMarker(baseDir: string, nowMs = Date.now()): PendingCrashMarker | null {
  const target = pendingCrashMarkerPath(baseDir);
  const res = readPrivateRegularFile(target, PENDING_CRASH_MAX_BYTES);
  if (!res.ok) {
    if (res.reason === "too_large") unlinkQuiet(target);
    return null;
  }
  try {
    const p = JSON.parse(res.text) as Partial<PendingCrashMarker>;
    const attempts = typeof p.attempts === "number" && Number.isInteger(p.attempts) && p.attempts >= 0
      ? p.attempts : 0;
    if (
      p.schemaVersion !== 1 || (p.name !== "daemon.boot" && p.name !== "daemon.crash")
      || typeof p.stage !== "string" || !BOOT_STAGE_SET.has(p.stage)
      || typeof p.errorCode !== "string" || !BOOT_CODE_SET.has(p.errorCode)
      || typeof p.occurredAtMs !== "number" || !Number.isFinite(p.occurredAtMs)
      || nowMs - p.occurredAtMs > PENDING_CRASH_MAX_AGE_MS || p.occurredAtMs - nowMs > 60_000
      || attempts >= PENDING_CRASH_MAX_ATTEMPTS
    ) {
      unlinkQuiet(target);
      return null;
    }
    return {
      schemaVersion: 1, name: p.name, stage: p.stage as DaemonBootOrCrashStage,
      errorCode: p.errorCode as DaemonBootOrCrashCode, occurredAtMs: p.occurredAtMs, attempts,
    };
  } catch {
    unlinkQuiet(target);
    return null;
  }
}

export async function reportBootOrCrashFailure(opts: {
  baseDir: string; serverUrl: string; appVersion?: string;
  name: "daemon.boot" | "daemon.crash"; stage: DaemonBootOrCrashStage; errorCode: DaemonBootOrCrashCode;
  fetchImpl?: typeof fetch; timeoutMs?: number;
}): Promise<boolean> {
  if (!/^https?:\/\//i.test(opts.serverUrl.trim())) return false;
  writePendingCrashMarker(opts.baseDir, { name: opts.name, stage: opts.stage, errorCode: opts.errorCode });
  const sent = await sendDaemonNativeAnalytics({
    serverUrl: opts.serverUrl, appVersion: opts.appVersion,
    events: [bootCrashEvent(opts.name, opts.stage, opts.errorCode)],
    fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs,
  });
  if (sent) unlinkQuiet(pendingCrashMarkerPath(opts.baseDir));
  return sent;
}

export async function flushPendingCrashMarker(opts: {
  baseDir: string; serverUrl: string; appVersion?: string;
  fetchImpl?: typeof fetch; timeoutMs?: number; nowMs?: number;
}): Promise<boolean> {
  if (!/^https?:\/\//i.test(opts.serverUrl.trim())) return false;
  const marker = peekPendingCrashMarker(opts.baseDir, opts.nowMs);
  if (!marker) return false;
  const sent = await sendDaemonNativeAnalytics({
    serverUrl: opts.serverUrl, appVersion: opts.appVersion,
    events: [bootCrashEvent(marker.name, marker.stage, marker.errorCode)],
    fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs,
  });
  const target = pendingCrashMarkerPath(opts.baseDir);
  const current = peekPendingCrashMarker(opts.baseDir, opts.nowMs);
  const sameMarker = Boolean(
    current && current.occurredAtMs === marker.occurredAtMs && current.errorCode === marker.errorCode,
  );
  if (sent) {
    if (sameMarker) unlinkQuiet(target);
    return true;
  }
  if (sameMarker) {
    const nextAttempts = (marker.attempts ?? 0) + 1;
    if (nextAttempts >= PENDING_CRASH_MAX_ATTEMPTS) unlinkQuiet(target);
    else writePendingCrashMarker(opts.baseDir, { ...marker, attempts: nextAttempts });
  }
  return false;
}

const SPAWN_FAILURE_MSG_RE = new RegExp(
  [
    "failed to spawn daemon child", "daemon child exited before ready",
    "daemon child has no ipc", "invalid start receipt", "invalid prepared acknowledgment",
  ].join("|"),
  "i",
);
const TLS_ERR_CODE_RE = new RegExp(
  "^(?:CERT_|ERR_TLS_|UNABLE_TO_VERIFY_|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|HOSTNAME_MISMATCH)",
  "i",
);
const NETWORK_ERRNOS = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH"]);
const TIMEOUT_ERRNOS = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT", "ABORT_ERR"]);

function extractErrorFields(error: unknown) {
  const rec = error && typeof error === "object" ? error as Record<string, unknown> : null;
  const code = typeof rec?.code === "string" ? rec.code : "";
  const msg = error instanceof Error ? error.message : String(error ?? "");
  const name = error instanceof Error ? error.name : "";
  return { rec, code, upper: code.toUpperCase(), name, msg, lower: msg.toLowerCase() };
}

const isTlsErr = (upper: string, lower: string) => TLS_ERR_CODE_RE.test(upper) || /certificate|tls|ssl/.test(lower);
const isTimeoutErr = (upper: string, name: string) => TIMEOUT_ERRNOS.has(upper) || name === "TimeoutError";

export function classifyDaemonStartError(error: unknown): {
  stage: DaemonBootOrCrashStage; errorCode: DaemonBootOrCrashCode;
} {
  const { rec, code, name, msg } = extractErrorFields(error);
  const statusCode = typeof rec?.statusCode === "number" ? rec.statusCode : undefined;
  if (name === "PairingActivationError") {
    if (rec?.timedOut === true || /timed out/i.test(msg)) return { stage: "activate", errorCode: "activation_timeout" };
    if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
      return { stage: "activate", errorCode: "activation_http_4xx" };
    }
    if (statusCode !== undefined && statusCode >= 500) return { stage: "activate", errorCode: "activation_http_5xx" };
    return { stage: "activate", errorCode: "activation_error" };
  }
  if (/daemon start timed out/i.test(msg)) return { stage: "spawn", errorCode: "receipt_timeout" };
  if (SPAWN_FAILURE_MSG_RE.test(msg)) return { stage: "spawn", errorCode: "spawn_failed" };
  if (/lock.*timed?\s*out/i.test(msg)) return { stage: "lock", errorCode: "lock_timeout" };
  if (code === "EEXIST" || /\bin progress\b|already running|replacement.*lock/i.test(msg)) {
    return { stage: "lock", errorCode: "lock_busy" };
  }
  return { stage: "start", errorCode: "init_failed" };
}

export function classifyWsSocketError(error: unknown): WsSocketErrorCode {
  const { upper, name, lower } = extractErrorFields(error);
  if (upper === "ENOTFOUND") return "dns_not_found";
  if (upper === "EAI_AGAIN" || upper === "EAI_FAIL" || upper === "EAI_NODATA") return "dns_temp_fail";
  if (isTlsErr(upper, lower)) return "tls_cert_error";
  if (upper === "ECONNREFUSED") return "conn_refused";
  if (upper === "ECONNRESET" || upper === "EPIPE" || upper === "ERR_SOCKET_CLOSED") return "conn_reset";
  if (isTimeoutErr(upper, name)) return "conn_timeout";
  if (upper.startsWith("ERR_PROXY") || /proxy|tunneling socket/.test(lower)) return "proxy_error";
  return "socket_error";
}

export function classifyWsUpgradeStatus(statusCode: number | undefined): WsUpgradeErrorCode {
  if (statusCode === 401) return "http_401";
  if (statusCode === 403) return "http_403";
  if (statusCode === 429) return "http_429";
  if (typeof statusCode === "number" && statusCode >= 500 && statusCode <= 599) return "http_5xx";
  return "http_other";
}

export function classifyImError(
  error: unknown,
  opts?: { httpStatus?: number; protocol?: "imap" | "smtp" | "http" },
): { outcome: "error" | "timeout"; errorCode: ImErrorCode } {
  const { code, upper, name, lower } = extractErrorFields(error);
  if (code === "rate_limited") return { outcome: "error", errorCode: "rate_limited" };
  if (code === "label_not_found") return { outcome: "error", errorCode: "label_not_found" };
  const s = opts?.httpStatus;
  if (typeof s === "number" && s >= 400) {
    const errorCode: ImErrorCode = s === 401 || s === 403
      ? "auth_failed" : s === 429 ? "rate_limited" : s >= 500 ? "http_5xx" : "http_4xx";
    return { outcome: "error", errorCode };
  }
  if (code === "invalid_credentials" || code === "session_expired" || code === "token_expired") {
    return { outcome: "error", errorCode: "auth_failed" };
  }
  if (code === "proxy_error") return { outcome: "error", errorCode: "proxy_error" };
  if (/535|authenticationfailed|invalid credentials/.test(lower)) {
    return { outcome: "error", errorCode: "auth_failed" };
  }
  if (code === "timeout" || isTimeoutErr(upper, name) || name === "AbortError" || /timeout|timed out/.test(lower)) {
    return { outcome: "timeout", errorCode: lower.includes("proxy") ? "proxy_error" : "network_error" };
  }
  if (isTlsErr(upper, lower)) return { outcome: "error", errorCode: "tls_error" };
  if (/rate limit|too many requests|429/.test(lower)) return { outcome: "error", errorCode: "rate_limited" };
  if (NETWORK_ERRNOS.has(upper) || /fetch failed|network/.test(lower)) {
    return { outcome: "error", errorCode: "network_error" };
  }
  const fallback: ImErrorCode = opts?.protocol === "smtp"
    ? "smtp_rejected" : opts?.protocol === "imap" ? "imap_error" : "network_error";
  return { outcome: "error", errorCode: fallback };
}

export function sanitizeExitErrorCode(
  exitSignal: string | null | undefined,
  exitCode: number | null | undefined,
): string {
  if (typeof exitSignal === "string" && exitSignal.trim().length > 0) {
    return sanitizeAnalyticsSlug(`signal_${exitSignal.trim().toLowerCase()}`) ?? "abnormal_exit";
  }
  if (typeof exitCode === "number" && Number.isInteger(exitCode)) {
    const tag = exitCode < 0 || exitCode >= 0x8000_0000
      ? `exit_0x${(exitCode >>> 0).toString(16)}` : `exit_${exitCode}`;
    return sanitizeAnalyticsSlug(tag) ?? "abnormal_exit";
  }
  return "abnormal_exit";
}

const ALLOWED_CLONE_ERROR_CODES = new Set<string>([
  ...PRESERVED_SPAWN_ERROR_CODES,
  "failed_to_start", "runtime_not_available", "runtime_busy", "authentication_required",
  "incompatible_configuration", "reset_required", "unauthorized", "rate_limited",
  "usage_limit_exceeded", "quota_exhausted", "turn_failed", "stuck_turn",
  "session_closed", "abnormal_exit", "clone_spawn_failed", "errored",
]);
const CLONE_EXIT_OR_SPAWN_SLUG_RE = /^(?:signal_[a-z0-9_]+|exit_(?:\d+|0x[0-9a-f]+)|spawn\.[a-z_]+(?:\.[a-z0-9_]+)?)$/;
const CLONE_PROVIDER_CODE_RE = /^(?:claude|codex|agy|cursor|devin|grok|opencode|qoder)\.[a-z0-9_.-]+$/;

export function sanitizeCloneErrorCode(
  raw: unknown,
  fallback: "clone_spawn_failed" | "abnormal_exit" | "errored",
): string {
  const slug = typeof raw === "string" ? sanitizeAnalyticsSlug(raw) : undefined;
  const allowed = Boolean(
    slug
    && (ALLOWED_CLONE_ERROR_CODES.has(slug)
      || CLONE_EXIT_OR_SPAWN_SLUG_RE.test(slug)
      || CLONE_PROVIDER_CODE_RE.test(slug)),
  );
  return allowed ? slug! : fallback;
}

export class WsTelemetryTracker {
  private sawErrorThisSocket = false;
  private consecutivePreOpenFailures = 0;
  private preOpenFallbackSent = false;
  private readonly seenEpisodeErrors = new Set<string>();

  resetEpisode(): void {
    this.sawErrorThisSocket = false;
    this.consecutivePreOpenFailures = 0;
    this.preOpenFallbackSent = false;
    this.seenEpisodeErrors.clear();
  }

  private recordEpisodeFailure(
    kind: "connect_error" | "close", errorCode: string, hasOpenedOnce: boolean,
  ): WsControlTelemetryEvent | null {
    if (!hasOpenedOnce) this.consecutivePreOpenFailures += 1;
    const triggerFallback = !hasOpenedOnce && this.consecutivePreOpenFailures >= 3 && !this.preOpenFallbackSent;
    if (triggerFallback) this.preOpenFallbackSent = true;
    const alreadySeen = this.seenEpisodeErrors.has(errorCode);
    if (alreadySeen && !triggerFallback) return null;
    this.seenEpisodeErrors.add(errorCode);
    const nativeOnly = triggerFallback && alreadySeen ? { nativeOnly: true } : {};
    const failures = triggerFallback ? 3 : this.consecutivePreOpenFailures;
    return kind === "connect_error"
      ? { kind, errorCode, consecutivePreOpenFailures: failures, ...nativeOnly }
      : { kind, errorCode, ...(triggerFallback ? { consecutivePreOpenFailures: 3, ...nativeOnly } : {}) };
  }

  recordConnectError(errorCode: string, hasOpenedOnce: boolean): WsControlTelemetryEvent | null {
    this.sawErrorThisSocket = true;
    return this.recordEpisodeFailure("connect_error", errorCode, hasOpenedOnce);
  }

  recordClose(code: number | undefined, hasOpenedOnce: boolean): WsControlTelemetryEvent | null {
    const hadError = this.sawErrorThisSocket;
    this.sawErrorThisSocket = false;
    if (hadError) return null;
    const closeCode = typeof code === "number" && Number.isInteger(code) && code >= 1000 && code <= 4999
      ? `ws_close_${code}` : "ws_close_unknown";
    return this.recordEpisodeFailure("close", closeCode, hasOpenedOnce);
  }
}

export function recordWsControlTelemetryEvent(
  ev: WsControlTelemetryEvent,
  buffer: {
    record: (event: DaemonOpEvent) => void;
    increment: (key: string, base: Omit<DaemonOpEvent, "value">, delta?: number) => void;
  },
  nativeOpts?: { serverUrl?: string; appVersion?: string; fetchImpl?: typeof fetch },
): void {
  if (ev.kind === "reconnect") {
    buffer.record({
      kind: "lifecycle", name: "daemon.ws_reconnect", surface: "control_ws",
      target: "reconnect", outcome: "ok", durationMs: ev.durationMs, value: ev.attempt,
    });
    return;
  }
  if (ev.kind === "pong_timeout") {
    buffer.record({
      kind: "lifecycle", name: "daemon.ws_reconnect", surface: "control_ws",
      target: "heartbeat", outcome: "timeout", errorCode: "pong_timeout",
    });
    return;
  }
  const event: DaemonOpEvent = {
    kind: "lifecycle", name: "daemon.ws_reconnect", surface: "control_ws",
    target: ev.kind, outcome: "error", errorCode: ev.errorCode,
  };
  if (!("nativeOnly" in ev && ev.nativeOnly)) {
    if (ev.kind === "auth_rejected") buffer.record(event);
    else buffer.increment(`ws:${ev.kind}:${ev.errorCode}`, event);
  }
  const shouldSendNative = ev.kind === "auth_rejected"
    || ((ev.kind === "connect_error" || ev.kind === "close") && ev.consecutivePreOpenFailures === 3);
  if (nativeOpts?.serverUrl && shouldSendNative) {
    void sendDaemonNativeAnalytics({
      serverUrl: nativeOpts.serverUrl, appVersion: nativeOpts.appVersion,
      events: [event], fetchImpl: nativeOpts.fetchImpl,
    });
  }
}
