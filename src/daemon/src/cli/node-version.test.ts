import { describe, expect, it } from "vitest";
import {
  checkSupportedNodeVersion,
  formatUnsupportedNodeMessage,
  isSupportedNodeVersion,
  parseNodeVersion,
} from "./node-version.js";

describe("daemon CLI Node.js version guard", () => {
  it("parses standard, v-prefixed, prerelease, and build-metadata semver versions", () => {
    expect(parseNodeVersion("22.12.0")).toEqual({ major: 22, minor: 12, patch: 0, prerelease: null });
    expect(parseNodeVersion("v24.14.1")).toEqual({ major: 24, minor: 14, patch: 1, prerelease: null });
    expect(parseNodeVersion("22.12.0-rc.1+build.4")).toEqual({
      major: 22,
      minor: 12,
      patch: 0,
      prerelease: "rc.1",
    });
    expect(parseNodeVersion("not-a-version")).toBeNull();
    expect(parseNodeVersion("22.12")).toBeNull();
    expect(parseNodeVersion("")).toBeNull();
  });

  it.each([
    "16.20.2",
    "18.19.0",
    "20.19.0",
    "22.11.9",
    "22.12.0-rc.1",
    "not-a-version",
    "",
  ])("rejects unsupported Node version %j", (version) => {
    expect(isSupportedNodeVersion(version)).toBe(false);
    const result = checkSupportedNodeVersion(version);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("@alook/daemon requires Node.js >= 22.12");
      expect(result.message).toContain("Upgrade Node.js to 22.12 or newer");
    }
  });

  it.each([
    "22.12.0",
    "v22.12.0",
    "22.12.1",
    "22.13.0-nightly.1",
    "23.0.0",
    "24.14.1",
  ])("accepts supported Node version %j", (version) => {
    expect(isSupportedNodeVersion(version)).toBe(true);
    expect(checkSupportedNodeVersion(version)).toEqual({ ok: true });
  });

  it("formats detected and unknown versions cleanly", () => {
    expect(formatUnsupportedNodeMessage("18.19.0")).toContain("(detected v18.19.0)");
    expect(formatUnsupportedNodeMessage("v20.11.1")).toContain("(detected v20.11.1)");
    expect(formatUnsupportedNodeMessage("")).toContain("(detected unknown)");
  });
});
