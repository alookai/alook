import { describe, expect, it } from "vitest";
import {
  nativeOauthFailureCodeSchema,
  nativeOauthPlatformSchema,
  nativeOauthProviderSchema,
  nativeOauthRegistrationSchema,
  nativeOauthExchangeSchema,
  nativeOauthProofSchema,
  nativeOauthStatusDigestSchema,
  nativeOauthStatusRequestSchema,
} from "./native-oauth-contract";

describe("native OAuth wire contract", () => {
  it("accepts only the supported providers, platforms and callback failures", () => {
    expect(nativeOauthProviderSchema.options).toEqual(["github", "google", "apple"]);
    expect(nativeOauthPlatformSchema.options).toEqual(["macos", "windows", "linux", "ios", "android"]);
    expect(nativeOauthFailureCodeSchema.options).toEqual(["access_denied", "provider_error", "oauth_callback_failed", "start_failed", "invalid_handoff"]);
    for (const schema of [nativeOauthProviderSchema, nativeOauthPlatformSchema, nativeOauthFailureCodeSchema]) expect(schema.safeParse("unknown").success).toBe(false);
  });
  it("parses registration, proof, and status digest boundaries and rejects extra fields", () => {
    const registration = { attemptId: "a".repeat(22), stateHash: "a".repeat(64), codeChallenge: "b".repeat(43), instanceKeyHash: "c".repeat(64), platform: "ios", provider: "apple", redirectPath: "/c/me" };
    expect(nativeOauthRegistrationSchema.parse(registration)).toEqual(registration);
    for (const extra of [{ provider: "unknown" }, { platform: "unknown" }, { extra: true }, { redirectPath: "https://outside.test" }]) expect(nativeOauthRegistrationSchema.safeParse({ ...registration, ...extra }).success).toBe(false);
    const proof = { attemptId: registration.attemptId, state: "s".repeat(43), verifier: "v".repeat(43) };
    expect(nativeOauthProofSchema.parse(proof)).toEqual(proof);
    expect(nativeOauthExchangeSchema.parse({ ...proof, code: "x".repeat(32) }).code).toBe("x".repeat(32));
    expect(nativeOauthProofSchema.safeParse({ ...proof, code: "x".repeat(32) }).success).toBe(false);
    const digest = { attemptId: registration.attemptId, stateHash: registration.stateHash, codeChallenge: registration.codeChallenge };
    expect(nativeOauthStatusDigestSchema.parse(digest)).toEqual(digest);
    expect(nativeOauthStatusRequestSchema.parse(proof)).toEqual(proof);
    expect(nativeOauthStatusRequestSchema.parse(digest)).toEqual(digest);
    expect(nativeOauthStatusRequestSchema.safeParse({ ...digest, state: proof.state }).success).toBe(false);
    expect(nativeOauthStatusDigestSchema.safeParse({ ...digest, extra: true }).success).toBe(false);
  });

  it("strips internal service-worker update query params from registration redirectPath", () => {
    const base = {
      attemptId: "a".repeat(22),
      stateHash: "a".repeat(64),
      codeChallenge: "b".repeat(43),
      instanceKeyHash: "c".repeat(64),
      platform: "macos" as const,
      provider: "github" as const,
    };
    const bare = nativeOauthRegistrationSchema.parse({
      ...base,
      redirectPath: "/c?__alook_schema_update=26%3Ab1&__alook_update_budget=1",
    });
    expect(bare.redirectPath).toBe("/c");

    const mixed = nativeOauthRegistrationSchema.parse({
      ...base,
      redirectPath: "/c/me?tab=bots&__alook_schema_update=26%3Ab1&__alook_update_budget=2",
    });
    expect(mixed.redirectPath).toBe("/c/me?tab=bots");

    expect(
      nativeOauthRegistrationSchema.safeParse({
        ...base,
        redirectPath: "https://evil.example/c?__alook_schema_update=1",
      }).success,
    ).toBe(false);
  });
});
