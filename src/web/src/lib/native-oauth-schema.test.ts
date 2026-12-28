import { describe, expect, it } from "vitest"
import {
  nativeOauthExchangeSchema,
  nativeOauthProofSchema,
  nativeOauthRegistrationSchema,
} from "@alook/shared/native-oauth"
import {
  parseNativeOauthExchange,
  parseNativeOauthProof,
  parseNativeOauthRegistration,
  parseNativeOauthStartResponse,
  parseNativeOauthStatusResponse,
  parseNullableNativeOauthPendingExchange,
  parseNullableNativeOauthSnapshot,
  safeParseNativeOauthStatusResponse,
} from "./native-oauth-schema"

const ATTEMPT_ID = "a".repeat(32)
const STATE = "b".repeat(43)
const VERIFIER = "c".repeat(43)
const SHA256 = "0".repeat(64)
const CODE = "d".repeat(48)

describe("native-oauth-schema zero-zod parsers", () => {
  it("matches shared zod schemas for proof, exchange, and registration", () => {
    const proof = { attemptId: ATTEMPT_ID, state: STATE, verifier: VERIFIER }
    expect(parseNativeOauthProof(proof)).toEqual(nativeOauthProofSchema.parse(proof))

    const exchange = { ...proof, code: CODE }
    expect(parseNativeOauthExchange(exchange)).toEqual(nativeOauthExchangeSchema.parse(exchange))

    const registration = {
      attemptId: ATTEMPT_ID,
      stateHash: SHA256,
      codeChallenge: STATE,
      instanceKeyHash: SHA256,
      platform: "macos" as const,
      provider: "github" as const,
      redirectPath: "/c/me",
    }
    expect(parseNativeOauthRegistration(registration)).toEqual(
      nativeOauthRegistrationSchema.parse(registration),
    )

    const taintedRegistration = {
      ...registration,
      redirectPath: "/c?__alook_schema_update=26%3Ab1&__alook_update_budget=1",
    }
    expect(parseNativeOauthRegistration(taintedRegistration)).toEqual(
      nativeOauthRegistrationSchema.parse(taintedRegistration),
    )
    expect(parseNativeOauthRegistration(taintedRegistration).redirectPath).toBe("/c")

    expect(
      parseNullableNativeOauthSnapshot({
        attemptId: ATTEMPT_ID,
        provider: "github",
        redirectPath: "/c/me?tab=bots&__alook_schema_update=26%3Ab1&__alook_update_budget=2",
        expiresAt: 1000,
        waiting: true,
      })?.redirectPath,
    ).toBe("/c/me?tab=bots")
  })

  it("enforces strict keys, regexes, and safe redirects", () => {
    expect(() => parseNativeOauthProof({ attemptId: ATTEMPT_ID, state: STATE, verifier: VERIFIER, extra: 1 })).toThrow()
    expect(() => parseNativeOauthProof({ attemptId: "short", state: STATE, verifier: VERIFIER })).toThrow()
    expect(() => parseNullableNativeOauthSnapshot({
      attemptId: ATTEMPT_ID,
      provider: "github",
      redirectPath: "//evil.example",
      expiresAt: 1000,
      waiting: true,
    })).toThrow()
    expect(parseNullableNativeOauthSnapshot(null)).toBeNull()
    expect(parseNullableNativeOauthPendingExchange(null)).toBeNull()
    expect(parseNativeOauthStartResponse({ startUrl: "https://alook.ai/auth" })).toEqual({ startUrl: "https://alook.ai/auth" })
    expect(() => parseNativeOauthStartResponse({ startUrl: "https://alook.ai/auth", extra: true })).toThrow()
    expect(parseNativeOauthStatusResponse({ status: "expired", failure: "access_denied" })).toEqual({
      status: "expired",
      failure: "access_denied",
    })
    expect(safeParseNativeOauthStatusResponse({ status: "bogus" })).toBeNull()
  })
})
