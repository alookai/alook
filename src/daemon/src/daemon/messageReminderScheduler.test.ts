import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageReminderScheduler } from "./messageReminderScheduler";
import { localISOString } from "../util/localTime";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const persistenceDirs: string[] = [];
afterEach(() => { for (const dir of persistenceDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function reminderFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "reminder-persist-"));
  persistenceDirs.push(dir);
  return join(dir, "reminders.json");
}

describe("MessageReminderScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-13T12:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("replaces one agent+scope reminder while keeping other scopes independent", () => {
    const deliver = vi.fn();
    const scheduler = new MessageReminderScheduler({ deliver });
    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 1, remindAfterMs: 60_000 });
    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 2, remindAfterMs: 60_000 });
    scheduler.arm({ agentId: "a1", channel: "/s#0001/b", sentSeq: 3, remindAfterMs: 60_000 });

    vi.advanceTimersByTime(60_000);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls.map((call) => call[1].text)).toEqual([
      expect.stringContaining("/s#0001/a#2"),
      expect.stringContaining("/s#0001/b#3"),
    ]);
  });

  it("restarts the countdown when a later send replaces the exact-scope reminder", () => {
    const deliver = vi.fn();
    const scheduler = new MessageReminderScheduler({ deliver });
    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 1, remindAfterMs: 60_000 });

    vi.advanceTimersByTime(30_000);
    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 2, remindAfterMs: 60_000 });

    vi.advanceTimersByTime(30_000);
    expect(deliver).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith("a1", expect.objectContaining({
      text: expect.stringContaining("/s#0001/a#2"),
    }));
  });

  it("zero clears only the exact agent+scope reminder and is idempotent", () => {
    const deliver = vi.fn();
    const scheduler = new MessageReminderScheduler({ deliver });
    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 1, remindAfterMs: 60_000 });
    scheduler.arm({ agentId: "a1", channel: "/s#0001/b", sentSeq: 1, remindAfterMs: 60_000 });
    scheduler.arm({ agentId: "a2", channel: "/s#0001/a", sentSeq: 1, remindAfterMs: 60_000 });

    expect(
      scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 2, remindAfterMs: 0 }),
    ).toEqual({ armed: false, reason: "disabled" });
    expect(
      scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 2, remindAfterMs: 0 }),
    ).toEqual({ armed: false, reason: "disabled" });

    vi.advanceTimersByTime(60_000);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls.map((call) => [call[0], call[1].text])).toEqual([
      ["a1", expect.stringContaining("/s#0001/b#1")],
      ["a2", expect.stringContaining("/s#0001/a#1")],
    ]);
  });

  it("only a newer wake in the exact same scope cancels", () => {
    const deliver = vi.fn();
    const scheduler = new MessageReminderScheduler({ deliver });
    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 10, remindAfterMs: 60_000 });
    scheduler.observe("a1", "/s#0001/a", 10);
    scheduler.observe("a1", "/s#0001/other", 99);
    scheduler.observe("a2", "/s#0001/a", 99);
    vi.advanceTimersByTime(60_000);
    expect(deliver).toHaveBeenCalledOnce();

    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 11, remindAfterMs: 60_000 });
    scheduler.observe("a1", "/s#0001/a", 12);
    vi.advanceTimersByTime(60_000);
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("closes the send→wake→arm race with the latest observed seq", () => {
    const deliver = vi.fn();
    const scheduler = new MessageReminderScheduler({ deliver });
    scheduler.observe("a1", "/s#0001/a", 8);
    expect(
      scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 7, remindAfterMs: 60_000 }),
    ).toEqual({ armed: false, reason: "newer_message_observed" });
    vi.advanceTimersByTime(60_000);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("expires once, removes before delivery, and renders the arm time", () => {
    let scheduler: MessageReminderScheduler;
    const deliver = vi.fn((agentId: string) => {
      // Re-arming the same key during delivery proves the expired record was
      // removed before manager delivery/re-entrancy.
      scheduler.arm({ agentId, channel: "/s#0001/a", sentSeq: 5, remindAfterMs: 60_000 });
    });
    scheduler = new MessageReminderScheduler({ deliver });
    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 4, remindAfterMs: 60_000 });
    vi.advanceTimersByTime(60_000);

    expect(deliver).toHaveBeenCalledOnce();
    const prompt = deliver.mock.calls[0]![1].text;
    expect(prompt).toContain(localISOString(new Date("2026-08-13T12:00:00.000Z")));
    expect(prompt).not.toContain(localISOString(new Date("2026-08-13T12:01:00.000Z")));
    expect(prompt).toContain("/s#0001/a#4");
    expect(prompt).toContain("/s#0001/a");
    vi.advanceTimersByTime(60_000);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it("consumes the record and contains a synchronous delivery failure", () => {
    const deliver = vi.fn(() => {
      throw new Error("delivery failed");
    });
    const scheduler = new MessageReminderScheduler({ deliver });
    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 4, remindAfterMs: 60_000 });

    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
    expect(deliver).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(60_000);
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("consumes the record and handles an asynchronous delivery rejection", async () => {
    const deliver = vi.fn(() => Promise.reject(new Error("delivery rejected")));
    const scheduler = new MessageReminderScheduler({ deliver });
    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 4, remindAfterMs: 60_000 });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(deliver).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("clears one agent or the whole daemon without firing timers", () => {
    const deliver = vi.fn();
    const scheduler = new MessageReminderScheduler({ deliver });
    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 1, remindAfterMs: 60_000 });
    scheduler.arm({ agentId: "a2", channel: "/s#0001/a", sentSeq: 1, remindAfterMs: 60_000 });
    scheduler.clearAgent("a1");
    vi.advanceTimersByTime(60_000);
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith("a2", expect.any(Object));

    scheduler.arm({ agentId: "a1", channel: "/s#0001/a", sentSeq: 2, remindAfterMs: 60_000 });
    scheduler.clearAll();
    vi.advanceTimersByTime(60_000);
    expect(deliver).toHaveBeenCalledOnce();
  });

  it.each([30_000, 90_000])("restores the original deadline after %i ms offline and consumes it once", (elapsed) => {
    const filePath = reminderFile();
    const deliver = vi.fn();
    const first = new MessageReminderScheduler({ deliver, filePath });
    first.arm({ agentId: "a", channel: "/s/c", sentSeq: 7, remindAfterMs: 60_000 });
    const saved = readFileSync(filePath, "utf8");
    if (process.platform !== "win32") expect(statSync(filePath).mode & 0o777).toBe(0o600);
    first.stop();
    expect(readFileSync(filePath, "utf8")).toBe(saved);
    vi.advanceTimersByTime(elapsed);
    const second = new MessageReminderScheduler({ deliver, filePath });
    vi.advanceTimersByTime(0);
    expect(deliver).not.toHaveBeenCalled();
    second.restore();
    second.restore();
    vi.advanceTimersByTime(Math.max(0, 60_000 - elapsed));
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0][1].id).toContain(":reminder:/s/c:7:");
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual([]);
    new MessageReminderScheduler({ deliver, filePath }).restore();
    vi.advanceTimersByTime(120_000);
    expect(deliver).toHaveBeenCalledOnce();
  });

  it.each(["observe", "disable", "agent", "all"])("persists %s cancellation before restore", (action) => {
    const filePath = reminderFile();
    const deliver = vi.fn();
    const first = new MessageReminderScheduler({ deliver, filePath });
    first.arm({ agentId: "a", channel: "/s/c", sentSeq: 7, remindAfterMs: 60_000 });
    first.stop();
    const second = new MessageReminderScheduler({ deliver, filePath });
    if (action === "observe") second.observe("a", "/s/c", 8);
    if (action === "disable") second.arm({ agentId: "a", channel: "/s/c", sentSeq: 8, remindAfterMs: 0 });
    if (action === "agent") second.clearAgent("a");
    if (action === "all") second.clearAll();
    second.restore();
    new MessageReminderScheduler({ deliver, filePath }).restore();
    vi.advanceTimersByTime(120_000);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("ignores corrupt and invalid persisted reminders", () => {
    const filePath = reminderFile();
    const deliver = vi.fn();
    writeFileSync(filePath, "broken");
    expect(() => new MessageReminderScheduler({ deliver, filePath }).restore()).not.toThrow();
    writeFileSync(filePath, JSON.stringify([{ agentId: "a", remindAfterMs: -1 }, null]));
    new MessageReminderScheduler({ deliver, filePath }).restore();
    vi.advanceTimersByTime(120_000);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("tracks hasAgentReminder and skips persistence when disabling or clearing with no active reminder", () => {
    const filePath = reminderFile();
    const deliver = vi.fn();
    const scheduler = new MessageReminderScheduler({ deliver, filePath });

    expect(scheduler.hasAgentReminder("a")).toBe(false);
    expect(scheduler.arm({ agentId: "a", channel: "/s/c", sentSeq: 1, remindAfterMs: 0 })).toEqual({
      armed: false,
      reason: "disabled",
    });
    scheduler.clearAll();
    expect(existsSync(filePath)).toBe(false);

    scheduler.arm({ agentId: "a", channel: "/s/c1", sentSeq: 2, remindAfterMs: 60_000 });
    scheduler.arm({ agentId: "a", channel: "/s/c2", sentSeq: 3, remindAfterMs: 60_000 });
    expect(scheduler.hasAgentReminder("a")).toBe(true);
    expect(scheduler.hasAgentReminder("b")).toBe(false);

    expect(scheduler.arm({ agentId: "a", channel: "/s/c1", sentSeq: 4, remindAfterMs: 0 })).toEqual({
      armed: false,
      reason: "disabled",
    });
    expect(scheduler.hasAgentReminder("a")).toBe(true);
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toHaveLength(1);

    expect(scheduler.arm({ agentId: "a", channel: "/s/c2", sentSeq: 5, remindAfterMs: 0 })).toEqual({
      armed: false,
      reason: "disabled",
    });
    expect(scheduler.hasAgentReminder("a")).toBe(false);
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual([]);
  });
});
