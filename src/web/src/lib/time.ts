import { common_time_days_ago } from "#paraglide/messages/common_time_days_ago";
import { common_time_hours_ago } from "#paraglide/messages/common_time_hours_ago";
import { common_time_just_now } from "#paraglide/messages/common_time_just_now";
import { common_time_minutes_ago } from "#paraglide/messages/common_time_minutes_ago";
import { common_time_never } from "#paraglide/messages/common_time_never";
import { getLocale } from "#paraglide/runtime";

const SHORT_DATE_UTC_FMT = new Map<string, Intl.DateTimeFormat>();

function getShortDateUtcFormatter(): Intl.DateTimeFormat {
  const locale = getLocale();
  let fmt = SHORT_DATE_UTC_FMT.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
    SHORT_DATE_UTC_FMT.set(locale, fmt);
  }
  return fmt;
}

export function relativeTime(dateStr: string): string {
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return "";
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return common_time_just_now();
  if (diffMin < 60) return common_time_minutes_ago({ count: String(diffMin) });
  const diffHrs = Math.floor(diffMin / 60);
  if (diffHrs < 24) return common_time_hours_ago({ count: String(diffHrs) });
  const diffDays = Math.floor(diffHrs / 24);
  if (diffDays < 7) return common_time_days_ago({ count: String(diffDays) });
  return getShortDateUtcFormatter().format(date);
}

export function timeAgo(dateStr: string | null): string {
  if (!dateStr) return common_time_never();
  return relativeTime(dateStr);
}
