import { describe, expect, it } from "vitest";
import { ANALYTICS_MAX_BATCH_EVENTS, ANALYTICS_MAX_DURATION_MS, ANALYTICS_PUBLIC_MAX_VALUE, parseAnalyticsEvent } from "@alook/shared/analytics";
import { OpTelemetryBuffer, sanitizeAnalyticsSlug } from "./op-telemetry-buffer.js";

describe("OpTelemetryBuffer", () => {
  it("sanitizes slugs and rejects pure numeric / IPv4 / empty values", () => {
    expect(sanitizeAnalyticsSlug("  E2EE_Key-Pin!  ")).toBe("e2ee_key-pin");
    expect(sanitizeAnalyticsSlug("12345")).toBeUndefined();
    expect(sanitizeAnalyticsSlug("192.168.1.42")).toBeUndefined();
    expect(sanitizeAnalyticsSlug("")).toBeUndefined();
    expect(sanitizeAnalyticsSlug(undefined)).toBeUndefined();
  });

  it("enforces bounded ring cap, clamps duration/value, and rejects non-exempt kinds", () => {
    const buf = new OpTelemetryBuffer(3);
    buf.record({ kind: "feature" as never, name: "daemon.bad" });
    expect(buf.hasPending()).toBe(false);

    for (let i = 1; i <= 5; i += 1) {
      buf.record({
        kind: "operation",
        name: "daemon.agent_turn",
        surface: `claude_${i}`,
        target: "bot_turn",
        outcome: "ok",
        durationMs: i === 5 ? ANALYTICS_MAX_DURATION_MS + 500 : i * 100,
        value: i === 5 ? ANALYTICS_PUBLIC_MAX_VALUE + 50 : 1,
      });
    }
    const drained = buf.drain();
    expect(drained).toHaveLength(3);
    expect(drained.map((e) => e.surface)).toEqual(["claude_3", "claude_4", "claude_5"]);
    expect(drained[2]?.durationMs).toBe(ANALYTICS_MAX_DURATION_MS);
    expect(drained[2]?.value).toBe(ANALYTICS_PUBLIC_MAX_VALUE);
    expect(buf.hasPending()).toBe(false);
    for (const ev of drained) {
      expect(parseAnalyticsEvent(ev)).not.toBeNull();
    }
  });

  it("coalesces counters and drains them ahead of discrete events up to limit", () => {
    const buf = new OpTelemetryBuffer(ANALYTICS_MAX_BATCH_EVENTS);
    buf.increment("pii:blocked", { kind: "operation", name: "daemon.pii_filter", surface: "pii_proxy", target: "blocked", outcome: "ok" }, 2);
    buf.increment("pii:blocked", { kind: "operation", name: "daemon.pii_filter", surface: "pii_proxy", target: "blocked", outcome: "ok" }, 3);
    buf.increment("pii:zero", { kind: "operation", name: "daemon.pii_filter", surface: "pii_proxy", target: "blocked", outcome: "ok" }, 0);
    buf.increment("pii:bad", { kind: "feature" as never, name: "daemon.pii_filter" }, 1);
    buf.record({ kind: "lifecycle", name: "daemon.ws_reconnect", surface: "control_ws", target: "reconnect", outcome: "ok", durationMs: 250, value: 2 });

    expect(buf.hasPending()).toBe(true);
    const drained = buf.drain();
    expect(drained).toHaveLength(2);
    expect(drained[0]).toEqual({
      kind: "operation",
      name: "daemon.pii_filter",
      surface: "pii_proxy",
      target: "blocked",
      outcome: "ok",
      value: 5,
    });
    expect(drained[1]).toEqual({
      kind: "lifecycle",
      name: "daemon.ws_reconnect",
      surface: "control_ws",
      target: "reconnect",
      outcome: "ok",
      durationMs: 250,
      value: 2,
    });
    expect(buf.drain()).toEqual([]);

    buf.record({
      kind: "operation", name: "daemon.clone_lifecycle", surface: "clone_ctl",
      target: "create", outcome: "error", errorCode: "clone_limit_reached",
    });
    buf.record({
      kind: "operation", name: "daemon.clone_lifecycle", surface: "clone_ctl",
      target: "create", outcome: "error", errorCode: "clone_limit_reached",
    });
    const cloneDrained = buf.drain();
    expect(cloneDrained).toEqual([{
      kind: "operation", name: "daemon.clone_lifecycle", surface: "clone_ctl",
      target: "create", outcome: "error", errorCode: "clone_limit_reached", value: 2,
    }]);
    expect(parseAnalyticsEvent(cloneDrained[0])).not.toBeNull();

    buf.record({
      kind: "operation",
      name: "daemon.auto_update",
      surface: "managed_slot_poller",
      target: "up_to_date",
      outcome: "ok",
    });
    buf.record({
      kind: "operation",
      name: "daemon.auto_update",
      surface: "managed_slot_poller",
      target: "up_to_date",
      outcome: "ok",
    });
    const autoUpdateDrained = buf.drain();
    expect(autoUpdateDrained).toEqual([{
      kind: "operation",
      name: "daemon.auto_update",
      surface: "managed_slot_poller",
      target: "up_to_date",
      outcome: "ok",
      value: 2,
    }]);
    expect(parseAnalyticsEvent(autoUpdateDrained[0])).not.toBeNull();
  });
});
