import { auth_oauth_callback_access_denied } from "#paraglide/messages/auth_oauth_callback_access_denied"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import { authFailureParams, oauthCallbackErrorMessage } from "./auth-failure"

describe("authentication failure details", () => {
  it.each([
    ["PROVIDER_NOT_FOUND", "Provider not found", 404],
    ["INVALID_ORIGIN", "Invalid origin", 403],
    ["INVALID_OTP", "Invalid OTP", 400],
    ["OTP_EXPIRED", "OTP expired", 400],
    ["TOO_MANY_ATTEMPTS", "Too many attempts", 403],
    ["DISPOSABLE_EMAIL_NOT_ALLOWED", "Disposable email not allowed", 400],
    ["INVALID_EMAIL_DOMAIN", "Invalid email domain", 400],
    ["ACCOUNT_DELETED", "Account deleted", 403],
  ])("keeps the returned %s cause without forwarding arbitrary messages", (code, reason, status) => {
    expect(authFailureParams({ code, status, message: "private@example.test token=secret otp=123456" }))
      .toEqual({ error_code: code, error_reason: reason, http_status: String(status) })
  })

  it.each([
    ["access_denied", "ACCESS_DENIED", "Access denied"],
    ["user_cancelled_authorize", "ACCESS_DENIED", "Access denied"],
    ["state_mismatch", "STATE_MISMATCH", "State mismatch"],
    ["state_not_found", "STATE_MISMATCH", "State mismatch"],
    ["no_code", "NO_CODE", "Missing authorization code"],
    ["invalid_code", "INVALID_CODE", "Invalid authorization code"],
    ["oauth_provider_not_found", "PROVIDER_NOT_FOUND", "Provider not found"],
    ["unable_to_get_user_info", "FAILED_TO_GET_USER_INFO", "Failed to get user info"],
    ["email_not_found", "USER_EMAIL_NOT_FOUND", "User email not found"],
    ["email_not_verified", "EMAIL_NOT_VERIFIED", "Email not verified"],
    ["disposable_email_not_allowed", "DISPOSABLE_EMAIL_NOT_ALLOWED", "Disposable email not allowed"],
    ["invalid_email_domain", "INVALID_EMAIL_DOMAIN", "Invalid email domain"],
    ["account_deleted", "ACCOUNT_DELETED", "Account deleted"],
    ["account_not_linked", "ACCOUNT_NOT_LINKED", "Account not linked"],
    ["unable_to_link_account", "ACCOUNT_NOT_LINKED", "Account not linked"],
    ["signup_disabled", "SIGNUP_DISABLED", "Sign-up disabled"],
    ["unable_to_create_user", "FAILED_TO_CREATE_USER", "Failed to create user"],
    ["unable_to_create_session", "FAILED_TO_CREATE_SESSION", "Failed to create session"],
    ["internal_server_error", "INTERNAL_SERVER_ERROR", "Internal server error"],
  ])("normalizes Better Auth OAuth callback error %s to %s", (rawCode, errorCode, errorReason) => {
    expect(authFailureParams({ code: rawCode }))
      .toEqual({ error_code: errorCode, error_reason: errorReason })
  })

  it("maps known callback error codes to safe copy and never reflects arbitrary input", () => {
    expect(oauthCallbackErrorMessage("ACCESS_DENIED")).toBe("Sign-in cancelled. Try again.")
    expect(oauthCallbackErrorMessage("STATE_MISMATCH")).toBe("This sign-in attempt expired. Try again.")
    expect(oauthCallbackErrorMessage("USER_EMAIL_NOT_FOUND")).toContain("sign-in service didn't share your email")
    expect(oauthCallbackErrorMessage("DISPOSABLE_EMAIL_NOT_ALLOWED")).toBe(
      "Disposable email addresses are not allowed. Use a permanent email address or another account.",
    )
    expect(oauthCallbackErrorMessage("INVALID_EMAIL_DOMAIN")).toBe(
      "This email domain cannot receive emails. Try another sign-in method or use a different email.",
    )
    expect(oauthCallbackErrorMessage("ACCOUNT_DELETED")).toBe(
      "This account has been deleted and cannot sign in.",
    )
    expect(oauthCallbackErrorMessage("UNKNOWN_ERROR")).toBe("Couldn't complete sign-in. Try again or use email.")
    expect(oauthCallbackErrorMessage("private@example.test <script>")).toBe("Couldn't complete sign-in. Try again or use email.")
  })

  it("records rate limiting even when the response has no authentication code", () => {
    expect(authFailureParams({ status: 429, message: "private response" }))
      .toEqual({ error_code: "RATE_LIMIT_EXCEEDED", error_reason: "Too many requests", http_status: "429" })
  })

  it.each(["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource."])("recognizes browser fetch rejection: %s", message => {
    expect(authFailureParams(new TypeError(message)))
      .toEqual({ error_code: "NETWORK_ERROR", error_reason: "Network request failed" })
  })

  it("does not claim an unknown HTTP error's root cause", () => {
    expect(authFailureParams({ code: "TOKEN_SECRET", message: "https://host/?code=secret", status: 503 }))
      .toEqual({ error_code: "HTTP_ERROR", error_reason: "HTTP 503", http_status: "503" })
  })

  it.each([null, "private@example.test", new Error("token=secret"), { code: "__proto__", status: 999 }])("handles an unrecognized error without leaking its contents", error => {
    expect(authFailureParams(error))
      .toEqual({ error_code: "UNKNOWN_ERROR", error_reason: "No recognized error detail returned" })
  })

  it("resolves OAuth callback error copy dynamically without module-top-level freeze", () => {
    setLocale("zh-CN")
    expect(oauthCallbackErrorMessage("ACCESS_DENIED")).toBe(auth_oauth_callback_access_denied())
    expect(oauthCallbackErrorMessage("ACCESS_DENIED")).not.toBe("Sign-in cancelled. Try again.")
  })

  afterEach(() => {
    setLocale("en")
  })
})
