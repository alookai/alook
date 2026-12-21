import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  isPreviewRoutePath,
  isSafeRedirectPath,
  normalizeRedirectPathname,
  safeRedirectPath,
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
    "/api/community/machines/cm_owner_1/live-previews/lp_0123456789abcdef01234567/open",
    "/api/community/machines/cm_TestMachine_01aB2c3D/live-previews/lp_0123456789abcdef01234567/open",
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
    "/api/community/machines/cm_owner_1/live-previews/lp_0123456789abcdef01234567/open?next=/admin",
    "/api/community/machines/cm_owner_1/live-previews/lp_0123456789abcdef01234567/open%3Fnext=/admin",
    "/api/community/machines/cm_owner_1/live-previews/lp_0123456789abcdef01234567/open%23frag",
    "/api/community/machines/cm_owner_1/live-previews/lp_0123456789abcdef01234567/%6fpen",
    "/api/community/machines/cm_owner_1/foo/%2e%2e/live-previews/lp_0123456789abcdef01234567/open",
    "/api/community/machines/cm_owner_1/live-previews/lp_0123456789abcdef01234567/ticket",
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
