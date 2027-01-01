import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import { ApiError, getErrorMessage } from "@/lib/errors"
import { FRIENDS_ERROR_MAP, INVITE_ERROR_MAP } from "./social-error-map"

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("INVITE_ERROR_MAP and FRIENDS_ERROR_MAP", () => {
  it("resolves every invite domain code lazily across locales without leaking raw server prose", () => {
    const cases: Array<[string, number, () => string]> = [
      ["invite_already_member", 400, () => m.community_social_err_invite_already_member()],
      ["invite_expired", 410, () => m.community_social_invite_expired_or_invalid()],
      ["invite_invalid_or_expired", 400, () => m.community_social_invite_expired_or_invalid()],
      ["invite_join_rate_limited", 429, () => m.errors_core_rate_limited()],
      ["invite_max_uses_reached", 410, () => m.community_social_err_invite_max_uses()],
      ["invite_not_found", 404, () => m.community_social_invite_expired_or_invalid()],
      ["server_banned", 403, () => m.community_shell_invite_err_banned()],
      ["server_not_found", 404, () => m.community_social_err_server_not_found()],
    ]

    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })
      for (const [domainCode, status, expected] of cases) {
        const err = new ApiError("raw server error", status, undefined, "/api/community/invites", {
          domainCode,
        })
        expect(getErrorMessage(err, "fallback", INVITE_ERROR_MAP)).toBe(expected())
      }
    }
  })

  it("resolves every friend domain code lazily across locales without leaking raw server prose", () => {
    const cases: Array<[string, number, () => string]> = [
      ["already_friends", 409, () => m.community_social_err_already_friends()],
      ["already_resolved", 409, () => m.community_social_err_already_resolved()],
      ["blocked", 403, () => m.errors_core_blocked()],
      ["cannot_friend_self", 400, () => m.community_social_err_cannot_friend_self()],
      ["cannot_remove_household_bot", 403, () => m.community_social_err_cannot_remove_household_bot()],
      ["forbidden", 403, () => m.errors_core_no_permission()],
      ["friend_accept_forbidden", 403, () => m.errors_core_no_permission()],
      ["friend_cancel_forbidden", 403, () => m.errors_core_no_permission()],
      ["friend_owner_approval_required", 403, () => m.community_social_err_owner_approval_required()],
      ["friend_request_already_sent", 409, () => m.community_social_err_request_already_sent()],
      ["friend_request_not_pending", 400, () => m.community_social_err_request_not_pending()],
      ["friendship_not_found", 404, () => m.community_social_err_friendship_not_found()],
      ["friendship_not_participant", 403, () => m.errors_core_no_permission()],
      ["user_not_found", 404, () => m.community_social_err_user_not_found()],
    ]

    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })
      for (const [domainCode, status, expected] of cases) {
        const err = new ApiError("raw server error", status, undefined, "/api/community/friends", {
          domainCode,
        })
        expect(getErrorMessage(err, "fallback", FRIENDS_ERROR_MAP)).toBe(expected())
      }
    }
  })
})
