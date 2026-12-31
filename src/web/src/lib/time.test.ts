import { common_time_days_ago } from "#paraglide/messages/common_time_days_ago";
import { common_time_hours_ago } from "#paraglide/messages/common_time_hours_ago";
import { common_time_just_now } from "#paraglide/messages/common_time_just_now";
import { common_time_minutes_ago } from "#paraglide/messages/common_time_minutes_ago";
import { common_time_never } from "#paraglide/messages/common_time_never";
import { setLocale } from "#paraglide/runtime";
import { describe, it, expect, vi, afterEach } from "vitest";
import { relativeTime, timeAgo } from "./time.js";

describe("relativeTime", () => {
  afterEach(() => {
    vi.useRealTimers();
    setLocale("en");
  });

  it("returns empty string for invalid date", () => {
    expect(relativeTime("not-a-date")).toBe("");
    expect(relativeTime("")).toBe("");
  });

  it("returns 'just now' for less than 1 minute ago", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-29T12:00:30Z"));
    expect(relativeTime("2026-05-29T12:00:00Z")).toBe("just now");
    vi.useRealTimers();
  });

  it("returns minutes ago for 1-59 minutes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-29T12:05:00Z"));
    expect(relativeTime("2026-05-29T12:00:00Z")).toBe("5m ago");
    vi.useRealTimers();
  });

  it("returns hours ago for 1-23 hours", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-29T15:00:00Z"));
    expect(relativeTime("2026-05-29T12:00:00Z")).toBe("3h ago");
    vi.useRealTimers();
  });

  it("returns days ago for 1-6 days", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-31T12:00:00Z"));
    expect(relativeTime("2026-05-29T12:00:00Z")).toBe("2d ago");
    vi.useRealTimers();
  });

  it("returns UTC formatted date for 7+ days and follows active locale", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-13T12:00:00Z"));
    expect(relativeTime("2026-08-06T04:20:00Z")).toBe("Aug 6");

    setLocale("zh-CN");
    const expectedZhDate = new Intl.DateTimeFormat("zh-CN", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date("2026-08-06T04:20:00Z"));
    expect(relativeTime("2026-08-06T04:20:00Z")).toBe(expectedZhDate);
    expect(relativeTime("2026-08-13T11:59:45Z")).toBe(common_time_just_now());
    expect(relativeTime("2026-08-13T11:55:00Z")).toBe(common_time_minutes_ago({ count: "5" }));
    expect(relativeTime("2026-08-13T09:00:00Z")).toBe(common_time_hours_ago({ count: "3" }));
    expect(relativeTime("2026-08-11T12:00:00Z")).toBe(common_time_days_ago({ count: "2" }));
    expect(timeAgo(null)).toBe(common_time_never());
    vi.useRealTimers();
  });
});

describe("timeAgo", () => {
  it("returns 'never' when given null", () => {
    expect(timeAgo(null)).toBe("never");
  });
  it("delegates to relativeTime for a real timestamp", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-29T12:05:00Z"));
    expect(timeAgo("2026-05-29T12:00:00Z")).toBe("5m ago");
    vi.useRealTimers();
  });
});
