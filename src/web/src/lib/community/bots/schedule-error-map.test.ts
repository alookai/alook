import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import { ApiError } from "@/lib/errors"
import { formatScheduleError } from "@/hooks/community/use-schedule"
import { SCHEDULE_ERROR_MAP } from "./schedule-error-map"

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("SCHEDULE_ERROR_MAP and formatScheduleError", () => {
  it("resolves every schedule domain code lazily across locales", () => {
    const cases: Array<[string, number, () => string]> = [
      ["channel_archived", 403, () => m.community_schedule_err_channel_archived()],
      ["invalid_schedule_range", 400, () => m.community_schedule_err_invalid_range()],
      ["schedule_creator_bot_only", 403, () => m.errors_core_no_permission()],
      ["schedule_event_not_found", 404, () => m.community_schedule_err_event_not_found()],
      ["schedule_limit_reached", 409, () => m.community_schedule_err_limit_reached()],
      ["schedule_source_forbidden", 403, () => m.errors_core_no_permission()],
      ["schedule_source_message_not_found", 404, () => m.community_schedule_err_source_not_found()],
      ["schedule_source_not_found", 404, () => m.community_schedule_err_source_not_found()],
      ["server_read_only", 403, () => m.community_schedule_err_server_read_only()],
    ]

    expect(Object.keys(SCHEDULE_ERROR_MAP).sort()).toEqual(cases.map(([code]) => code).sort())

    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })
      for (const [domainCode, status, expected] of cases) {
        const err = new ApiError("raw schedule error", status, undefined, "/api/community/schedule/events", {
          domainCode,
        })
        expect(formatScheduleError(err, m.community_schedule_load_error())).toBe(expected())
      }
      expect(formatScheduleError(new Error("opaque"), m.community_schedule_load_error())).toBe(
        m.community_schedule_load_error(),
      )
    }
  })
})
