import {
  ANALYTICS_PUBLIC_MAX_VALUE,
  isPrivacyOptOutExempt,
  parseAnalyticsEvent,
} from "@alook/shared/analytics";
import { describe, expect, it } from "vitest";
import {
  buildMemorySizeReminderPrompt,
  DEFAULT_MEMORY_SIZE_REMINDER_COOLDOWN_MS,
  DEFAULT_MEMORY_SIZE_REMINDER_GROWTH_BYTES,
  formatMemorySizeKiB,
  MEMORY_SIZE_REMINDER_THRESHOLD_BYTES,
  MemorySizeReminder,
  type MemorySizeReminderOptions,
  type MemorySizeTelemetryEvent,
} from "./size-reminder.js";

function makeHarness(overrides: Partial<MemorySizeReminderOptions> = {}) {
  let nowMs = 1_000_000;
  const deliveries: Array<{ agentId: string; id: string; text: string }> = [];
  const telemetry: MemorySizeTelemetryEvent[] = [];
  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const reminder = new MemorySizeReminder({
    deliver: (agentId, msg) => {
      deliveries.push({ agentId, ...msg });
      return true;
    },
    now: () => nowMs,
    onTelemetry: (ev) => telemetry.push(ev),
    onLog: (level, msg, fields) => logs.push({ level, msg, fields }),
    ...overrides,
  });
  return {
    reminder,
    deliveries,
    telemetry,
    logs,
    advance: (deltaMs: number) => { nowMs += deltaMs; },
  };
}

describe("formatMemorySizeKiB & buildMemorySizeReminderPrompt", () => {
  it("formats sizes cleanly including the 16 KiB + 1 byte boundary and produces a single concise sentence", () => {
    expect(formatMemorySizeKiB(0)).toBe("0.0 KiB");
    expect(formatMemorySizeKiB(-10)).toBe("0.0 KiB");
    expect(formatMemorySizeKiB(Number.NaN)).toBe("0.0 KiB");
    expect(formatMemorySizeKiB(MEMORY_SIZE_REMINDER_THRESHOLD_BYTES)).toBe("16.0 KiB");
    expect(formatMemorySizeKiB(MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1)).toBe("16.1 KiB");
    expect(formatMemorySizeKiB(19_866)).toBe("19.4 KiB");

    expect(buildMemorySizeReminderPrompt(19_866)).toBe(
      "[Memory Size Reminder] Your `memory.md` is now 19.4 KiB (target <= 16 KiB); "
      + "read `@alook-memory.md` to deduplicate/trim entries and move multi-step detail into `experiences/` "
      + "while preserving `## Red Lines` (no need to reply to this reminder).",
    );
  });
});

describe("MemorySizeReminder", () => {
  it("enforces exact 16384 vs 16385 byte threshold and skips unchanged, closing, or ineligible turns silently", async () => {
    let eligible = true;
    const h = makeHarness({ canDeliver: () => eligible });

    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES });
    await h.reminder.observeTurnFinish("bot-1", { changed: false, sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1 });
    await h.reminder.observeTurnFinish("bot-1", {
      changed: true,
      sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1,
      sessionClosing: true,
    });
    eligible = false;
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1 });
    expect(h.deliveries).toHaveLength(0);
    expect(h.telemetry).toHaveLength(0);
    expect(h.logs).toHaveLength(0);

    // Once eligible, exact 16385 byte changed turn fires initial reminder.
    eligible = true;
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1 });
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.text).toContain("16.1 KiB (target <= 16 KiB)");
    expect(h.telemetry).toEqual([{ surface: "memory", target: "initial", outcome: "ok", value: 17 }]);

    // Unchanged turn while in cooldown does not fire or clear cooldown.
    await h.reminder.observeTurnFinish("bot-1", { changed: false, sizeBytes: 24 * 1024 });
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 18 * 1024 });
    expect(h.deliveries).toHaveLength(1);
  });

  it("applies 6h cooldown, re-reminds on >= 4 KiB growth or cooldown expiry, and clears cooldown on <= 16 KiB or delete", async () => {
    const h = makeHarness();
    const baseSize = 19 * 1024;

    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: baseSize });
    expect(h.deliveries).toHaveLength(1);

    // Within 6h: same size, shrink above 16 KiB, and +4095B (< 4 KiB) are all suppressed.
    h.advance(60 * 60 * 1000);
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: baseSize });
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 17 * 1024 });
    await h.reminder.observeTurnFinish("bot-1", {
      changed: true,
      sizeBytes: baseSize + DEFAULT_MEMORY_SIZE_REMINDER_GROWTH_BYTES - 1,
    });
    expect(h.deliveries).toHaveLength(1);

    // Within 6h: +4096B (exact 4 KiB growth) re-reminds and resets cooldown & lastRemindedBytes.
    const grownSize = baseSize + DEFAULT_MEMORY_SIZE_REMINDER_GROWTH_BYTES;
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: grownSize });
    expect(h.deliveries).toHaveLength(2);
    expect(h.telemetry[1]).toEqual({
      surface: "memory",
      target: "growth",
      outcome: "ok",
      durationMs: 60 * 60 * 1000,
      value: 23,
    });

    // 5h later (< 6h from growth re-remind) + < 4 KiB above new baseline -> suppressed.
    h.advance(5 * 60 * 60 * 1000);
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: grownSize + 1024 });
    expect(h.deliveries).toHaveLength(2);

    // 1h more (6h total since growth re-remind) -> cooldown expired re-reminds even with 0 growth.
    h.advance(60 * 60 * 1000);
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: grownSize });
    expect(h.deliveries).toHaveLength(3);
    expect(h.telemetry[2]).toEqual({
      surface: "memory",
      target: "cooldown_expired",
      outcome: "ok",
      durationMs: DEFAULT_MEMORY_SIZE_REMINDER_COOLDOWN_MS,
      value: 23,
    });

    // Drop back to exact 16 KiB clears cooldown immediately (even with sessionClosing: true) -> regrowth reminds promptly.
    await h.reminder.observeTurnFinish("bot-1", {
      changed: true,
      sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES,
      sessionClosing: true,
    });
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 18 * 1024 });
    expect(h.deliveries).toHaveLength(4);
    expect(h.telemetry[3]).toEqual({ surface: "memory", target: "initial", outcome: "ok", value: 18 });

    // Deletion (sizeBytes: null) also clears cooldown immediately.
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: null });
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 18 * 1024 });
    expect(h.deliveries).toHaveLength(5);
    expect(h.telemetry[4]).toEqual({ surface: "memory", target: "initial", outcome: "ok", value: 18 });
  });

  it("handles delivery rejection/errors without recording cooldown, scrubs warn logs, and keeps telemetry fail-open and WAE-valid", async () => {
    let mode: "reject" | "throw_secret" | "throw_raw" | "ok" = "reject";
    let throwTelemetry = false;
    const h = makeHarness({
      thresholdBytes: 0,
      cooldownMs: -1,
      growthBytes: Number.NaN,
      deliver: () => {
        if (mode === "throw_secret") {
          throw new Error(`boom\nBearer secretTok123 aac_key999 ${"x".repeat(220)}`);
        }
        if (mode === "throw_raw") throw "raw-failure";
        return mode === "ok";
      },
      onTelemetry: (ev) => {
        h.telemetry.push(ev);
        if (throwTelemetry) throw new Error("telemetry broke");
      },
    });

    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 40 * 1024 });
    expect(h.telemetry[0]).toEqual({
      surface: "memory",
      target: "initial",
      outcome: "error",
      errorCode: "deliver_rejected",
      value: 40,
    });
    expect(h.logs[0]?.msg).toBe("memory size reminder delivery failed");

    mode = "throw_secret";
    throwTelemetry = true;
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 40 * 1024 });
    const loggedErr = String(h.logs[1]?.fields?.error ?? "");
    expect(loggedErr).not.toContain("secretTok123");
    expect(loggedErr).not.toContain("aac_key999");
    expect(loggedErr).not.toContain("\n");
    expect(loggedErr.length).toBeLessThanOrEqual(160);

    mode = "throw_raw";
    throwTelemetry = false;
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 2 * 1024 * 1024 });
    expect(h.logs[2]?.fields?.error).toBe("raw-failure");
    expect(h.telemetry[2]?.value).toBe(ANALYTICS_PUBLIC_MAX_VALUE);

    // Failures never recorded cooldown -> subsequent ok delivery still fires as initial and records cooldown.
    mode = "ok";
    throwTelemetry = true;
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 40 * 1024 });
    expect(h.telemetry[3]).toEqual({ surface: "memory", target: "initial", outcome: "ok", value: 40 });
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 41 * 1024 });
    expect(h.telemetry).toHaveLength(4);

    for (const ev of h.telemetry) {
      const parsed = parseAnalyticsEvent(
        { kind: "operation", name: "daemon.memory_size_reminder", ...ev },
        { actorId: "u_owner", clientType: "daemon", platform: "macos" },
      );
      expect(parsed).not.toBeNull();
      expect(isPrivacyOptOutExempt(parsed!.kind)).toBe(true);
      expect(Number.isInteger(parsed!.value)).toBe(true);
      expect(parsed!.value).toBeLessThanOrEqual(ANALYTICS_PUBLIC_MAX_VALUE);
    }
  });

  it("deduplicates concurrent in-flight delivery and handles cancelPending, clearAgent, and stop() mid-flight cleanly", async () => {
    let resolveDeliver: ((ok: boolean) => void) | null = null;
    let rejectDeliver: ((err: unknown) => void) | null = null;
    let deliverCalls = 0;
    const h = makeHarness({
      deliver: () => {
        deliverCalls += 1;
        return new Promise<boolean>((resolve, reject) => {
          resolveDeliver = resolve;
          rejectDeliver = reject;
        });
      },
    });

    // Concurrent observeTurnFinish while in-flight is deduplicated.
    const p1 = h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 40 * 1024 });
    await h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 50 * 1024 });
    expect(deliverCalls).toBe(1);

    // clearAgent mid-flight: resolving true emits ok telemetry without resurrecting cooldown state.
    h.reminder.clearAgent("bot-1");
    resolveDeliver!(true);
    await p1;
    expect(h.telemetry).toHaveLength(1);

    // cancelPending mid-flight: resolving false suppresses error telemetry/logs and keeps prior cooldown untouched.
    const p2 = h.reminder.observeTurnFinish("bot-1", { changed: true, sizeBytes: 40 * 1024 });
    h.reminder.cancelPending("bot-1");
    resolveDeliver!(false);
    await p2;
    expect(h.telemetry).toHaveLength(1);
    expect(h.logs).toHaveLength(0);

    // stop() mid-flight: rejecting suppresses error telemetry/logs and blocks all future observations.
    const p3 = h.reminder.observeTurnFinish("bot-2", { changed: true, sizeBytes: 40 * 1024 });
    h.reminder.stop();
    rejectDeliver!(new Error("stopped"));
    await p3;
    expect(h.telemetry).toHaveLength(1);
    expect(h.logs).toHaveLength(0);

    await h.reminder.observeTurnFinish("bot-3", { changed: true, sizeBytes: 40 * 1024 });
    expect(deliverCalls).toBe(3);
  });

  it("isolates per-bot cooldown state across clearAgent/cancelPending and uses default Date.now clock", async () => {
    const delivered: string[] = [];
    const reminder = new MemorySizeReminder({
      deliver: (agentId) => {
        delivered.push(agentId);
        return true;
      },
    });
    await reminder.observeTurnFinish("bot-a", { changed: true, sizeBytes: 40 * 1024 });
    await reminder.observeTurnFinish("bot-b", { changed: true, sizeBytes: 40 * 1024 });
    expect(delivered).toEqual(["bot-a", "bot-b"]);

    // cancelPending preserves existing cooldown on bot-b; clearAgent clears cooldown on bot-a only.
    reminder.cancelPending("bot-b");
    reminder.clearAgent("bot-a");
    await reminder.observeTurnFinish("bot-a", { changed: true, sizeBytes: 40 * 1024 });
    await reminder.observeTurnFinish("bot-b", { changed: true, sizeBytes: 40 * 1024 });
    expect(delivered).toEqual(["bot-a", "bot-b", "bot-a"]);
    reminder.stop();
  });
});
