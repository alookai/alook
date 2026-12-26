import {
  ANALYTICS_PUBLIC_MAX_VALUE,
  isPrivacyOptOutExempt,
  parseAnalyticsEvent,
} from "@alook/shared/analytics";
import { describe, expect, it } from "vitest";
import {
  buildCloneMemoryTokenReminderPrompt,
  buildMainMemoryTokenReminderPrompt,
  DEFAULT_MEMORY_TOKEN_REMINDER_START,
  DEFAULT_MEMORY_TOKEN_REMINDER_STEP,
  formatTokenMilestone,
  MemoryTokenReminder,
  type MemoryTokenReminderOptions,
  type MemoryTokenTelemetryEvent,
} from "./token-reminder.js";

function makeHarness(overrides: Partial<MemoryTokenReminderOptions> = {}) {
  const deliveries: Array<{ agentId: string; id: string; text: string }> = [];
  const telemetry: MemoryTokenTelemetryEvent[] = [];
  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const reminder = new MemoryTokenReminder({
    deliverMain: (agentId, msg) => {
      deliveries.push({ agentId, ...msg });
      return true;
    },
    onTelemetry: (ev) => telemetry.push(ev),
    onLog: (level, msg, fields) => logs.push({ level, msg, fields }),
    ...overrides,
  });
  return { reminder, deliveries, telemetry, logs };
}

describe("formatTokenMilestone & memory token reminder prompts", () => {
  it("formats milestones cleanly and builds distinct main vs clone prompts without size target or Red Lines exemption", () => {
    expect(DEFAULT_MEMORY_TOKEN_REMINDER_START).toBe(200_000);
    expect(DEFAULT_MEMORY_TOKEN_REMINDER_STEP).toBe(100_000);
    expect(formatTokenMilestone(0)).toBe("0");
    expect(formatTokenMilestone(-5)).toBe("0");
    expect(formatTokenMilestone(500)).toBe("500");
    expect(formatTokenMilestone(1_500)).toBe("1.5k");
    expect(formatTokenMilestone(200_000)).toBe("200k");
    expect(formatTokenMilestone(300_000)).toBe("300k");

    const mainPrompt = buildMainMemoryTokenReminderPrompt(200_000);
    expect(mainPrompt).toBe(
      "[Memory Reminder] 200k new tokens in this session. "
      + "Re-check `./memory.md` and matching `experiences/` to keep following your memory, "
      + "and clean up stale, duplicate, or useless entries (no need to reply to this reminder).",
    );
    expect(mainPrompt).not.toContain("KiB");
    expect(mainPrompt).not.toContain("preserving");
    expect(mainPrompt).not.toContain("Red Lines");

    const clonePrompt = buildCloneMemoryTokenReminderPrompt(300_000);
    expect(clonePrompt).toBe(
      "[Memory Compliance Reminder] 300k new tokens in this session. "
      + "Re-check `./memory.md` and matching `experiences/` to keep following your memory. "
      + "Do not edit memory directly—report needed updates to the main bot in `/.local/clones` "
      + "(no need to reply to this reminder).",
    );
    expect(clonePrompt).not.toContain("clean up");
    expect(clonePrompt).not.toContain("preserving");
    expect(clonePrompt).not.toContain("Red Lines");
  });
});

describe("MemoryTokenReminder — main bot", () => {
  it("ignores cache tokens, skips 100k, fires at 200k/300k/400k, collapses multi-step jumps, and resets on clearMain", async () => {
    const h = makeHarness();

    // Massive cache tokens with zero non-cached input+output do not count.
    await h.reminder.observeMainTokenUsage("bot-1", { input: 0, output: 0, cache: 900_000, cacheRead: 900_000, cacheWrite: 0 });
    await h.reminder.observeMainTokenUsage("bot-1", { input: null, output: null, cache: 500_000 });
    await h.reminder.observeMainTokenUsage("bot-1", { input: -100, output: Number.NaN, cache: null });
    expect(h.deliveries).toHaveLength(0);

    // 100k and 199,999 non-cached tokens do NOT trigger (starts at 200k).
    await h.reminder.observeMainTokenUsage("bot-1", { input: 80_000, output: 20_000, cache: 400_000 });
    await h.reminder.observeMainTokenUsage("bot-1", { input: 99_999, output: 0, cache: 100_000 });
    expect(h.deliveries).toHaveLength(0);

    // Crossing 200k triggers 200k reminder once.
    await h.reminder.observeMainTokenUsage("bot-1", { input: 1, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.text).toContain("200k new tokens");

    // 299,999 still quiet; 300k triggers 300k.
    await h.reminder.observeMainTokenUsage("bot-1", { input: 99_999, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(1);
    await h.reminder.observeMainTokenUsage("bot-1", { input: 1, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(2);
    expect(h.deliveries[1]!.text).toContain("300k new tokens");

    // Single large jump (+250k -> 550k) collapses to ONE 500k reminder and advances next threshold to 600k.
    await h.reminder.observeMainTokenUsage("bot-1", { input: 200_000, output: 50_000, cache: 0 });
    expect(h.deliveries).toHaveLength(3);
    expect(h.deliveries[2]!.text).toContain("500k new tokens");
    await h.reminder.observeMainTokenUsage("bot-1", { input: 49_999, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(3);
    await h.reminder.observeMainTokenUsage("bot-1", { input: 1, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(4);
    expect(h.deliveries[3]!.text).toContain("600k new tokens");

    // Session reset clears counter back to 0 -> 150k quiet, 200k fires 200k again.
    h.reminder.clearMain("bot-1");
    await h.reminder.observeMainTokenUsage("bot-1", { input: 150_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(4);
    await h.reminder.observeMainTokenUsage("bot-1", { input: 50_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(5);
    expect(h.deliveries[4]!.text).toContain("200k new tokens");

    // observeMainSession preserves counter on same sessionId and resets when backend starts a new sessionId.
    h.reminder.observeMainSession("bot-1", "sess-a");
    await h.reminder.observeMainTokenUsage("bot-1", { input: 90_000, output: 0, cache: 0 });
    h.reminder.observeMainSession("bot-1", "sess-a");
    await h.reminder.observeMainTokenUsage("bot-1", { input: 10_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(6);
    expect(h.deliveries[5]!.text).toContain("300k new tokens");
    h.reminder.observeMainSession("bot-1", "sess-b");
    await h.reminder.observeMainTokenUsage("bot-1", { input: 150_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(6);
    await h.reminder.observeMainTokenUsage("bot-1", { input: 50_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(7);
    expect(h.deliveries[6]!.text).toContain("200k new tokens");
  });

  it("delivers follow-up milestone immediately when crossed mid-flight and ignores whitespace-only identity source", async () => {
    let resolveFirst!: (ok: boolean) => void;
    let call = 0;
    const h = makeHarness({
      deliverMain: (_agentId, msg) => {
        call += 1;
        h.deliveries.push({ agentId: "bot-1", ...msg });
        if (call === 1) return new Promise<boolean>((resolve) => { resolveFirst = resolve; });
        return true;
      },
    });
    const p1 = h.reminder.observeMainTokenUsage(
      "bot-1",
      { input: 200_000, output: 0, cache: 0 },
      { source: "   ", index: 0, occurredAt: "2026-12-26T12:00:00Z" },
    );
    await h.reminder.observeMainTokenUsage(
      "bot-1",
      { input: 110_000, output: 0, cache: 0 },
      { source: "   ", index: 0, occurredAt: "2026-12-26T12:00:01Z" },
    );
    expect(h.deliveries).toHaveLength(1);
    resolveFirst(true);
    await p1;
    expect(h.deliveries).toHaveLength(2);
    expect(h.deliveries[1]!.text).toContain("300k new tokens");
  });

  it("deduplicates replayed TokenUsageIdentity records and preserves pending milestone on ineligible or failed delivery", async () => {
    let eligible = false;
    let mode: "reject" | "throw_secret" | "ok" = "reject";
    let throwTelemetry = false;
    const h = makeHarness({
      canDeliverMain: () => eligible,
      deliverMain: (_agentId, msg) => {
        if (mode === "throw_secret") throw new Error(`fail\nBearer secretXYZ ${"z".repeat(200)}`);
        if (mode === "reject") return false;
        h.deliveries.push({ agentId: "bot-1", ...msg });
        return true;
      },
      onTelemetry: (ev) => {
        h.telemetry.push(ev);
        if (throwTelemetry) throw new Error("telemetry broke");
      },
    });

    // Replayed identity is ignored; out-of-order and adjacent indices merge cleanly.
    const id0 = { source: "agy:s1", index: 0, occurredAt: "2026-12-26T12:00:00Z" };
    const id2 = { source: "agy:s1", index: 2, occurredAt: "2026-12-26T12:01:00Z" };
    const id1 = { source: "agy:s1", index: 1, occurredAt: "2026-12-26T12:00:30Z" };
    await h.reminder.observeMainTokenUsage("bot-1", { input: 100_000, output: 0, cache: 0 }, id0);
    await h.reminder.observeMainTokenUsage("bot-1", { input: 100_000, output: 0, cache: 0 }, id0);
    await h.reminder.observeMainTokenUsage("bot-1", { input: 60_000, output: 0, cache: 0 }, id2);
    await h.reminder.observeMainTokenUsage("bot-1", { input: 40_000, output: 0, cache: 0 }, id1);
    await h.reminder.observeMainTokenUsage("bot-1", { input: 100_000, output: 0, cache: 0 }, id1);
    // Reached 200k while eligible=false -> suppressed without error telemetry.
    expect(h.deliveries).toHaveLength(0);
    expect(h.telemetry).toHaveLength(0);

    // Becomes eligible, first fails with reject, then throws with secret -> scrubs log, never advances threshold.
    eligible = true;
    await h.reminder.observeMainTokenUsage("bot-1", { input: 1_000, output: 0, cache: 0 });
    expect(h.telemetry[0]).toEqual({
      surface: "main",
      target: "deliver",
      outcome: "error",
      errorCode: "deliver_rejected",
      value: 200,
    });
    mode = "throw_secret";
    throwTelemetry = true;
    await h.reminder.observeMainTokenUsage("bot-1", { input: 1_000, output: 0, cache: 0 });
    const loggedErr = String(h.logs[1]?.fields?.error ?? "");
    expect(loggedErr).not.toContain("secretXYZ");
    expect(loggedErr).not.toContain("\n");
    expect(loggedErr.length).toBeLessThanOrEqual(160);

    // Once delivery succeeds, milestone 200k delivers and advances to 300k.
    mode = "ok";
    throwTelemetry = false;
    await h.reminder.observeMainTokenUsage("bot-1", { input: 1_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.text).toContain("200k new tokens");
    await h.reminder.observeMainTokenUsage("bot-1", { input: 50_000, output: 0, cache: 0 });
    expect(h.deliveries).toHaveLength(1);

    for (const ev of h.telemetry) {
      const parsed = parseAnalyticsEvent(
        { kind: "operation", name: "daemon.memory_token_reminder", ...ev },
        { actorId: "u_owner", clientType: "daemon", platform: "macos" },
      );
      expect(parsed).not.toBeNull();
      expect(isPrivacyOptOutExempt(parsed!.kind)).toBe(true);
      expect(parsed!.value).toBeLessThanOrEqual(ANALYTICS_PUBLIC_MAX_VALUE);
    }
  });

  it("deduplicates concurrent in-flight main delivery and handles cancelPendingMain/clearMain/stop mid-flight", async () => {
    let resolveDeliver: ((ok: boolean) => void) | null = null;
    let rejectDeliver: ((err: unknown) => void) | null = null;
    let calls = 0;
    const h = makeHarness({
      deliverMain: () => {
        calls += 1;
        return new Promise<boolean>((resolve, reject) => {
          resolveDeliver = resolve;
          rejectDeliver = reject;
        });
      },
    });

    const p1 = h.reminder.observeMainTokenUsage("bot-1", { input: 200_000, output: 0, cache: 0 });
    await h.reminder.observeMainTokenUsage("bot-1", { input: 50_000, output: 0, cache: 0 });
    expect(calls).toBe(1);

    h.reminder.cancelPendingMain("bot-1");
    resolveDeliver!(false);
    await p1;
    expect(h.telemetry).toHaveLength(0);
    expect(h.logs).toHaveLength(0);

    // Threshold wasn't advanced, so next usage delivers cleanly; clearMain mid-flight emits ok without leaking state.
    const p2 = h.reminder.observeMainTokenUsage("bot-1", { input: 1_000, output: 0, cache: 0 });
    h.reminder.clearMain("bot-1");
    resolveDeliver!(true);
    await p2;
    expect(h.telemetry).toHaveLength(1);

    const p3 = h.reminder.observeMainTokenUsage("bot-2", { input: 200_000, output: 0, cache: 0 });
    h.reminder.stop();
    rejectDeliver!(new Error("stopped"));
    await p3;
    expect(h.telemetry).toHaveLength(1);
    expect(h.logs).toHaveLength(0);

    await h.reminder.observeMainTokenUsage("bot-3", { input: 300_000, output: 0, cache: 0 });
    expect(calls).toBe(3);
  });
});

describe("MemoryTokenReminder — local clones", () => {
  it("tracks per-clone non-cached tokens from 200k + 100k, supports peek/commit/revert, and isolates clearClone/clearAgent", () => {
    const h = makeHarness();

    expect(h.reminder.observeCloneTokenUsage("bot-1", "Elwira#8700#1001", { input: 100_000, output: 0, cache: 500_000 })).toBeNull();
    expect(h.reminder.peekCloneReminder("bot-1", "Elwira#8700#1001")).toBeNull();

    // Crossing 200k latches pending milestone; case-insensitive handle lookup works.
    expect(h.reminder.observeCloneTokenUsage("bot-1", "Elwira#8700#1001", { input: 100_000, output: 0, cache: 0 })).toBe(200_000);
    // Further usage within same 200k band returns null (already latched at 200k).
    expect(h.reminder.observeCloneTokenUsage("bot-1", "elwira#8700#1001", { input: 50_000, output: 0, cache: 0 })).toBeNull();
    const pending = h.reminder.peekCloneReminder("bot-1", "ELWIRA#8700#1001");
    expect(pending?.milestoneTokens).toBe(200_000);
    expect(pending?.text).toContain("200k new tokens");
    expect(pending?.text).toContain("Do not edit memory directly");

    // Committing as steer advances threshold to 300k and emits WAE telemetry.
    h.reminder.commitCloneReminder("bot-1", "Elwira#8700#1001", 200_000, "steer");
    expect(h.reminder.peekCloneReminder("bot-1", "Elwira#8700#1001")).toBeNull();
    expect(h.telemetry[0]).toEqual({ surface: "clone", target: "steer", outcome: "ok", value: 200 });

    // Reverting steer restores the 200k pending reminder cleanly.
    h.reminder.revertCloneReminder("bot-1", "Elwira#8700#1001", 200_000);
    expect(h.reminder.peekCloneReminder("bot-1", "Elwira#8700#1001")?.milestoneTokens).toBe(200_000);

    // Committing as prepend after crossing 300k keeps 300k pending.
    expect(h.reminder.observeCloneTokenUsage("bot-1", "Elwira#8700#1001", { input: 60_000, output: 0, cache: 0 })).toBe(300_000);
    h.reminder.commitCloneReminder("bot-1", "Elwira#8700#1001", 200_000, "prepend");
    expect(h.reminder.peekCloneReminder("bot-1", "Elwira#8700#1001")?.milestoneTokens).toBe(300_000);
    h.reminder.commitCloneReminder("bot-1", "Elwira#8700#1001", 300_000, "prepend");
    expect(h.reminder.peekCloneReminder("bot-1", "Elwira#8700#1001")).toBeNull();
    expect(h.telemetry[2]).toEqual({ surface: "clone", target: "prepend", outcome: "ok", value: 300 });

    // Stale revert for superseded 200k milestone after 300k was committed must NOT regress nextThreshold or re-fire.
    h.reminder.revertCloneReminder("bot-1", "Elwira#8700#1001", 200_000);
    expect(h.reminder.peekCloneReminder("bot-1", "Elwira#8700#1001")).toBeNull();

    // Independent clone under same agent & clearClone / clearAgent isolation.
    expect(h.reminder.observeCloneTokenUsage("bot-1", "Elwira#8700#1002", { input: 200_000, output: 0, cache: 0 })).toBe(200_000);
    h.reminder.clearClone("bot-1", "Elwira#8700#1001");
    expect(h.reminder.peekCloneReminder("bot-1", "Elwira#8700#1002")?.milestoneTokens).toBe(200_000);
    h.reminder.clearAgent("bot-1");
    expect(h.reminder.peekCloneReminder("bot-1", "Elwira#8700#1002")).toBeNull();

    for (const ev of h.telemetry) {
      const parsed = parseAnalyticsEvent(
        { kind: "operation", name: "daemon.memory_token_reminder", ...ev },
        { actorId: "u_owner", clientType: "daemon", platform: "macos" },
      );
      expect(parsed).not.toBeNull();
      expect(isPrivacyOptOutExempt(parsed!.kind)).toBe(true);
    }
  });
});
