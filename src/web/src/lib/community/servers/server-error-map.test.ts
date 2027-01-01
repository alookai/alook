import { afterEach, describe, expect, it } from "vitest"
import { MAX_SERVER_NAME_LENGTH } from "@alook/shared"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { ApiError, formatApiError } from "@/lib/errors"
import { SERVER_ERROR_MAP } from "./server-error-map"

function makeServerApiError(
  domainCode: string,
  params?: Record<string, string | number | boolean>,
  status = 400,
) {
  return new ApiError("raw server error", status, undefined, undefined, {
    domainCode,
    ...(params ? { params } : {}),
  })
}

describe("SERVER_ERROR_MAP", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("localizes all server domain codes in en and zh-CN with params and fallbacks", () => {
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })

      const fmt = (
        code: string,
        params?: Record<string, string | number | boolean>,
        status = 400,
      ) => formatApiError(makeServerApiError(code, params, status), "fallback", SERVER_ERROR_MAP).message

      expect(fmt("server_name_reserved")).toBe(m.community_settings_server_err_name_reserved())
      expect(fmt("server_name_length", { max: 32 })).toBe(m.community_settings_server_err_name_length({ max: 32 }))
      expect(fmt("server_name_length")).toContain(String(MAX_SERVER_NAME_LENGTH))
      expect(fmt("server_description_too_long", { max: 200 }))
        .toBe(m.community_settings_server_err_description_too_long({ max: 200 }))
      expect(fmt("category_limit_reached", { max: 50 }))
        .toBe(m.community_settings_server_err_category_limit_reached({ max: 50 }))
      expect(fmt("category_name_length", { max: 40 }))
        .toBe(m.community_settings_server_err_category_name_length({ max: 40 }))
      expect(fmt("ban_reason_too_long", { max: 500 }))
        .toBe(m.community_settings_server_err_ban_reason_too_long({ max: 500 }))
      expect(fmt("server_invite_limit_reached", { max: 25 }))
        .toBe(m.community_settings_server_err_invite_limit_reached({ max: 25 }))
      expect(fmt("invite_invalid_max_uses", { min: 1, max: 100 }))
        .toBe(m.community_settings_server_err_invite_invalid_max_uses({ min: 1, max: 100 }))
      expect(fmt("invite_expiry_out_of_range", { maxDays: 30 }))
        .toBe(m.community_settings_server_err_invite_expiry_out_of_range({ maxDays: 30 }))
      expect(fmt("server_owner_cannot_leave")).toBe(m.community_settings_server_err_owner_cannot_leave())
      expect(fmt("machine_offline", undefined, 409)).toBe(m.community_settings_server_err_machine_offline())

      for (const [code, resolver] of Object.entries(SERVER_ERROR_MAP)) {
        const rendered = resolver()
        expect(rendered.length, `${locale}:${code}`).toBeGreaterThan(0)
        expect(rendered, `${locale}:${code}`).not.toContain("undefined")
      }
    }
  })

  it("defers unmapped core and unknown codes to core error handling and caller fallback", () => {
    setLocale("zh-CN", { reload: false })
    const rateLimited = makeServerApiError("rate_limited", undefined, 429)
    expect(formatApiError(rateLimited, "fallback", SERVER_ERROR_MAP).message)
      .toBe(m.errors_core_rate_limited())
    const unknown = makeServerApiError("unknown_server_code", undefined, 400)
    expect(formatApiError(unknown, "fallback", SERVER_ERROR_MAP).message).toBe("fallback")
  })
})
