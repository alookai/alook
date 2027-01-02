import { getEmailConnectErrorMessage, type EmailAuthType } from "@alook/shared";
import type { ImErrorCode } from "../../telemetry/native-analytics.js";

export const DEFAULT_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_MAX_POLL_BACKOFF_MS = 15 * 60 * 1000;
export const DEFAULT_POLL_CIRCUIT_THRESHOLD = 8;

const GMAIL_TRANSIENT_403_REASONS = new Set([
  "ratelimitexceeded",
  "userratelimitexceeded",
  "dailylimitexceeded",
  "quotaexceeded",
  "concurrentlimitexceeded",
  "backenderror",
]);

const GMAIL_RATE_LIMIT_MSG_RE = /rate.?limit|quota.?exceeded|too many requests/i;

type GmailPollCircuitReason =
  | "auth_failed"
  | "permission_denied"
  | "label_not_found"
  | "invalid_request"
  | "consecutive_failures";

export type GmailPollErrorDecision =
  | {
      kind: "permanent";
      circuitReason: GmailPollCircuitReason;
      authScoped: boolean;
      statusMessage: string;
      telemetryCode: ImErrorCode;
    }
  | {
      kind: "transient";
      retryAfterMs?: number;
    };

export function parseRetryAfterMs(
  headerValue: string | string[] | undefined,
  nowMs = Date.now(),
  maxMs = DEFAULT_MAX_POLL_BACKOFF_MS,
): number | undefined {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(secs)) return undefined;
    return Math.min(maxMs, Math.max(0, secs * 1000));
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return undefined;
  return Math.min(maxMs, Math.max(0, targetMs - nowMs));
}

export function isTransientGmail403(input: {
  apiReason?: string;
  apiDomain?: string;
  message?: string;
}): boolean {
  const reason = input.apiReason?.trim().toLowerCase() ?? "";
  if (reason && GMAIL_TRANSIENT_403_REASONS.has(reason)) return true;
  if (!reason && input.apiDomain?.trim().toLowerCase() === "usagelimits") return true;
  return !reason && GMAIL_RATE_LIMIT_MSG_RE.test(input.message ?? "");
}

export function computePollBackoffMs(input: {
  consecutiveFailures: number;
  baseIntervalMs: number;
  maxBackoffMs: number;
  retryAfterMs?: number;
  random?: () => number;
}): number {
  const base = Math.max(1, Math.round(input.baseIntervalMs));
  const cap = Math.max(base, Math.round(input.maxBackoffMs));
  if (input.consecutiveFailures <= 0) return base;
  const exp = Math.min(cap, base * 2 ** Math.min(input.consecutiveFailures - 1, 20));
  const r = Math.min(1, Math.max(0, (input.random ?? Math.random)()));
  const jittered = Math.min(cap, Math.max(base, Math.round(exp * (0.8 + 0.4 * r))));
  if (typeof input.retryAfterMs === "number" && Number.isFinite(input.retryAfterMs)) {
    const clampedRetry = Math.min(cap, Math.max(0, Math.round(input.retryAfterMs)));
    return Math.min(cap, Math.max(jittered, clampedRetry));
  }
  return jittered;
}

function getPollCircuitStatusMessage(
  reason: GmailPollCircuitReason,
  authType: EmailAuthType,
): string {
  switch (reason) {
    case "auth_failed":
      return getEmailConnectErrorMessage("invalid_credentials", authType);
    case "permission_denied":
      return "Gmail permissions are missing or unavailable. Please reconnect with Google.";
    case "label_not_found":
      return "Configured Gmail label or folder was not found. Update trigger settings to retry.";
    case "invalid_request":
      return "Gmail rejected the trigger configuration. Check settings or reconnect.";
    case "consecutive_failures":
      return "Gmail polling paused after repeated errors. Reconnect or update settings to retry.";
  }
}

export function classifyGmailPollError(
  err: unknown,
  authType: EmailAuthType,
): GmailPollErrorDecision {
  const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const code = typeof rec?.code === "string" ? rec.code : "";
  const status = typeof rec?.status === "number" ? rec.status : undefined;
  const apiReason = typeof rec?.apiReason === "string" ? rec.apiReason : undefined;
  const apiDomain = typeof rec?.apiDomain === "string" ? rec.apiDomain : undefined;
  const retryAfterMs =
    typeof rec?.retryAfterMs === "number" && Number.isFinite(rec.retryAfterMs)
      ? rec.retryAfterMs
      : undefined;
  const message = err instanceof Error ? err.message : "";
  const transient = (): GmailPollErrorDecision => ({
    kind: "transient",
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
  const permanent = (
    circuitReason: GmailPollCircuitReason,
    authScoped: boolean,
    telemetryCode: ImErrorCode,
  ): GmailPollErrorDecision => ({
    kind: "permanent",
    circuitReason,
    authScoped,
    statusMessage: getPollCircuitStatusMessage(circuitReason, authType),
    telemetryCode,
  });

  if (code === "invalid_credentials") {
    return permanent("auth_failed", true, "auth_failed");
  }
  if (code === "label_not_found") {
    return permanent("label_not_found", false, "label_not_found");
  }
  if (code === "rate_limited") {
    return transient();
  }
  if (code === "forbidden") {
    return permanent("permission_denied", true, "auth_failed");
  }
  if (code === "invalid_request") {
    return permanent("invalid_request", false, "http_4xx");
  }
  if (status === 403) {
    return isTransientGmail403({ apiReason, apiDomain, message })
      ? transient()
      : permanent("permission_denied", true, "auth_failed");
  }
  if (status === 400 || status === 404 || status === 413) {
    return permanent("invalid_request", false, "http_4xx");
  }
  return transient();
}

export interface GmailPollBackoffOpts {
  baseIntervalMs?: number;
  maxBackoffMs?: number;
  circuitBreakerThreshold?: number;
  random?: () => number;
}

export type GmailPollFailureOutcome =
  | { kind: "permanent"; statusMessage: string; telemetryCode: ImErrorCode }
  | { kind: "circuit_opened"; statusMessage: string }
  | { kind: "backoff" };

export class GmailPollCircuitState {
  tokenExpired = false;
  circuitOpen = false;
  circuitAuthScoped = false;
  consecutiveFailures = 0;
  nextDelayMs: number | null = null;
  degradedReported = false;

  isBlocked(): boolean {
    return this.tokenExpired || this.circuitOpen;
  }

  resolveDelayMs(baseIntervalMs?: number, overrideMs?: number): number {
    if (overrideMs !== undefined) return overrideMs;
    return this.nextDelayMs ?? (baseIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  }

  markTokenExpired(): string {
    const safeError = getEmailConnectErrorMessage("token_expired", "oauth");
    this.tokenExpired = true;
    this.circuitOpen = false;
    this.circuitAuthScoped = false;
    this.consecutiveFailures = 0;
    this.nextDelayMs = null;
    this.degradedReported = true;
    return safeError;
  }

  markSuccess(): { emitRecovered: boolean } {
    if (this.isBlocked()) return { emitRecovered: false };
    this.consecutiveFailures = 0;
    this.nextDelayMs = null;
    if (!this.degradedReported) return { emitRecovered: false };
    this.degradedReported = false;
    return { emitRecovered: true };
  }

  markFailure(
    err: unknown,
    authType: EmailAuthType,
    opts: GmailPollBackoffOpts,
  ): GmailPollFailureOutcome {
    const decision = classifyGmailPollError(err, authType);
    if (decision.kind === "permanent") {
      this.circuitOpen = true;
      this.circuitAuthScoped = decision.authScoped;
      this.nextDelayMs = null;
      this.degradedReported = true;
      return {
        kind: "permanent",
        statusMessage: decision.statusMessage,
        telemetryCode: decision.telemetryCode,
      };
    }
    this.consecutiveFailures += 1;
    const threshold = Math.max(
      1,
      opts.circuitBreakerThreshold ?? DEFAULT_POLL_CIRCUIT_THRESHOLD,
    );
    if (this.consecutiveFailures >= threshold) {
      const statusMessage = getPollCircuitStatusMessage("consecutive_failures", authType);
      this.circuitOpen = true;
      this.circuitAuthScoped = false;
      this.nextDelayMs = null;
      this.degradedReported = true;
      return { kind: "circuit_opened", statusMessage };
    }
    this.nextDelayMs = computePollBackoffMs({
      consecutiveFailures: this.consecutiveFailures,
      baseIntervalMs: opts.baseIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      maxBackoffMs: opts.maxBackoffMs ?? DEFAULT_MAX_POLL_BACKOFF_MS,
      ...(decision.retryAfterMs !== undefined ? { retryAfterMs: decision.retryAfterMs } : {}),
      ...(opts.random ? { random: opts.random } : {}),
    });
    return { kind: "backoff" };
  }

  resetForConnect(): void {
    this.tokenExpired = false;
    this.circuitOpen = false;
    this.circuitAuthScoped = false;
    this.consecutiveFailures = 0;
    this.nextDelayMs = null;
    this.degradedReported = false;
  }

  resetForConfigChange(): boolean {
    if (this.tokenExpired || (this.circuitOpen && this.circuitAuthScoped)) return false;
    this.circuitOpen = false;
    this.circuitAuthScoped = false;
    this.consecutiveFailures = 0;
    this.nextDelayMs = null;
    return true;
  }

  resetForStop(clearState: boolean): void {
    this.circuitOpen = false;
    this.circuitAuthScoped = false;
    this.consecutiveFailures = 0;
    this.nextDelayMs = null;
    this.degradedReported = false;
    if (clearState) this.tokenExpired = false;
  }
}
