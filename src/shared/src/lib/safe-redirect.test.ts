import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BUSINESS_UPDATE_BUDGET_PARAM,
  BUSINESS_UPDATE_MARKER,
  INTERNAL_REDIRECT_QUERY_PARAMS,
  isPreviewRoutePath,
  isSafeRedirectPath,
  normalizeRedirectPathname,
  safeRedirectPath,
  stripInternalRedirectQueryParams,
} from "./safe-redirect";

interface AdversarialUrlFixture {
  maxDecodePasses: number;
  previewBypassPaths: string[];
  apiPreviewBypassPaths: string[];
  publicShareBypassPaths: string[];
  malformedPercentPaths: string[];
  encodedBackslashPaths: string[];
  encodedSlashOpenRedirectPaths: string[];
  rawOpenRedirectPaths: string[];
  decodeLimitBoundary: {
    acceptedAtCap: Array<{ path: string; expectedNormalizedPathname: string; layers: number }>;
    rejectedAboveCap: Array<{ path: string; layers: number }>;
  };
  validControlPaths: Array<{ path: string; expectedNormalizedPathname: string }>;
}

const adversarialFixture: AdversarialUrlFixture = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../../../../scripts/ci/fixtures/adversarial-url-paths.json"),
    "utf8",
  ),
);

describe("safe redirect paths", () => {
  it.each([
    "/c/me",
    "/c/me/machines?tab=active",
    "/c/channels/s1/c1?seq=42",
    "/c/invite/abcdef",
    "/sign-in?redirect=%2Fc%2Fme",
    "/search?q=100%25",
  ])("accepts a local path: %s", (path) => {
    expect(isSafeRedirectPath(path)).toBe(true);
    expect(safeRedirectPath(path)).toBe(path);
  });

  it.each([
    "https://evil.example/c",
    ...adversarialFixture.rawOpenRedirectPaths,
    ...adversarialFixture.encodedBackslashPaths,
    ...adversarialFixture.encodedSlashOpenRedirectPaths,
    ...adversarialFixture.malformedPercentPaths,
    ...adversarialFixture.previewBypassPaths,
    ...adversarialFixture.apiPreviewBypassPaths,
    ...adversarialFixture.publicShareBypassPaths,
    "/c/me#secret",
    "/c/\nme",
    "/c/%0ame",
    "/" + "a".repeat(2048),
    "%",
    "/c/%252e%252e/pricing%25ZZ",
    "/%252f%25ZZ",
    "/c/me?x=%250a%25ZZ",
    "/c/./preview/channels/c1/attachments/att_1?preview=html",
    "/c/foo%3f/%2e%2e/preview/channels/c1/attachments/att_1?preview=html",
    "/c/foo%3F/%2e%2e/preview",
    "/%63/preview/channels/c1/attachments/att_1?preview=html",
    "/api",
    "/api/auth/signout",
    "/auth/native",
    "/auth/native/start?attempt=1",
  ])("rejects an unsafe path: %s", (path) => {
    expect(isSafeRedirectPath(path)).toBe(false);
    expect(safeRedirectPath(path)).toBe("/c/me");
  });

  it("enforces the shared adversarial URL fixture and decode-pass cap boundary", () => {
    for (const path of adversarialFixture.previewBypassPaths) {
      const normalized = normalizeRedirectPathname(path);
      expect(normalized === null || isPreviewRoutePath(normalized), path).toBe(true);
    }
    for (const entry of adversarialFixture.decodeLimitBoundary.acceptedAtCap) {
      expect(isSafeRedirectPath(entry.path), entry.path).toBe(true);
      expect(normalizeRedirectPathname(entry.path), entry.path).toBe(entry.expectedNormalizedPathname);
    }
    for (const entry of adversarialFixture.decodeLimitBoundary.rejectedAboveCap) {
      expect(isSafeRedirectPath(entry.path), entry.path).toBe(false);
      expect(normalizeRedirectPathname(entry.path), entry.path).toBeNull();
    }
    for (const entry of adversarialFixture.validControlPaths) {
      expect(isSafeRedirectPath(entry.path), entry.path).toBe(true);
      expect(normalizeRedirectPathname(entry.path), entry.path).toBe(entry.expectedNormalizedPathname);
      expect(isPreviewRoutePath(entry.expectedNormalizedPathname), entry.path).toBe(false);
    }
  });

  it("uses a caller-provided fallback for a missing value", () => {
    expect(safeRedirectPath(undefined, "/sign-in")).toBe("/sign-in");
  });

  it("strips internal service-worker update query params while preserving user params and hash", () => {
    expect(INTERNAL_REDIRECT_QUERY_PARAMS).toEqual([
      BUSINESS_UPDATE_MARKER,
      BUSINESS_UPDATE_BUDGET_PARAM,
    ]);
    const cases: Array<[string, string]> = [
      ["/c", "/c"],
      ["/c#anchor", "/c#anchor"],
      ["/c?", "/c?"],
      ["/c?__alook_schema_update=26%3Ab1&__alook_update_budget=1", "/c"],
      ["/c?__alook_schema_update=1&__alook_schema_update=2", "/c"],
      ["/c?__alook_schema_update=1&", "/c"],
      ["/c?__alook_schema_update", "/c"],
      ["/c/channels/s1/c1?seq=42&__alook_schema_update=1&tab=files", "/c/channels/s1/c1?seq=42&tab=files"],
      [
        "/c/channels/s1/c1?q=100%25&msg=hello%20world&__alook_schema_update=1&redirect=%2Fc%2Fme",
        "/c/channels/s1/c1?q=100%25&msg=hello%20world&redirect=%2Fc%2Fme",
      ],
      ["/c?%5F%5Falook_schema_update=1&%255F%255Falook_update_budget=2&seq=7", "/c?seq=7"],
      ["/c?__ALOOK_SCHEMA_UPDATE=1&%20__alook_update_budget%20=2&+__alook_schema_update+=3", "/c"],
      ["/c?%ZZ=1&__alook_schema_update=1", "/c?%ZZ=1"],
      ["/c?__alook_schema_update=1#anchor", "/c#anchor"],
      ["/c/channels/s1/c1?seq=42&__alook_schema_update=1#anchor", "/c/channels/s1/c1?seq=42#anchor"],
    ];
    for (const [input, expected] of cases) {
      expect(stripInternalRedirectQueryParams(input), input).toBe(expected);
    }
  });

  it("sanitizes internal update params in safeRedirectPath while failing closed on unsafe targets", () => {
    expect(safeRedirectPath("/c?__alook_schema_update=26%3Ab1&__alook_update_budget=1")).toBe("/c");
    expect(
      safeRedirectPath("/c/channels/s1/c1?seq=42&__alook_schema_update=26%3Ab1&__alook_update_budget=1&tab=files"),
    ).toBe("/c/channels/s1/c1?seq=42&tab=files");
    expect(safeRedirectPath("/c?%255f%255falook_schema_update=1&q=100%25")).toBe("/c?q=100%25");

    const unsafeWithInternalParams = [
      "/c?__alook_schema_update=1#anchor",
      "/c?__alook_schema_update=1%23anchor",
      "https://evil.example/c?__alook_schema_update=1",
      "//evil.example/c?__alook_schema_update=1",
      "/c/preview?__alook_schema_update=1",
      "/api/auth?__alook_schema_update=1",
    ];
    for (const unsafe of unsafeWithInternalParams) {
      expect(isSafeRedirectPath(unsafe), unsafe).toBe(false);
      expect(safeRedirectPath(unsafe), unsafe).toBe("/c/me");
    }
  });

  it("fails closed when the platform URL parser is unavailable", () => {
    vi.stubGlobal("URL", class {
      constructor() {
        throw new Error("URL parser unavailable");
      }
    });
    try {
      expect(isSafeRedirectPath("/c/me")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
