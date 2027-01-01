import { describe, expect, it, vi } from "vitest"
import { MachineTelemetryMessageSchema } from "../schemas"
import {
  ANALYTICS_EVENT_KINDS,
  ANALYTICS_MAX_BATCH_BYTES,
  ANALYTICS_MAX_BATCH_EVENTS,
  ANALYTICS_MAX_DURATION_MS,
  ANALYTICS_MAX_INDEX_BYTES,
  ANALYTICS_MAX_VALUE,
  ANALYTICS_PUBLIC_CLIENT_TYPES,
  ANALYTICS_PUBLIC_MAX_VALUE,
  BOT_REPLY_TTFT_EVENT,
  BOT_STEER_ACK_EVENT,
  CORE_E2E_MAX_LATENCY_MS,
  DAEMON_CLONE_LIFECYCLE_EVENT,
  DAEMON_INBOX_PULL_EVENT,
  DAEMON_MESSAGE_SEND_EVENT,
  DAEMON_PROXY_OP_ERROR_CODES,
  HISTORY_PAGINATE_OLDER_EVENT,
  MESSAGE_SYNC_E2E_EVENT,
  NATIVE_SSH_ENROLL_EVENT,
  NOTIFICATION_BADGE_SYNC_EVENT,
  PUSH_E2E_DISPATCH_EVENT,
  clampE2eLatencyMs,
  isPrivacyOptOutExempt,
  isValidAnalyticsSlug,
  isValidAnonymousActorId,
  normalizeAnalyticsPlatform,
  parseAnalyticsEvent,
  recordWorkerAnalyticsEvent,
  sanitizeAnalyticsSlug,
  toAnalyticsEngineDataPoint,
  writeNormalizedAnalyticsEvent,
} from "./events"

describe("unified analytics contract", () => {
  it("parses valid events with defaults and maps exact 11-blob, 2-double, <=96B compound-index WAE datapoint", () => {
    const parsed = parseAnalyticsEvent(
      {
        kind: "operation",
        name: "op.message_send",
        surface: "channel",
        target: "composer_submit",
        outcome: "ok",
        durationMs: 42.5,
        value: 2,
        entrySource: "web_direct",
      },
      {
        actorId: "usr_abc123",
        clientType: "desktop",
        platform: "macos",
        appVersion: "0.1.109",
      },
    )

    expect(parsed).toEqual({
      kind: "operation",
      name: "op.message_send",
      actorId: "usr_abc123",
      clientType: "desktop",
      platform: "macos",
      appVersion: "0.1.109",
      surface: "channel",
      target: "composer_submit",
      outcome: "ok",
      errorCode: "",
      entrySource: "web_direct",
      durationMs: 42.5,
      value: 2,
    })

    const point = toAnalyticsEngineDataPoint(parsed!)
    expect(point.indexes).toEqual(["operation:op.message_send:desktop"])
    expect(Buffer.byteLength(point.indexes[0], "utf8")).toBeLessThanOrEqual(ANALYTICS_MAX_INDEX_BYTES)
    expect(point.blobs).toEqual([
      "operation",
      "op.message_send",
      "usr_abc123",
      "desktop",
      "macos",
      "0.1.109",
      "channel",
      "composer_submit",
      "ok",
      "",
      "web_direct",
    ])
    expect(point.blobs).toHaveLength(11)
    expect(point.doubles).toEqual([42.5, 2])
  })

  it("clamps negative, NaN, Infinity, and oversized durations while strictly bounding value", () => {
    const neg = parseAnalyticsEvent({ kind: "operation", name: "op.boot", durationMs: -10 })
    expect(neg?.durationMs).toBe(0)
    expect(neg?.value).toBe(1)

    const nan = parseAnalyticsEvent({ kind: "operation", name: "op.boot", durationMs: Number.NaN })
    expect(nan?.durationMs).toBe(0)

    const huge = parseAnalyticsEvent({ kind: "operation", name: "op.boot", durationMs: ANALYTICS_MAX_DURATION_MS * 10 })
    expect(huge?.durationMs).toBe(ANALYTICS_MAX_DURATION_MS)

    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", value: 0 })?.value).toBe(0)
    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", value: ANALYTICS_MAX_VALUE })?.value).toBe(ANALYTICS_MAX_VALUE)

    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", value: -1 })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", value: 1e308 })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", value: ANALYTICS_MAX_VALUE + 1 })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", value: Number.NaN })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", value: Number.POSITIVE_INFINITY })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", value: Number.NEGATIVE_INFINITY })).toBeNull()
  })

  it("rejects PII, spaces, stack traces, pure-numeric IDs, IPv4s, oversized fields, and invalid slugs", () => {
    expect(parseAnalyticsEvent(null)).toBeNull()
    expect(parseAnalyticsEvent({ kind: "unknown", name: "op.boot" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "UI Click" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "a.b.c.d.e" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "a".repeat(49) })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", errorCode: "TypeError: cannot read x at line 1" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", errorCode: "alice@example.com" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "ui.click", surface: "https://alook.ai/secret" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "ui.click", surface: "1234567890" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "ui.click", target: "192.168.1.1" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", errorCode: "404" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "ui.click", target: "t".repeat(49) })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", actorId: "alice@example.com" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", actorId: "u".repeat(49) })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", appVersion: "1.0.0 with spaces" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", appVersion: "v".repeat(25) })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", entrySource: "s".repeat(33) })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", outcome: "failed" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", clientType: "cli" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", platform: "freebsd" })).toBeNull()

    expect(isValidAnalyticsSlug("http_503")).toBe(true)
    expect(isValidAnalyticsSlug("13800138000")).toBe(false)
    expect(isValidAnalyticsSlug("10.0.0.1")).toBe(false)
  })

  it("enforces privacy opt-out exemption matrix across all 5 event kinds", () => {
    const matrix = Object.fromEntries(ANALYTICS_EVENT_KINDS.map((kind) => [kind, isPrivacyOptOutExempt(kind)]))
    expect(matrix).toEqual({
      activity: false,
      interaction: false,
      feature: false,
      operation: true,
      lifecycle: true,
    })
  })

  it("validates anonymous actor IDs and exposes bounded batch and public limits", () => {
    expect(isValidAnonymousActorId("anon_abc12345")).toBe(true)
    expect(isValidAnonymousActorId("usr_real_123")).toBe(false)
    expect(isValidAnonymousActorId("anon_")).toBe(false)
    expect(isValidAnonymousActorId("anon_abc@example.com")).toBe(false)
    expect(isValidAnonymousActorId(`anon_${"a".repeat(44)}`)).toBe(false)
    expect(ANALYTICS_MAX_BATCH_EVENTS).toBe(25)
    expect(ANALYTICS_MAX_BATCH_BYTES).toBe(16 * 1024)
    expect(ANALYTICS_PUBLIC_MAX_VALUE).toBe(1_000)
    expect(ANALYTICS_PUBLIC_CLIENT_TYPES).toEqual(["web", "desktop", "mobile"])
  })

  it("normalizes OS/runtime platform aliases and writes worker events synchronously and fail-open", () => {
    expect(normalizeAnalyticsPlatform("darwin")).toBe("macos")
    expect(normalizeAnalyticsPlatform("MACOS")).toBe("macos")
    expect(normalizeAnalyticsPlatform("win32")).toBe("windows")
    expect(normalizeAnalyticsPlatform("Linux")).toBe("linux")
    expect(normalizeAnalyticsPlatform("ios")).toBe("ios")
    expect(normalizeAnalyticsPlatform("android")).toBe("android")
    expect(normalizeAnalyticsPlatform("web")).toBe("web")
    expect(normalizeAnalyticsPlatform("unknown", "web")).toBe("web")
    expect(normalizeAnalyticsPlatform(null)).toBe("server")

    const writeDataPoint = vi.fn()
    const dataset = { writeDataPoint }
    const normalized = parseAnalyticsEvent(
      { kind: "operation", name: "queue.consume", outcome: "ok", durationMs: 12 },
      { clientType: "api", platform: "server", appVersion: "0.1.114" },
    )!

    expect(writeNormalizedAnalyticsEvent(undefined, normalized)).toBe(false)
    expect(writeNormalizedAnalyticsEvent({ writeDataPoint: () => { throw new Error("boom") } }, normalized)).toBe(false)
    expect(writeNormalizedAnalyticsEvent(dataset, normalized)).toBe(true)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)

    expect(recordWorkerAnalyticsEvent(dataset, { kind: "operation", name: "invalid name!" })).toBe(false)
    expect(recordWorkerAnalyticsEvent(undefined, { kind: "operation", name: "queue.consume" })).toBe(false)
    expect(
      recordWorkerAnalyticsEvent(
        dataset,
        { kind: "operation", name: "email.send_otp", outcome: "ok", durationMs: 35 },
        { clientType: "api", platform: "server", appVersion: "0.1.114" },
      ),
    ).toBe(true)
    expect(writeDataPoint).toHaveBeenCalledTimes(2)
    expect(writeDataPoint.mock.calls[1]?.[0]).toEqual({
      indexes: ["operation:email.send_otp:api"],
      blobs: ["operation", "email.send_otp", "", "api", "server", "0.1.114", "", "", "ok", "", ""],
      doubles: [35, 1],
    })
  })

  it("validates bounded analyticsEvents on machine_telemetry frames", () => {
    const valid = MachineTelemetryMessageSchema.safeParse({
      type: "machine_telemetry",
      analyticsEvents: [{ kind: "operation", name: "bot.ttft", durationMs: 420, outcome: "ok" }],
    })
    expect(valid.success).toBe(true)

    const empty = MachineTelemetryMessageSchema.safeParse({ type: "machine_telemetry" })
    expect(empty.success).toBe(true)

    const tooMany = MachineTelemetryMessageSchema.safeParse({
      type: "machine_telemetry",
      analyticsEvents: Array.from({ length: ANALYTICS_MAX_BATCH_EVENTS + 1 }, () => ({
        kind: "operation",
        name: "bot.ttft",
      })),
    })
    expect(tooMany.success).toBe(false)
  })

  it("sanitizes untrusted analytics slugs with fallback on invalid/numeric/IPv4 inputs", () => {
    expect(sanitizeAnalyticsSlug("Runtime_Error")).toBe("runtime_error")
    expect(sanitizeAnalyticsSlug("BAD CODE!!")).toBe("bad_code")
    expect(sanitizeAnalyticsSlug("___hello---")).toBe("hello")
    expect(sanitizeAnalyticsSlug("bot_runtime.v2")).toBe("bot_runtime.v2")
    expect(sanitizeAnalyticsSlug("a".repeat(80))).toBe("a".repeat(48))
    expect(sanitizeAnalyticsSlug("404", "http_404")).toBe("http_404")
    expect(sanitizeAnalyticsSlug("192.168.1.1", "unknown")).toBe("unknown")
    expect(sanitizeAnalyticsSlug("___", "fallback")).toBe("fallback")
    expect(sanitizeAnalyticsSlug("", "fallback")).toBe("fallback")
    expect(sanitizeAnalyticsSlug(null, "fallback")).toBe("fallback")
    expect(sanitizeAnalyticsSlug(undefined)).toBe("")
  })

  it("enforces strict runtime enum allowlists on bot.ttft and bot.steer and rejects workbench", () => {
    const defaults = { actorId: "u_owner", clientType: "daemon" as const, platform: "macos" as const }
    expect(parseAnalyticsEvent({
      kind: "operation",
      name: "bot.ttft",
      surface: "bot_wake",
      target: "cold",
      outcome: "ok",
      durationMs: 120,
    }, defaults)).not.toBeNull()
    expect(parseAnalyticsEvent({
      kind: "operation",
      name: "bot.ttft",
      surface: "local_clone",
      target: "warm",
      outcome: "ok",
      durationMs: 45,
    }, defaults)).not.toBeNull()
    expect(parseAnalyticsEvent({
      kind: "operation",
      name: "bot.steer",
      surface: "bot_wake",
      target: "mid_turn",
      outcome: "timeout",
      errorCode: "expire_admission",
      durationMs: 500,
    }, defaults)).not.toBeNull()

    // Reject retired workbench naming, unknown surface/target, wrong kind, or invalid outcome.
    const invalidEvents = [
      { kind: "operation", name: "bot.ttft", surface: "workbench", target: "cold", outcome: "ok" },
      { kind: "operation", name: "bot.ttft", surface: "bot_wake", target: "arbitrary_slug", outcome: "ok" },
      { kind: "operation", name: "bot.ttft", surface: "bot_wake", target: "cold", outcome: "error" },
      { kind: "operation", name: "bot.ttft", outcome: "ok" },
      { kind: "lifecycle", name: "bot.ttft", surface: "bot_wake", target: "cold", outcome: "ok" },
      { kind: "operation", name: "bot.steer", surface: "workbench", target: "mid_turn", outcome: "ok" },
      { kind: "operation", name: "bot.steer", surface: "foo", target: "bar", outcome: "ok" },
      { kind: "operation", name: "bot.steer", surface: "local_clone", target: "mid_turn" },
    ]
    for (const ev of invalidEvents) {
      expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).toBeNull()
    }
  })

  it("enforces strict 0-PII allowlist for machine.ssh_enroll events", () => {
    const defaults = {
      actorId: "u_123",
      clientType: "desktop" as const,
      platform: "macos" as const,
      appVersion: "0.1.125",
    }
    const base = { kind: "operation", name: "machine.ssh_enroll", surface: "pair_sheet" }
    const valid = [
      { ...base, target: "ssh_config", outcome: "ok", durationMs: 1420 },
      { ...base, target: "known_hosts", outcome: "error", errorCode: "host_key_changed", durationMs: 310 },
      { ...base, target: "manual", outcome: "error", errorCode: "untrusted_server_url", durationMs: 50 },
      { ...base, target: "ssh_config", outcome: "error", errorCode: "busy", durationMs: 12 },
    ]
    for (const ev of valid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).not.toBeNull()

    const invalid = [
      { ...base, target: "prod-gpu-01", outcome: "ok" },
      { ...base, target: "10.0.1.42", outcome: "ok" },
      { ...base, surface: "other_surface", target: "manual", outcome: "ok" },
      { ...base, target: "manual", outcome: "error", errorCode: "permission_denied_ubuntu" },
      { ...base, kind: "interaction", target: "ssh_config", outcome: "ok" },
      { ...base, target: "ssh_config" },
    ]
    for (const ev of invalid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).toBeNull()
  })

  it("enforces strict 0-PII allowlist for native.ssh_enroll events", () => {
    const defaults = {
      actorId: "u_123",
      clientType: "desktop" as const,
      platform: "macos" as const,
      appVersion: "26.12.3002",
    }
    const base = { kind: "operation", name: NATIVE_SSH_ENROLL_EVENT, surface: "ssh_remote_pair" }
    const valid = [
      { ...base, target: "prepare", outcome: "ok", durationMs: 850 },
      { ...base, target: "prepare", outcome: "cancelled", errorCode: "cancelled", durationMs: 120 },
      { ...base, target: "activate", outcome: "ok", durationMs: 410 },
      { ...base, target: "activate", outcome: "error", errorCode: "activation_failed", durationMs: 220 },
    ]
    for (const ev of valid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).not.toBeNull()

    const invalid = [
      { ...base, surface: "prepare", target: "prepare", outcome: "ok" },
      { ...base, surface: "other", target: "activate", outcome: "ok" },
      { ...base, target: "prod-gpu-01", outcome: "ok" },
      { ...base, target: "discover", outcome: "ok" },
      { ...base, target: "prepare", outcome: "error", errorCode: "raw_stderr_leak" },
      { ...base, kind: "interaction", target: "prepare", outcome: "ok" },
      { ...base, target: "activate" },
    ]
    for (const ev of invalid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).toBeNull()
  })

  it("enforces strict 0-PII allowlists for bot.reply_ttft, bot.steer_ack, and history.paginate_older", () => {
    const defaults = {
      actorId: "u_123",
      clientType: "web" as const,
      platform: "macos" as const,
      appVersion: "26.12.3102",
    }
    const op = (
      name: string,
      surface: string,
      target: string,
      extra?: Record<string, unknown>,
    ) => ({ kind: "operation", name, surface, target, ...extra })
    const valid = [
      op(BOT_REPLY_TTFT_EVENT, "channel", "mention", { outcome: "ok", durationMs: 640 }),
      op(BOT_REPLY_TTFT_EVENT, "dm", "direct", { outcome: "error", errorCode: "network_error", durationMs: 120 }),
      op(BOT_STEER_ACK_EVENT, "profile_card", "stop_turn", { outcome: "ok", durationMs: 185 }),
      op(BOT_STEER_ACK_EVENT, "profile_card", "stop_turn", {
        outcome: "timeout",
        errorCode: "ack_timeout",
        durationMs: 10000,
      }),
      op(BOT_STEER_ACK_EVENT, "task_detail", "task_reply", {
        outcome: "error",
        errorCode: "send_failed",
        durationMs: 95,
      }),
      op(HISTORY_PAGINATE_OLDER_EVENT, "channel", "scroll_up", { outcome: "ok", durationMs: 210 }),
      op(HISTORY_PAGINATE_OLDER_EVENT, "dm", "underfill", {
        outcome: "error",
        errorCode: "http_5xx",
        durationMs: 340,
      }),
    ]
    for (const ev of valid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).not.toBeNull()

    const invalid = [
      op(BOT_REPLY_TTFT_EVENT, "workbench", "mention", { outcome: "ok" }),
      op(BOT_REPLY_TTFT_EVENT, "channel", "bot_123", { outcome: "ok" }),
      { kind: "interaction", name: BOT_REPLY_TTFT_EVENT, surface: "channel", target: "mention", outcome: "ok" },
      op(BOT_REPLY_TTFT_EVENT, "channel", "mention"),
      op(BOT_STEER_ACK_EVENT, "workbench", "stop_turn", { outcome: "ok" }),
      op(BOT_STEER_ACK_EVENT, "profile_card", "bot_secret_id", { outcome: "ok" }),
      { kind: "lifecycle", name: BOT_STEER_ACK_EVENT, surface: "profile_card", target: "stop_turn", outcome: "ok" },
      op(BOT_STEER_ACK_EVENT, "task_detail", "task_reply"),
      op(HISTORY_PAGINATE_OLDER_EVENT, "forum_secret", "scroll_up", { outcome: "ok" }),
      op(HISTORY_PAGINATE_OLDER_EVENT, "channel", "cursor_999", { outcome: "ok" }),
      {
        kind: "interaction",
        name: HISTORY_PAGINATE_OLDER_EVENT,
        surface: "channel",
        target: "scroll_up",
        outcome: "ok",
      },
      op(HISTORY_PAGINATE_OLDER_EVENT, "dm", "underfill"),
    ]
    for (const ev of invalid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).toBeNull()
  })

  it("enforces strict 0-PII allowlist for daemon.clone_lifecycle events", () => {
    const defaults = {
      actorId: "u_123",
      clientType: "daemon" as const,
      platform: "windows" as const,
      appVersion: "26.12.3102",
    }
    const base = { kind: "operation", name: DAEMON_CLONE_LIFECYCLE_EVENT, surface: "clone_ctl" }
    const valid = [
      { ...base, target: "create", outcome: "error", errorCode: "clone_limit_reached" },
      { ...base, target: "create", outcome: "error", errorCode: "clone_handle_exhausted" },
      { ...base, target: "create", outcome: "error", errorCode: "clone_cancelled" },
      { ...base, target: "delete", outcome: "error", errorCode: "clone_not_found" },
      { ...base, target: "restore", outcome: "error", errorCode: "clone_already_active" },
      { ...base, target: "restore", outcome: "error", errorCode: "unknown" },
    ]
    for (const ev of valid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).not.toBeNull()

    const invalid = [
      { ...base, surface: "other", target: "create", outcome: "error", errorCode: "clone_limit_reached" },
      { ...base, target: "Maia_6751_1234", outcome: "error", errorCode: "clone_not_found" },
      { ...base, target: "create", outcome: "error", errorCode: "raw_error_message" },
      { ...base, kind: "lifecycle", target: "create", outcome: "error", errorCode: "clone_not_found" },
      { ...base, target: "delete", errorCode: "clone_not_found" },
    ]
    for (const ev of invalid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).toBeNull()
  })

  it("enforces strict 0-PII allowlists for daemon.inbox_pull and daemon.message_send", () => {
    const defaults = {
      actorId: "u_123",
      clientType: "daemon" as const,
      platform: "macos" as const,
      appVersion: "27.1.101",
    }
    const op = (
      name: string,
      surface: string,
      target: string,
      extra?: Record<string, unknown>,
    ) => ({ kind: "operation", name, surface, target, ...extra })
    const valid = [
      op(DAEMON_INBOX_PULL_EVENT, "main", "cloud", { outcome: "ok", durationMs: 42 }),
      op(DAEMON_INBOX_PULL_EVENT, "clone", "local", { outcome: "ok", durationMs: 0 }),
      op(DAEMON_INBOX_PULL_EVENT, "main", "cloud", {
        outcome: "timeout", errorCode: "upstream_timeout", durationMs: 20_000,
      }),
      op(DAEMON_INBOX_PULL_EVENT, "main", "cloud", {
        outcome: "cancelled", errorCode: "client_aborted", durationMs: 12,
      }),
      op(DAEMON_MESSAGE_SEND_EVENT, "main", "community", { outcome: "ok", durationMs: 55 }),
      op(DAEMON_MESSAGE_SEND_EVENT, "main", "forward", {
        outcome: "error", errorCode: "dm_forward_forbidden", durationMs: 3,
      }),
      op(DAEMON_MESSAGE_SEND_EVENT, "main", "external", {
        outcome: "timeout", errorCode: "pii_plugin_timeout", durationMs: 250,
      }),
      op(DAEMON_MESSAGE_SEND_EVENT, "clone", "local", {
        outcome: "error", errorCode: "channel_not_aligned", durationMs: 1,
      }),
    ]
    for (const ev of valid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).not.toBeNull()
    for (const code of DAEMON_PROXY_OP_ERROR_CODES) {
      expect(
        parseAnalyticsEvent(
          op(DAEMON_MESSAGE_SEND_EVENT, "main", "community", { outcome: "error", errorCode: code, durationMs: 5 }),
          defaults,
        ),
        code,
      ).not.toBeNull()
    }

    const invalid = [
      op(DAEMON_INBOX_PULL_EVENT, "bot_wake", "cloud", { outcome: "ok" }),
      op(DAEMON_INBOX_PULL_EVENT, "main", "community", { outcome: "ok" }),
      op(DAEMON_INBOX_PULL_EVENT, "main", "cloud", { outcome: "ok", errorCode: "upstream_error" }),
      op(DAEMON_INBOX_PULL_EVENT, "main", "cloud", { outcome: "error" }),
      op(DAEMON_INBOX_PULL_EVENT, "main", "cloud", { outcome: "error", errorCode: "alice@example.com" }),
      op(DAEMON_INBOX_PULL_EVENT, "main", "cloud", { outcome: "error", errorCode: "raw_error_code" }),
      { kind: "lifecycle", name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "cloud", outcome: "ok" },
      op(DAEMON_INBOX_PULL_EVENT, "main", "cloud"),
      op(DAEMON_MESSAGE_SEND_EVENT, "workbench", "community", { outcome: "ok" }),
      op(DAEMON_MESSAGE_SEND_EVENT, "main", "cloud", { outcome: "ok" }),
      op(DAEMON_MESSAGE_SEND_EVENT, "main", "community", { outcome: "ok", errorCode: "pii_blocked" }),
      op(DAEMON_MESSAGE_SEND_EVENT, "main", "community", { outcome: "timeout" }),
      op(DAEMON_MESSAGE_SEND_EVENT, "main", "local", { outcome: "error", errorCode: "secret_token_leak" }),
      { kind: "interaction", name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "local", outcome: "ok" },
      op(DAEMON_MESSAGE_SEND_EVENT, "clone", "local"),
    ]
    for (const ev of invalid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).toBeNull()
  })

  it("enforces strict 0-PII allowlists for message.sync_e2e, notification.badge_sync, and push.e2e_dispatch", () => {
    const defaults = {
      actorId: "u_123",
      clientType: "web" as const,
      platform: "macos" as const,
      appVersion: "27.1.101",
    }
    const op = (name: string, surface: string, target: string, extra?: Record<string, unknown>) => ({
      kind: "operation", name, surface, target, ...extra,
    })
    const valid = [
      op(MESSAGE_SYNC_E2E_EVENT, "channel", "paint", { outcome: "ok", durationMs: 85, value: 16 }),
      op(MESSAGE_SYNC_E2E_EVENT, "dm", "paint", { outcome: "ok", durationMs: 42, value: 12 }),
      op(MESSAGE_SYNC_E2E_EVENT, "thread", "paint", { outcome: "ok", durationMs: 120, value: 18 }),
      op(NOTIFICATION_BADGE_SYNC_EVENT, "channel", "passive", { outcome: "ok", durationMs: 30, value: 10 }),
      op(NOTIFICATION_BADGE_SYNC_EVENT, "dm", "reconcile", { outcome: "ok", durationMs: 210, value: 180 }),
      op(NOTIFICATION_BADGE_SYNC_EVENT, "thread", "reconcile", {
        outcome: "error", errorCode: "reconcile_failed", durationMs: 500, value: 450,
      }),
      op(PUSH_E2E_DISPATCH_EVENT, "apns", "dispatch", { outcome: "ok", durationMs: 420 }),
      op(PUSH_E2E_DISPATCH_EVENT, "fcm", "deferred", {
        outcome: "error", errorCode: "invalid_token", durationMs: 120_500,
      }),
      op(PUSH_E2E_DISPATCH_EVENT, "apns", "dispatch", {
        outcome: "error", errorCode: "provider_send", durationMs: 600,
      }),
      op(PUSH_E2E_DISPATCH_EVENT, "web", "click_land", { outcome: "ok", durationMs: 180 }),
      op(PUSH_E2E_DISPATCH_EVENT, "desktop", "click_land", {
        outcome: "error", errorCode: "navigate_failed", durationMs: 25,
      }),
      op(PUSH_E2E_DISPATCH_EVENT, "mobile", "cold_open", { outcome: "ok", durationMs: 950 }),
      op(PUSH_E2E_DISPATCH_EVENT, "mobile", "cold_open", {
        outcome: "cancelled", errorCode: "aborted", durationMs: 40,
      }),
    ]
    for (const ev of valid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).not.toBeNull()

    const invalid = [
      op(MESSAGE_SYNC_E2E_EVENT, "ch_secret_123", "paint", { outcome: "ok" }),
      op(MESSAGE_SYNC_E2E_EVENT, "channel", "msg_456", { outcome: "ok" }),
      op(MESSAGE_SYNC_E2E_EVENT, "channel", "paint", { outcome: "error", errorCode: "reconcile_failed" }),
      op(MESSAGE_SYNC_E2E_EVENT, "channel", "paint", { outcome: "ok", errorCode: "reconcile_failed" }),
      { kind: "interaction", name: MESSAGE_SYNC_E2E_EVENT, surface: "channel", target: "paint", outcome: "ok" },
      op(NOTIFICATION_BADGE_SYNC_EVENT, "inbox", "passive", { outcome: "ok" }),
      op(NOTIFICATION_BADGE_SYNC_EVENT, "dm", "passive", { outcome: "error", errorCode: "reconcile_failed" }),
      op(NOTIFICATION_BADGE_SYNC_EVENT, "dm", "user_99", { outcome: "ok" }),
      op(NOTIFICATION_BADGE_SYNC_EVENT, "dm", "reconcile", { outcome: "ok", errorCode: "reconcile_failed" }),
      op(NOTIFICATION_BADGE_SYNC_EVENT, "dm", "reconcile", { outcome: "error", errorCode: "503" }),
      op(NOTIFICATION_BADGE_SYNC_EVENT, "dm", "reconcile", { outcome: "error", errorCode: "alice@example.com" }),
      op(NOTIFICATION_BADGE_SYNC_EVENT, "dm", "reconcile"),
      op(PUSH_E2E_DISPATCH_EVENT, "apns", "cold_open", { outcome: "ok" }),
      op(PUSH_E2E_DISPATCH_EVENT, "mobile", "dispatch", { outcome: "ok" }),
      op(PUSH_E2E_DISPATCH_EVENT, "apns", "dispatch", { outcome: "ok", errorCode: "invalid_token" }),
      op(PUSH_E2E_DISPATCH_EVENT, "fcm", "dispatch", { outcome: "error", errorCode: "500" }),
      op(PUSH_E2E_DISPATCH_EVENT, "fcm", "dispatch", { outcome: "error", errorCode: "raw_secret_err" }),
      op(PUSH_E2E_DISPATCH_EVENT, "fcm", "dispatch"),
      { kind: "feature", name: PUSH_E2E_DISPATCH_EVENT, surface: "web", target: "click_land", outcome: "ok" },
    ]
    for (const ev of invalid) expect(parseAnalyticsEvent(ev, defaults), JSON.stringify(ev)).toBeNull()
  })

  it("clamps E2E latency against negative skew, huge skew, invalid timestamps, and custom bounds", () => {
    const t0 = Date.parse("2027-01-01T12:00:00.000Z")
    expect(clampE2eLatencyMs("2027-01-01T12:00:00.000Z", t0 + 145, 16)).toBe(145)
    // Negative clock skew clamps to local floor instead of negative duration
    expect(clampE2eLatencyMs("2027-01-01T12:00:10.000Z", t0 + 16, 16)).toBe(16)
    expect(clampE2eLatencyMs("2027-01-01T12:00:10.000Z", t0, 0)).toBe(0)
    // Huge positive clock skew clamps to CORE_E2E_MAX_LATENCY_MS by default (server),
    // and falls back to local floor when fallbackOnOverflow is true (client E2E P99 hygiene)
    expect(clampE2eLatencyMs("2027-01-01T11:00:00.000Z", t0, 10)).toBe(CORE_E2E_MAX_LATENCY_MS)
    expect(clampE2eLatencyMs("2027-01-01T10:00:00.000Z", t0, 18, CORE_E2E_MAX_LATENCY_MS, true)).toBe(18)
    // Custom worker cap honors ANALYTICS_MAX_DURATION_MS ceiling
    expect(clampE2eLatencyMs("2027-01-01T11:57:00.000Z", t0, 50, ANALYTICS_MAX_DURATION_MS)).toBe(180_000)
    expect(clampE2eLatencyMs("2026-01-01T00:00:00.000Z", t0, 50, ANALYTICS_MAX_DURATION_MS * 2)).toBe(
      ANALYTICS_MAX_DURATION_MS,
    )
    // Missing, invalid, or non-finite inputs fall back cleanly to bounded floor
    expect(clampE2eLatencyMs(undefined, t0, 22)).toBe(22)
    expect(clampE2eLatencyMs("not-a-date", t0, 22)).toBe(22)
    expect(clampE2eLatencyMs("2027-01-01T12:00:00.000Z", Number.NaN, 22)).toBe(22)
    expect(clampE2eLatencyMs("2027-01-01T12:00:00.000Z", t0 + 100, -5, -1)).toBe(100)
  })
})
