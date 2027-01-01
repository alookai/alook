import type * as http from "node:http";
import {
  ANALYTICS_MAX_DURATION_MS,
  DAEMON_INBOX_PULL_EVENT,
  DAEMON_MESSAGE_SEND_EVENT,
  DAEMON_PROXY_OP_ERROR_CODES,
  type AnalyticsEventOutcome,
  type DaemonInboxPullTarget,
  type DaemonMessageSendTarget,
  type DaemonProxyOpErrorCode,
  type DaemonProxyOpSurface,
} from "@alook/shared/analytics";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { MatchedProxyRoute } from "./route-policy.js";

type TrackedOpSpec =
  | { name: typeof DAEMON_INBOX_PULL_EVENT; target: DaemonInboxPullTarget }
  | { name: typeof DAEMON_MESSAGE_SEND_EVENT; target: DaemonMessageSendTarget };

type ProxyOpState = TrackedOpSpec & {
  surface: DaemonProxyOpSurface;
  startedAt: number;
  errorCode?: string;
};

const CANONICAL_ERROR_CODES = new Set<string>(DAEMON_PROXY_OP_ERROR_CODES);
const ERROR_CODE_ALIASES = new Map<string, DaemonProxyOpErrorCode>([
  ["pii_scan_timeout", "pii_plugin_timeout"],
  ["pii_invalid_result", "pii_plugin_failed"],
  ["pii_invalid_source", "pii_plugin_failed"],
  ["pii_source_too_large", "pii_plugin_failed"],
  ["pii_config_unavailable", "pii_unavailable"],
  ["pii_archive_unscannable", "pii_unavailable"],
  ["attachment_fetch_failed", "upstream_error"],
  ["page_fetch_failed", "upstream_error"],
  ["forward_source_fetch_failed", "upstream_error"],
  ["approval_card_delivery_failed", "upstream_error"],
  ["clone_channel_denied", "clone_denied"],
  ["main_only_denied", "clone_denied"],
  ["capability_denied", "auth_failed"],
  ["bot_inactive", "auth_failed"],
]);

const activeProxyOps = new WeakMap<http.ServerResponse, ProxyOpState>();

function resolveTrackedOp(matched: MatchedProxyRoute, method: string): TrackedOpSpec | null {
  switch (matched.spec.id) {
    case "users.inbox.pull": return { name: DAEMON_INBOX_PULL_EVENT, target: "cloud" };
    case "channels.messages.send": return { name: DAEMON_MESSAGE_SEND_EVENT, target: "community" };
    case "messages.forward": return { name: DAEMON_MESSAGE_SEND_EVENT, target: "forward" };
    case "messages.externalSend": return { name: DAEMON_MESSAGE_SEND_EVENT, target: "external" };
    case "local.clones.messages":
      return method === "POST" ? { name: DAEMON_MESSAGE_SEND_EVENT, target: "local" } : null;
    default: return null;
  }
}

function classifyProxyError(
  rawCode: string | undefined,
  statusCode: number,
): { outcome: "error" | "timeout"; errorCode: DaemonProxyOpErrorCode } {
  const normalized = rawCode?.trim().toLowerCase() ?? "";
  let code: DaemonProxyOpErrorCode =
    (CANONICAL_ERROR_CODES.has(normalized) ? (normalized as DaemonProxyOpErrorCode) : undefined)
    ?? ERROR_CODE_ALIASES.get(normalized)
    ?? (statusCode === 504
      ? "upstream_timeout"
      : statusCode === 429
        ? "rate_limited"
        : statusCode === 401
          ? "auth_failed"
          : statusCode >= 500
            ? "http_5xx"
            : "http_4xx");
  if (statusCode === 504 && code === "upstream_error") code = "upstream_timeout";
  const outcome = code === "upstream_timeout" || code === "pii_plugin_timeout" ? "timeout" : "error";
  return { outcome, errorCode: code };
}

export function hasProxyOpTelemetry(res: http.ServerResponse): boolean {
  return activeProxyOps.has(res);
}

export function setProxyOpTarget(res: http.ServerResponse, target: DaemonInboxPullTarget): void {
  const state = activeProxyOps.get(res);
  if (state && state.name === DAEMON_INBOX_PULL_EVENT) state.target = target;
}

export function tagProxyOpErrorCode(res: http.ServerResponse, code: string): void {
  const state = activeProxyOps.get(res);
  if (state) state.errorCode = code;
}

export function beginProxyOpTelemetry(
  res: http.ServerResponse,
  matched: MatchedProxyRoute,
  method: string,
  isClone: boolean,
  onOpTelemetry: ((event: DaemonOpEvent) => void) | undefined,
): void {
  if (!onOpTelemetry) return;
  const spec = resolveTrackedOp(matched, method);
  if (!spec) return;
  const state: ProxyOpState = { ...spec, surface: isClone ? "clone" : "main", startedAt: performance.now() };
  activeProxyOps.set(res, state);
  let settled = false;
  const emit = (outcome: AnalyticsEventOutcome, errorCode?: DaemonProxyOpErrorCode): void => {
    if (settled) return;
    settled = true;
    res.off("finish", onFinish);
    res.off("close", onClose);
    activeProxyOps.delete(res);
    const elapsedMs = Math.max(0, Math.round(performance.now() - state.startedAt));
    const durationMs = Math.min(elapsedMs, ANALYTICS_MAX_DURATION_MS);
    try {
      onOpTelemetry({
        kind: "operation",
        name: state.name,
        surface: state.surface,
        target: state.target,
        outcome,
        ...(errorCode ? { errorCode } : {}),
        durationMs,
      });
    } catch {}
  };
  const onFinish = (): void => {
    if (res.statusCode >= 400 || state.errorCode !== undefined) {
      const { outcome, errorCode } = classifyProxyError(state.errorCode, res.statusCode);
      emit(outcome, errorCode);
    } else {
      emit("ok");
    }
  };
  const onClose = (): void => {
    if (res.writableFinished) return;
    if (state.errorCode !== undefined) {
      const { outcome, errorCode } = classifyProxyError(state.errorCode, res.statusCode >= 400 ? res.statusCode : 502);
      emit(outcome, errorCode);
    } else {
      emit("cancelled", "client_aborted");
    }
  };
  res.once("finish", onFinish);
  res.once("close", onClose);
}
