import { describe, it, expect } from "vitest";
import {
  compareSemver,
  compareVersions,
  hasNewerSemver,
  parseReleaseVersion,
  parseSemver,
  parseStableSemver,
  releaseVersionGte,
} from "./semver";

describe("releaseVersionGte", () => {
  it("returns true when a > b", () => {
    expect(releaseVersionGte("0.2.0", "0.1.0")).toBe(true);
  });

  it("returns false when a < b", () => {
    expect(releaseVersionGte("0.1.0", "0.2.0")).toBe(false);
  });

  it("compares numerically, not lexicographically", () => {
    expect(releaseVersionGte("0.10.0", "0.2.0")).toBe(true);
  });

  it("returns true when equal", () => {
    expect(releaseVersionGte("1.0.0", "1.0.0")).toBe(true);
  });

  it("handles major version dominance", () => {
    expect(releaseVersionGte("2.0.0", "1.99.99")).toBe(true);
  });

  it("handles patch differences", () => {
    expect(releaseVersionGte("1.0.1", "1.0.0")).toBe(true);
    expect(releaseVersionGte("1.0.0", "1.0.1")).toBe(false);
  });
});

describe("strict release versions", () => {
  it("parses exactly three non-negative safe integer components", () => {
    expect(parseReleaseVersion("0.1.7")).toEqual([0, 1, 7]);
    expect(parseReleaseVersion("12.34.56")).toEqual([12, 34, 56]);
  });

  it.each([
    "",
    "abc",
    "1",
    "1.2",
    "1.2.3.4",
    "-1.2.3",
    "1.-2.3",
    "01.2.3",
    "1.02.3",
    "1.2.03",
    "1.2.3-alpha",
    "v1.2.3",
    "9007199254740992.0.0",
  ])("rejects unsupported release version %j", (value) => {
    expect(parseReleaseVersion(value)).toBeNull();
  });

  it("handles YY.M.DDR release jump, same-day sequence, single-digit dates, and year rollover", () => {
    expect(parseReleaseVersion("26.12.2801")).toEqual([26, 12, 2801]);
    expect(parseReleaseVersion("26.1.501")).toEqual([26, 1, 501]);
    expect(parseStableSemver("26.12.2801")).toEqual([26, 12, 2801]);
    expect(parseStableSemver("26.1.501")).toEqual([26, 1, 501]);
    expect(releaseVersionGte("26.12.2801", "0.1.127")).toBe(true);
    expect(releaseVersionGte("26.12.2802", "26.12.2801")).toBe(true);
    expect(releaseVersionGte("27.1.101", "26.12.3101")).toBe(true);
    expect(releaseVersionGte("0.1.127", "26.12.2801")).toBe(false);
    expect(hasNewerSemver("0.1.127", "26.12.2801")).toBe(true);
    expect(hasNewerSemver("26.12.2801", "26.12.2802")).toBe(true);
    expect(hasNewerSemver("26.12.3101", "27.1.101")).toBe(true);
    expect(hasNewerSemver("26.12.2801", "26.12.2801")).toBe(false);
  });

  it("compares valid releases and fails closed for invalid input", () => {
    expect(releaseVersionGte("0.1.7", "0.1.7")).toBe(true);
    expect(releaseVersionGte("0.2.0", "0.1.7")).toBe(true);
    expect(releaseVersionGte("0.1.6", "0.1.7")).toBe(false);
    expect(releaseVersionGte("abc", "0.1.7")).toBe(false);
    expect(releaseVersionGte("0.1.7", "latest")).toBe(false);
  });

});

describe("parseSemver, parseStableSemver & hasNewerSemver", () => {
  it("compares standard, v-prefixed, CLI-prefixed, and parenthetical versions accurately", () => {
    expect(hasNewerSemver("1.0.2", "1.0.5")).toBe(true);
    expect(hasNewerSemver("v1.0.2", "v1.1.0")).toBe(true);
    expect(hasNewerSemver("V1.9.9", "2.0.0")).toBe(true);
    expect(hasNewerSemver("1.0.5", "1.0.5")).toBe(false);
    expect(hasNewerSemver("1.2.0", "1.1.9")).toBe(false);
    expect(hasNewerSemver("2.0.0", "1.99.99")).toBe(false);
    expect(hasNewerSemver("1.0.2 (Claude Code)", "1.0.5")).toBe(true);
    expect(hasNewerSemver("1.0.5 (Claude Code)", "1.0.5")).toBe(false);
    expect(hasNewerSemver("codex-cli 0.98.0", "0.99.0")).toBe(true);
    expect(hasNewerSemver("codex-cli 0.99.0", "0.99.0")).toBe(false);
    expect(hasNewerSemver("opencode 2.4.1", "2.5.0")).toBe(true);
    expect(hasNewerSemver("opencode v2.4.1", "2.4.1")).toBe(false);
    expect(parseSemver("v1.2.3+build.9")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
  });

  it("handles prerelease precedence (including >15-digit numeric IDs) per SemVer 2.0.0", () => {
    expect(hasNewerSemver("1.0.2-beta.1", "1.0.2")).toBe(true);
    expect(hasNewerSemver("1.0.2", "1.0.2-beta.1")).toBe(false);
    expect(hasNewerSemver("1.0.2-alpha.1", "1.0.2-beta.1")).toBe(true);
    expect(hasNewerSemver("1.0.2-beta.2", "1.0.2-beta.10")).toBe(true);
    expect(hasNewerSemver("1.0.2-beta.10", "1.0.2-beta.2")).toBe(false);
    expect(hasNewerSemver("1.0.2-1", "1.0.2-alpha")).toBe(true);
    expect(hasNewerSemver("1.0.2-alpha", "1.0.2-alpha.1")).toBe(true);
    expect(hasNewerSemver("1.0.0-90071992547409921", "1.0.0-90071992547409922")).toBe(true);
    expect(compareSemver(parseSemver("1.0.0")!, parseSemver("1.0.0")!)).toBe(0);
  });

  it("compares Cursor-style calendar versions without treating commit suffixes as prereleases", () => {
    expect(hasNewerSemver("2026.12.10-abc1234", "2026.12.10")).toBe(false);
    expect(hasNewerSemver("2026.02.09-abc1234", "2026.02.09")).toBe(false);
    expect(hasNewerSemver("2026.02.09-abc1234", "2026.12.10")).toBe(true);
    expect(hasNewerSemver("2026.12.10", "2026.12.09")).toBe(false);
    expect(hasNewerSemver("cursor-agent 2026.02.09-deadbeef", "2026.03.01")).toBe(true);
  });

  it("fails closed on null, empty, multi-word errors, or malformed versions", () => {
    for (const [curr, latest] of [
      ["1.0.2", null],
      ["1.0.2", undefined],
      [undefined, "1.0.5"],
      [null, "1.0.5"],
      ["", "1.0.5"],
      ["unknown", "1.0.5"],
      ["1.0", "1.0.5"],
      ["1.0.2", "latest"],
      ["1.0.2foo", "1.0.5"],
      ["error: version 2.0.28 failed", "2.0.29"],
      ["1.0.0+a..b", "1.0.1"],
    ] as const) {
      expect(hasNewerSemver(curr, latest)).toBe(false);
    }
  });

  it("preserves strict stable semver parsing & tuple comparison for release manifests", () => {
    expect(parseStableSemver("1.2.3+build.4")).toEqual([1, 2, 3]);
    for (const bad of ["1.2", "01.2.3", "v1.2.3", "1.2.3-beta", "codex-cli 1.2.3", "garbage"]) {
      expect(parseStableSemver(bad)).toBeNull();
    }
    expect(compareVersions([1, 2, 3], [1, 2, 3])).toBe(0);
    expect(compareVersions([1, 2, 4], [1, 2, 3])).toBeGreaterThan(0);
    expect(compareVersions([1, 2, 3], [1, 3, 0])).toBeLessThan(0);
  });
});
