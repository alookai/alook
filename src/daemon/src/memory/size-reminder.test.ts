import {
  ANALYTICS_PUBLIC_MAX_VALUE,
  isPrivacyOptOutExempt,
  parseAnalyticsEvent,
} from "@alook/shared/analytics";
import { describe, expect, it } from "vitest";
import {
  buildCloneMemoryTokenReminderPrompt,
  buildMainMemoryTokenReminderPrompt,
  buildMemorySizeReminderPrompt,
  DEFAULT_MEMORY_SIZE_REMINDER_MAX_NO_PROGRESS,
  DEFAULT_MEMORY_TOKEN_REMINDER_START,
  DEFAULT_MEMORY_TOKEN_REMINDER_STEP,
  formatMemorySizeKiB,
  formatTokenMilestone,
  MEMORY_SIZE_REMINDER_THRESHOLD_BYTES,
  MemoryReminder,
  TokenMilestoneCounter,
  type MemoryReminderOptions,
  type MemorySizeTelemetryEvent,
  type MemoryTokenTelemetryEvent,
} from "./size-reminder.js";

function makeHarness(overrides: Partial<MemoryReminderOptions> = {}) {
  const deliveries: Array<{ agentId: string; id: string; text: string }> = [];
  const sizeTelemetry: MemorySizeTelemetryEvent[] = [];
  const tokenTelemetry: MemoryTokenTelemetryEvent[] = [];
  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const reminder = new MemoryReminder({
    deliver: (agentId, msg) => {
      deliveries.push({ agentId, ...msg });
      return true;
    },
    onSizeTelemetry: (ev) => sizeTelemetry.push(ev),
    onTokenTelemetry: (ev) => tokenTelemetry.push(ev),
    onLog: (level, msg, fields) => logs.push({ level, msg, fields }),
    ...overrides,
  });
  return { reminder, deliveries, sizeTelemetry, tokenTelemetry, logs };
}

describe("memory reminder formatters & prompts", () => {
  it("formats sizes and token milestones and anchors all 3 prompts to ./memory.md without Red Lines exemption", () => {
    expect(formatMemorySizeKiB(0)).toBe("0.0 KiB");
    expect(formatMemorySizeKiB(-10)).toBe("0.0 KiB");
    expect(formatMemorySizeKiB(Number.NaN)).toBe("0.0 KiB");
    expect(formatMemorySizeKiB(MEMORY_SIZE_REMINDER_THRESHOLD_BYTES)).toBe("16.0 KiB");
    expect(formatMemorySizeKiB(MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1)).toBe("16.1 KiB");
    expect(formatMemorySizeKiB(2_049, 2_048)).toBe("2.1 KiB");
    expect(buildMemorySizeReminderPrompt(2_049, 2_048)).toContain("2.1 KiB (target <= 2 KiB)");

    expect(formatTokenMilestone(0)).toBe("0");
    expect(formatTokenMilestone(500)).toBe("500");
    expect(formatTokenMilestone(200_000)).toBe("200k");
    expect(formatTokenMilestone(250_500)).toBe("250.5k");

    const sizePrompt = buildMemorySizeReminderPrompt(19_866);
    expect(sizePrompt).toBe(
      "[Memory Size Reminder] Your `./memory.md` is now 19.4 KiB (target <= 16 KiB); "
      + "read `@alook-memory.md` to deduplicate/trim stale or redundant entries and move multi-step detail into `experiences/` "
      + "(no need to reply).",
    );
    const mainPrompt = buildMainMemoryTokenReminderPrompt(200_000);
    expect(mainPrompt).toBe(
      "[Memory Reminder] 200k new tokens in this session. "
      + "You MUST re-read `./memory.md` (and matching `experiences/`) now so you do not forget "
      + "rules or preferences. Re-reading memory takes only a moment; skipping it and building "
      + "something nobody wants defeats the whole purpose. Clean up stale, duplicate, or useless "
      + "entries (no need to reply to this reminder).",
    );
    const clonePrompt = buildCloneMemoryTokenReminderPrompt(400_000);
    expect(clonePrompt).toBe(
      "[Memory Compliance Reminder] 400k new tokens in this session. "
      + "You MUST re-read `./memory.md` (and matching `experiences/`) now so you do not forget "
      + "rules or preferences. Re-reading memory takes only a moment; skipping it and building "
      + "something nobody wants defeats the whole purpose. Do not edit memory directly—report "
      + "needed updates to the main bot in `/.local/clones` (no need to reply to this reminder).",
    );
    for (const p of [sizePrompt, mainPrompt, clonePrompt]) {
      expect(p).toContain("`./memory.md`");
      expect(p).not.toContain("preserving");
      expect(p).not.toContain("Red Lines");
    }
    expect(mainPrompt).not.toContain("KiB");
    expect(clonePrompt.toLowerCase()).not.toContain("clean up");
  });
});

describe("TokenMilestoneCounter", () => {
  it("ignores cache/invalid usage, skips 100k/300k, triggers 200k/400k/600k, and collapses multi-step jumps", () => {
    expect(DEFAULT_MEMORY_TOKEN_REMINDER_START).toBe(200_000);
    expect(DEFAULT_MEMORY_TOKEN_REMINDER_STEP).toBe(200_000);
    const c = new TokenMilestoneCounter();

    expect(c.observe({ input: 0, output: 0, cache: 500_000, cacheRead: 500_000, cacheWrite: 100_000 })).toBeNull();
    expect(c.observe({ input: -50, output: Number.NaN, cache: 0 })).toBeNull();
    expect(c.observe({ input: 100_000, output: 0, cache: 900_000 })).toBeNull();
    expect(c.observe({ input: 99_999, output: 0, cache: 0 })).toBeNull();
    expect(c.peek()).toBeNull();

    // Crossing 200k -> pending 200k; committing advances threshold to 400k.
    expect(c.observe({ input: 1, output: 0, cache: 0 })).toBe(200_000);
    expect(c.observe({ input: 50_000, output: 0, cache: 0 })).toBeNull();
    expect(c.peek()).toBe(200_000);
    c.commit(200_000);
    expect(c.peek()).toBeNull();

    // Crossing 300k must NOT trigger a second reminder; 400k triggers next.
    expect(c.observe({ input: 50_000, output: 0, cache: 0 })).toBeNull();
    expect(c.observe({ input: 99_999, output: 0, cache: 0 })).toBeNull();
    expect(c.peek()).toBeNull();
    expect(c.observe({ input: 1, output: 0, cache: 0 })).toBe(400_000);
    c.commit(400_000);
    expect(c.peek()).toBeNull();

    // Single jump across 600k and 800k collapses to 800k.
    expect(c.observe({ input: 300_000, output: 100_000, cache: 0 })).toBe(800_000);
    c.commit(800_000);
    expect(c.peek()).toBeNull();

    // Reverting 800k restores pending 800k; stale revert after committing 1000k is ignored.
    c.revert(800_000);
    expect(c.peek()).toBe(800_000);
    c.commit(800_000);
    expect(c.observe({ input: 100_000, output: 0, cache: 0 })).toBeNull();
    expect(c.observe({ input: 100_000, output: 0, cache: 0 })).toBe(1_000_000);
    c.commit(1_000_000);
    c.revert(800_000);
    expect(c.peek()).toBeNull();
  });

  it("deduplicates by TokenUsageIdentity with bounded FIFO eviction, ignores whitespace sources, and resets on session change", () => {
    const c = new TokenMilestoneCounter(200_000, 200_000);
    c.observeSession("   ");
    c.observeSession("sess-1");
    const ts = "2026-01-01T00:00:00.000Z";
    const id = (source: string, index: number) => ({ source, index, occurredAt: ts });
    expect(c.observe({ input: 150_000, output: 0, cache: 0 }, id("codex", 0))).toBeNull();
    expect(c.observe({ input: 150_000, output: 0, cache: 0 }, id("codex", 0))).toBeNull();
    // Blank source does not dedup; distinct index counts.
    expect(c.observe({ input: 25_000, output: 0, cache: 0 }, id(" ", 0))).toBeNull();
    expect(c.observe({ input: 25_000, output: 0, cache: 0 }, id("codex", 1))).toBe(200_000);

    // Same sessionId preserves counter; new sessionId resets cleanly.
    c.observeSession("sess-1");
    expect(c.peek()).toBe(200_000);
    c.observeSession("sess-2");
    expect(c.peek()).toBeNull();

    // FIFO eviction beyond 4,096 distinct identities stays bounded without breaking tracking.
    const bounded = new TokenMilestoneCounter(50_000, 10_000);
    for (let i = 0; i < 4_100; i += 1) {
      bounded.observe({ input: 1, output: 0, cache: 0 }, id("s", i));
    }
    // Index 0 was evicted; re-observing index 0 now counts again, while index 4099 is still deduped.
    expect(bounded.observe({ input: 50_000, output: 0, cache: 0 }, id("s", 4099))).toBeNull();
    expect(bounded.observe({ input: 50_000, output: 0, cache: 0 }, id("s", 0))).toBe(50_000);
  });
});

describe("MemoryReminder", () => {
  it("enforces exact 16384 vs 16385 threshold, zero-cooldown continuous reminding, and 3-turn zero-progress circuit breaker", () => {
    let eligible = true;
    const h = makeHarness({ canDeliver: () => eligible });
    expect(DEFAULT_MEMORY_SIZE_REMINDER_MAX_NO_PROGRESS).toBe(3);

    h.reminder.observeTurnFinish("bot-1", { sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES });
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1, sessionClosing: true });
    eligible = false;
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES + 1 });
    expect(h.deliveries).toHaveLength(0);

    eligible = true;
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 25 * 1024 });
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 21 * 1024 });
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 18 * 1024 });
    expect(h.deliveries).toHaveLength(3);
    expect(h.sizeTelemetry).toEqual([
      { surface: "memory", target: "initial", outcome: "ok", value: 25 },
      { surface: "memory", target: "repeat", outcome: "ok", value: 21 },
      { surface: "memory", target: "repeat", outcome: "ok", value: 18 },
    ]);

    // 3 consecutive zero-progress reminder turns pause self-chaining; next real turn resumes.
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 18 * 1024 });
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 18 * 1024 });
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 18 * 1024 });
    expect(h.deliveries).toHaveLength(5);
    expect(h.logs.some((l) => l.msg.includes("consecutive zero-progress"))).toBe(true);
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 18 * 1024 });
    expect(h.deliveries).toHaveLength(6);

    // Settling pendingReminderTurn when !canDeliver avoids false pause on next real turn.
    eligible = false;
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 18 * 1024 });
    eligible = true;
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 18 * 1024 });
    expect(h.deliveries).toHaveLength(7);

    // Trimming <= 16 KiB or deletion clears state immediately -> regrowth starts as initial.
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: MEMORY_SIZE_REMINDER_THRESHOLD_BYTES });
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 20 * 1024 });
    expect(h.sizeTelemetry.at(-1)).toEqual({ surface: "memory", target: "initial", outcome: "ok", value: 20 });
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: null });
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 20 * 1024 });
    expect(h.sizeTelemetry.at(-1)).toEqual({ surface: "memory", target: "initial", outcome: "ok", value: 20 });
  });

  it("latches main-bot token milestones while busy, prioritizes size reminder, and gates post-turn usage", () => {
    let idle = false;
    const h = makeHarness({ canDeliver: () => idle });

    // During a busy turn, crossing 200k latches without firing mid-turn.
    h.reminder.observeMainSession("bot-1", "s1");
    h.reminder.observeTurnStart("bot-1");
    h.reminder.observeTokenUsage("bot-1", { input: 210_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(0);

    // Interrupted/failed turn (cancelPending) must NOT flush even after session becomes idle.
    h.reminder.cancelPending("bot-1");
    idle = true;
    h.reminder.observeTokenUsage("bot-1", { input: 10_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(0);

    // Clean idle turn with memory.md > 16 KiB sends size reminder first and keeps 200k latched for next clean turn.
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 20 * 1024 });
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.id).toContain(":memory-size:");

    // Next clean idle turn under 16 KiB flushes the latched 200k token reminder.
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 8 * 1024 });
    expect(h.deliveries).toHaveLength(2);
    expect(h.deliveries[1]!.text).toContain("[Memory Reminder] 200k new tokens");

    // Reaching 300k does NOT trigger; post-turn_end terminal token_usage crossing 400k flushes immediately.
    h.reminder.observeTokenUsage("bot-1", { input: 80_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(2);
    h.reminder.observeTokenUsage("bot-1", { input: 100_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(3);
    expect(h.deliveries[2]!.text).toContain("400k new tokens");

    // clearSession resets token counter and suppresses idle flush until next clean turn.
    h.reminder.clearSession("bot-1");
    h.reminder.observeTokenUsage("bot-1", { input: 200_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(3);
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 4 * 1024 });
    expect(h.deliveries).toHaveLength(4);
    expect(h.deliveries[3]!.text).toContain("200k new tokens");

    // clearAgent and stop() cleanly drop state and ignore further events.
    h.reminder.clearAgent("bot-1");
    h.reminder.stop();
    h.reminder.observeMainSession("bot-1", "s2");
    h.reminder.observeTurnStart("bot-1");
    h.reminder.observeTokenUsage("bot-1", { input: 300_000, output: 0, cache: 0 });
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 24 * 1024 });
    expect(h.deliveries).toHaveLength(4);
  });

  it("handles delivery rejections/throws fail-open with scrubbed logs and WAE-valid size & token telemetry", () => {
    let mode: "reject" | "throw_secret" | "throw_raw" | "ok" = "reject";
    let throwTelemetry = false;
    const h = makeHarness({
      thresholdBytes: 0,
      maxConsecutiveNoProgress: -1,
      startTokens: 0,
      stepTokens: -5,
      deliver: () => {
        if (mode === "throw_secret") throw new Error(`boom\nBearer secretTok123 aac_key999 ${"x".repeat(220)}`);
        if (mode === "throw_raw") throw "raw-failure";
        return mode === "ok";
      },
      onSizeTelemetry: (ev) => {
        h.sizeTelemetry.push(ev);
        if (throwTelemetry) throw new Error("telemetry broke");
      },
      onTokenTelemetry: (ev) => {
        h.tokenTelemetry.push(ev);
        if (throwTelemetry) throw new Error("telemetry broke");
      },
    });

    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 40 * 1024 });
    expect(h.sizeTelemetry[0]).toEqual({
      surface: "memory",
      target: "initial",
      outcome: "error",
      errorCode: "deliver_rejected",
      value: 40,
    });

    mode = "throw_secret";
    throwTelemetry = true;
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 40 * 1024 });
    const loggedErr = String(h.logs[1]?.fields?.error ?? "");
    expect(loggedErr).not.toContain("secretTok123");
    expect(loggedErr).not.toContain("aac_key999");
    expect(loggedErr).not.toContain("\n");
    expect(loggedErr.length).toBeLessThanOrEqual(160);

    mode = "throw_raw";
    throwTelemetry = false;
    h.reminder.observeTokenUsage("bot-1", { input: 200_000, output: 0, cache: 0 });
    expect(h.logs[2]?.fields?.error).toBe("raw-failure");
    expect(h.tokenTelemetry[0]).toEqual({
      surface: "main",
      target: "deliver",
      outcome: "error",
      errorCode: "deliver_threw",
      value: 200,
    });

    // Delivery failure did NOT commit 200k -> subsequent ok delivery fires 200k and commits.
    mode = "ok";
    h.reminder.observeTurnFinish("bot-1", { sizeBytes: 4 * 1024 });
    expect(h.tokenTelemetry[1]).toEqual({ surface: "main", target: "deliver", outcome: "ok", value: 200 });

    for (const ev of h.sizeTelemetry) {
      const parsed = parseAnalyticsEvent(
        { kind: "operation", name: "daemon.memory_size_reminder", ...ev },
        { actorId: "u_owner", clientType: "daemon", platform: "macos" },
      );
      expect(parsed).not.toBeNull();
      expect(isPrivacyOptOutExempt(parsed!.kind)).toBe(true);
      expect(parsed!.value).toBeLessThanOrEqual(ANALYTICS_PUBLIC_MAX_VALUE);
    }
    for (const ev of h.tokenTelemetry) {
      const parsed = parseAnalyticsEvent(
        { kind: "operation", name: "daemon.memory_token_reminder", ...ev },
        { actorId: "u_owner", clientType: "daemon", platform: "macos" },
      );
      expect(parsed).not.toBeNull();
      expect(isPrivacyOptOutExempt(parsed!.kind)).toBe(true);
      expect(parsed!.value).toBeLessThanOrEqual(ANALYTICS_PUBLIC_MAX_VALUE);
    }
  });
});
