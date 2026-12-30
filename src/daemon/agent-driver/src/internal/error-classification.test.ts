import { describe, expect, it } from "vitest";
import { isRuntimeAuthError, isRuntimeRateLimitError } from "./error-classification.js";
import { codeFromError } from "../adapters/opencode/service-protocol.js";

describe("runtime error classification helper", () => {
  it("detects authentication errors by RPC/HTTP status code or message patterns", () => {
    expect(isRuntimeAuthError({ code: 401, message: "Request failed" })).toBe(true);
    expect(isRuntimeAuthError({ code: -32001, message: "ACP rate limit exceeded" })).toBe(false);
    expect(
      isRuntimeAuthError({ code: -32001, message: "Auth rejected" }, undefined, { authRpcCodes: [-32001] }),
    ).toBe(true);
    expect(isRuntimeAuthError(new Error("Grok authentication failed; run `grok login` and retry"))).toBe(true);
    expect(isRuntimeAuthError(new Error("XAI_API_KEY is missing"))).toBe(true);
    expect(isRuntimeAuthError(new Error("Not logged in · Please run /login"))).toBe(true);
    expect(isRuntimeAuthError({ data: { message: "Invalid API key" } })).toBe(true);
    expect(isRuntimeAuthError({ code: 500, message: "Internal server error" })).toBe(false);
    expect(isRuntimeAuthError(new Error("Tool execution timed out"))).toBe(false);
    expect(isRuntimeAuthError(new Error(`XAI_API_KEY ${"a".repeat(20_000)}`))).toBe(false);
  });

  it("detects rate-limit errors by status code or message patterns", () => {
    expect(isRuntimeRateLimitError({ status: 429, message: "Slow down" })).toBe(true);
    expect(isRuntimeRateLimitError(new Error("HTTP 429 Too Many Requests"))).toBe(true);
    expect(isRuntimeRateLimitError(new Error("Usage limit exceeded"))).toBe(true);
    expect(isRuntimeRateLimitError(new Error("Socket hang up"))).toBe(false);
  });

  it("classifies OpenCode step errors into unauthorized, rate_limited, unknown, or step_failed", () => {
    expect(codeFromError({ statusCode: 401, message: "Unauthorized" })).toBe("opencode.unauthorized");
    expect(codeFromError({ statusCode: 429, message: "Rate limit exceeded" })).toBe("opencode.rate_limited");
    expect(codeFromError({ type: "unknown", message: "Mystery" })).toBe("opencode.unknown");
    expect(codeFromError({ type: "provider", message: "Model crashed" })).toBe("opencode.step_failed");
  });
});
