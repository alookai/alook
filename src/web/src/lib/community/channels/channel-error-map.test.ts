import { afterEach, describe, expect, it } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { ApiError, formatApiError } from "@/lib/errors"
import { CHANNEL_ERROR_MAP } from "./channel-error-map"

function makeChannelApiError(
  domainCode: string,
  params?: Record<string, string | number | boolean>,
  status = 400,
) {
  return new ApiError("raw channel error", status, undefined, undefined, {
    domainCode,
    ...(params ? { params } : {}),
  })
}

describe("CHANNEL_ERROR_MAP", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("localizes all channel domain codes in en and zh-CN with params and reused keys", () => {
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })

      const fmt = (
        code: string,
        params?: Record<string, string | number | boolean>,
        status = 400,
      ) => formatApiError(makeChannelApiError(code, params, status), "fallback", CHANNEL_ERROR_MAP).message

      expect(fmt("channel_name_exists", undefined, 409)).toBe(m.community_channels_err_name_exists())
      expect(fmt("channel_name_length", { max: 48 })).toBe(m.community_channels_err_name_length({ max: 48 }))
      expect(fmt("channel_topic_too_long", { max: 256 }))
        .toBe(m.community_channels_err_topic_too_long({ max: 256 }))
      expect(fmt("forum_tag_too_long", { max: 32 }))
        .toBe(m.community_channels_err_forum_tag_too_long({ max: 32 }))
      expect(fmt("group_full", { max: 20 }, 409))
        .toBe(m.community_channels_group_member_limit({ max: 20 }))
      expect(fmt("group_last_member")).toBe(m.community_channels_group_leave_last_member())
      expect(fmt("message_already_pinned", undefined, 409))
        .toBe(m.community_channels_err_already_pinned())
      expect(fmt("channel_privacy_boundary")).toBe(m.community_channels_err_privacy_boundary())

      for (const [code, resolver] of Object.entries(CHANNEL_ERROR_MAP)) {
        const rendered = resolver()
        expect(rendered.length, `${locale}:${code}`).toBeGreaterThan(0)
        expect(rendered, `${locale}:${code}`).not.toContain("undefined")
      }
    }
  })

  it("defers core codes and unknown codes to core error handling and caller fallback", () => {
    setLocale("zh-CN", { reload: false })
    const blocked = makeChannelApiError("blocked", undefined, 403)
    expect(formatApiError(blocked, "fallback", CHANNEL_ERROR_MAP).message).toBe(m.errors_core_blocked())
    const unknown = makeChannelApiError("unknown_channel_code", undefined, 400)
    expect(formatApiError(unknown, "fallback", CHANNEL_ERROR_MAP).message).toBe("fallback")
  })
})
