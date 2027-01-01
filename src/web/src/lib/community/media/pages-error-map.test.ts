import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import { ApiError } from "@/lib/errors"
import { classifyPageViewerError, formatPagesError } from "./open-artifact"
import { PAGES_ERROR_MAP } from "./pages-error-map"

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("PAGES_ERROR_MAP, formatPagesError, and classifyPageViewerError", () => {
  it("resolves every pages domain code lazily across locales", () => {
    const cases: Array<[string, number, () => string]> = [
      ["doc_content_not_found", 404, () => m.community_pages_err_not_found()],
      ["doc_etag_conflict", 409, () => m.community_pages_doc_updated_elsewhere()],
      ["doc_not_found", 404, () => m.community_pages_err_not_found()],
      ["doc_read_only", 403, () => m.community_pages_err_read_only()],
      ["page_asset_invalid_type", 415, () => m.community_pages_err_asset_invalid_type()],
      ["page_asset_limit_reached", 409, () => m.community_pages_err_asset_limit_reached()],
      ["page_asset_not_found", 404, () => m.community_pages_err_not_found()],
      ["page_asset_too_large", 413, () => m.community_pages_err_asset_too_large()],
      ["page_host_unavailable", 503, () => m.community_pages_artifact_temp_desc()],
      ["page_kv_owner_only", 403, () => m.errors_core_no_permission()],
      ["page_kv_rate_limited", 429, () => m.errors_core_rate_limited()],
      ["page_mutation_forbidden", 403, () => m.errors_core_no_permission()],
      ["page_not_found", 404, () => m.community_pages_err_not_found()],
      ["page_notify_unavailable", 403, () => m.community_pages_bridge_send_unavailable()],
      ["page_open_rate_limited", 429, () => m.errors_core_rate_limited()],
      ["page_read_only", 403, () => m.community_pages_err_read_only()],
      ["page_send_rate_limited", 429, () => m.errors_core_rate_limited()],
      ["page_send_text_required", 400, () => m.community_pages_err_send_text_required()],
      ["slide_theme_too_large", 400, () => m.community_pages_err_theme_too_large()],
    ]

    expect(Object.keys(PAGES_ERROR_MAP).sort()).toEqual(cases.map(([code]) => code).sort())

    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })
      for (const [domainCode, status, expected] of cases) {
        const err = new ApiError("raw page error", status, undefined, "/api/community/pages/p1", {
          domainCode,
        })
        expect(formatPagesError(err, m.community_pages_doc_save_error())).toBe(expected())
      }
    }
  })

  it("localizes 429 rate-limited and coded viewer errors in classifyPageViewerError", () => {
    setLocale("zh-CN", { reload: false })
    const rateErr = new ApiError("Too many Page opens", 429, undefined, "/api/community/pages/p1/viewer-token", {
      domainCode: "page_open_rate_limited",
    })
    expect(classifyPageViewerError(rateErr)).toEqual({
      kind: "error",
      title: m.community_pages_artifact_open_error_title(),
      description: m.errors_core_rate_limited(),
      retryable: true,
    })

    const upperAssetErr = new ApiError(
      "Slides deck reached maximum asset limit",
      409,
      undefined,
      "/api/community/pages/p1/assets",
      { domainCode: "PAGE_ASSET_LIMIT_REACHED" },
    )
    expect(formatPagesError(upperAssetErr, m.community_pages_slides_image_upload_error())).toBe(
      m.community_pages_err_asset_limit_reached(),
    )
  })
})
