import {
  ANALYTICS_PUBLIC_MAX_VALUE,
  isPrivacyOptOutExempt,
  parseAnalyticsEvent,
} from "@alook/shared/analytics";
import { describe, expect, it } from "vitest";
import {
  buildMemorySizeReminderPrompt,
  DEFAULT_MEMORY_SIZE_REMINDER_MAX_NO_PROGRESS,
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
  it("formats sizes cleanly including 16 KiB + 1 byte and omits any Red Lines exemption", () => {
    expect(formatMemorySizeKiB(0)).toBe("0.0 KiB");
    expect(formatMemorySizeKiB(-10)).toBe("0.0 KiB");
    expect(formatMemorySizeKiB(Number.NaN)).toBe("0.0 KiB");
    expect(formatMemorySizeKiB(MEMORY_SIZE_REMINDER_THRESHOLD_BYTES)).toBe("16.0 KiB");
    expect(formatMemorySizeKiB(MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1)).toBe("16.1 KiB");
    expect(formatMemorySizeKiB(19_866)).toBe("19.4 KiB");
    expect(formatMemorySizeKiB(2_049, 2_048)).toBe("2.1 KiB");
    expect(buildMemorySizeReminderPrompt(2_049, 2_048)).toContain("2.1 KiB (target <= 2 KiB)");

    const prompt = buildMemorySizeReminderPrompt(19_866);
    expect(prompt).toBe(
      "[Memory Size Reminder] Your `memory.md` is now 19.4 KiB (target <= 16 KiB); "
      + "read `@alook-memory.md` to deduplicate/trim stale or redundant entries and move multi-step detail into `experiences/` "
      + "(no need to reply).",
    );
    expect(prompt).not.toContain("preserving");
    expect(prompt).not.toContain("Red Lines");
  });
});

describe("MemorySizeReminder", () => {
  it("enforces exact 16384 vs 16385 byte threshold, reminds even when unchanged, and skips closing or ineligible turns", async () => {
    let eligible = true;
    const h = makeHarness({ canDeliver: () => eligible });

    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES });
    await h.reminder.observeTurnFinish("bot-1", {
      sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1,
      sessionClosing: true,
    });
    eligible = false;
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1 });
    expect(h.deliveries).toHaveLength(0);
    expect(h.telemetry).toHaveLength(0);
    expect(h.logs).toHaveLength(0);

    // Once eligible, any turn above 16 KiB reminds immediately.
    eligible = true;
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1 });
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.text).toContain("16.1 KiB (target <= 16 KiB)");
    expect(h.telemetry).toEqual([{ surface: "memory", target: "initial", outcome: "ok", value: 17 }]);
  });

  it("reminds continuously with zero cooldown while memory.md stays > 16 KiB and stops once <= 16 KiB or deleted", async () => {
    const h = makeHarness();

    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 25 * 1024 });
    h.advance(1_000);
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 21 * 1024 });
    h.advance(1_000);
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 18 * 1024 });
    h.advance(1_000);
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 17 * 1024 });
    expect(h.deliveries).toHaveLength(4);
    expect(h.telemetry).toEqual([
      { surface: "memory", target: "initial", outcome: "ok", value: 25 },
      { surface: "memory", target: "repeat", outcome: "ok", durationMs: 1_000, value: 21 },
      { surface: "memory", target: "repeat", outcome: "ok", durationMs: 1_000, value: 18 },
      { surface: "memory", target: "repeat", outcome: "ok", durationMs: 1_000, value: 17 },
    ]);

    // Drop to exact 16 KiB clears state immediately -> regrowth starts fresh as initial.
    await h.reminder.observeTurnFinish("bot-1", {
      sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES,
      sessionClosing: true,
    });
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 18 * 1024 });
    expect(h.deliveries).toHaveLength(5);
    expect(h.telemetry[4]).toEqual({ surface: "memory", target: "initial", outcome: "ok", value: 18 });

    // Deletion (sizeBytes: null) also clears state immediately.
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: null });
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 18 * 1024 });
    expect(h.deliveries).toHaveLength(6);
    expect(h.telemetry[5]).toEqual({ surface: "memory", target: "initial", outcome: "ok", value: 18 });
  });

  it("circuit-breaks after 3 consecutive zero-progress reminder turns and settles pendingReminderTurn on !canDeliver", async () => {
    let eligible = true;
    const h = makeHarness({ canDeliver: () => eligible });
    expect(DEFAULT_MEMORY_SIZE_REMINDER_MAX_NO_PROGRESS).toBe(3);

    // Real turn -> Reminder #1 (pendingReminderTurn=true, noProgress=0).
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 24 * 1024 });
    // Reminder #1 turn makes no progress -> noProgress=1 -> Reminder #2.
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 24 * 1024 });
    // Reminder #2 turn makes no progress -> noProgress=2 -> Reminder #3.
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 25 * 1024 });
    expect(h.deliveries).toHaveLength(3);

    // Reminder #3 turn still makes no progress -> noProgress=3 -> pauses self-chaining.
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 25 * 1024 });
    expect(h.deliveries).toHaveLength(3);
    expect(h.logs.some((l) => l.msg.includes("consecutive zero-progress"))).toBe(true);

    // Next real turn (pendingReminderTurn is now false) immediately resumes reminding.
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 25 * 1024 });
    expect(h.deliveries).toHaveLength(4);

    // Reminder turn finishes while a real turn already started (!canDeliver): must clear pendingReminderTurn
    // so the subsequent real turn finishes cleanly as a real turn and reminds without false pause.
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 25 * 1024 });
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 25 * 1024 });
    eligible = false;
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 25 * 1024 });
    eligible = true;
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 25 * 1024 });
    expect(h.deliveries).toHaveLength(7);

    // Making even partial progress (25 -> 24 KiB) resets consecutiveNoProgress back to 0.
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 24 * 1024 });
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 24 * 1024 });
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 24 * 1024 });
    expect(h.deliveries).toHaveLength(10);
  });

  it("handles delivery rejection/errors cleanly, scrubs warn logs, and keeps telemetry fail-open and WAE-valid", async () => {
    let mode: "reject" | "throw_secret" | "throw_raw" | "ok" = "reject";
    let throwTelemetry = false;
    const h = makeHarness({
      thresholdBytes: 0,
      maxConsecutiveNoProgress: -1,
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

    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 40 * 1024 });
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
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 40 * 1024 });
    const loggedErr = String(h.logs[1]?.fields?.error ?? "");
    expect(loggedErr).not.toContain("secretTok123");
    expect(loggedErr).not.toContain("aac_key999");
    expect(loggedErr).not.toContain("\n");
    expect(loggedErr.length).toBeLessThanOrEqual(160);

    mode = "throw_raw";
    throwTelemetry = false;
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 2 * 1024 * 1024 });
    expect(h.logs[2]?.fields?.error).toBe("raw-failure");
    expect(h.telemetry[2]?.value).toBe(ANALYTICS_PUBLIC_MAX_VALUE);

    // Failures never recorded prior state -> subsequent ok delivery still fires as initial.
    mode = "ok";
    throwTelemetry = true;
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 40 * 1024 });
    expect(h.telemetry[3]).toEqual({ surface: "memory", target: "initial", outcome: "ok", value: 40 });
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 38 * 1024 });
    expect(h.telemetry[4]).toEqual({ surface: "memory", target: "repeat", outcome: "ok", value: 38 });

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

    const p1 = h.reminder.observeTurnFinish("bot-1", { sizeBytes: 40 * 1024 });
    await h.reminder.observeTurnFinish("bot-1", { sizeBytes: 50 * 1024 });
    expect(deliverCalls).toBe(1);

    h.reminder.clearAgent("bot-1");
    resolveDeliver!(true);
    await p1;
    expect(h.telemetry).toHaveLength(1);

    const p2 = h.reminder.observeTurnFinish("bot-1", { sizeBytes: 40 * 1024 });
    h.reminder.cancelPending("bot-1");
    resolveDeliver!(false);
    await p2;
    expect(h.telemetry).toHaveLength(1);
    expect(h.logs).toHaveLength(0);

    const p3 = h.reminder.observeTurnFinish("bot-2", { sizeBytes: 40 * 1024 });
    h.reminder.stop();
    rejectDeliver!(new Error("stopped"));
    await p3;
    expect(h.telemetry).toHaveLength(1);
    expect(h.logs).toHaveLength(0);

    await h.reminder.observeTurnFinish("bot-3", { sizeBytes: 40 * 1024 });
    expect(deliverCalls).toBe(3);
  });

  it("isolates per-bot state across cancelPending/clearAgent and uses default Date.now clock", async () => {
    const delivered: string[] = [];
    const reminder = new MemorySizeReminder({
      maxConsecutiveNoProgress: 1,
      deliver: (agentId) => {
        delivered.push(agentId);
        return true;
      },
    });
    await reminder.observeTurnFinish("bot-a", { sizeBytes: 40 * 1024 });
    await reminder.observeTurnFinish("bot-b", { sizeBytes: 40 * 1024 });
    expect(delivered).toEqual(["bot-a", "bot-b"]);

    // cancelPending clears pendingReminderTurn on bot-a so the next turn reminds immediately instead of pausing;
    // bot-b still hits maxConsecutiveNoProgress=1 and pauses.
    reminder.cancelPending("bot-a");
    await reminder.observeTurnFinish("bot-a", { sizeBytes: 40 * 1024 });
    await reminder.observeTurnFinish("bot-b", { sizeBytes: 40 * 1024 });
    expect(delivered).toEqual(["bot-a", "bot-b", "bot-a"]);
    reminder.stop();
  });
});
