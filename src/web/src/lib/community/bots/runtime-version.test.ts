import { describe, expect, it } from "vitest"
import {
  formatInstallMethodLabel,
  formatRuntimeVersion,
  hasNewerRuntimeVersion,
  parseRuntimeSemver,
} from "./runtime-version"

describe("parseRuntimeSemver & hasNewerRuntimeVersion", () => {
  it("compares standard and v-prefixed versions accurately", () => {
    expect(hasNewerRuntimeVersion("1.0.2", "1.0.5")).toBe(true)
    expect(hasNewerRuntimeVersion("v1.0.2", "v1.1.0")).toBe(true)
    expect(hasNewerRuntimeVersion("V1.9.9", "2.0.0")).toBe(true)
    expect(hasNewerRuntimeVersion("1.0.5", "1.0.5")).toBe(false)
    expect(hasNewerRuntimeVersion("1.2.0", "1.1.9")).toBe(false)
    expect(hasNewerRuntimeVersion("2.0.0", "1.99.99")).toBe(false)
  })

  it("handles prerelease vs stable and prerelease identifier ordering per SemVer 2.0.0", () => {
    expect(hasNewerRuntimeVersion("1.0.2-beta.1", "1.0.2")).toBe(true)
    expect(hasNewerRuntimeVersion("1.0.2", "1.0.2-beta.1")).toBe(false)
    expect(hasNewerRuntimeVersion("1.0.2-alpha.1", "1.0.2-beta.1")).toBe(true)
    expect(hasNewerRuntimeVersion("1.0.2-beta.2", "1.0.2-beta.10")).toBe(true)
    expect(hasNewerRuntimeVersion("1.0.2-beta.10", "1.0.2-beta.2")).toBe(false)
    expect(hasNewerRuntimeVersion("1.0.2-1", "1.0.2-alpha")).toBe(true)
    expect(hasNewerRuntimeVersion("1.0.2-alpha", "1.0.2-alpha.1")).toBe(true)
    expect(hasNewerRuntimeVersion("2.0.0-canary.1", "2.0.0-canary.1")).toBe(false)
  })

  it("parses CLI output with trailing parenthetical metadata", () => {
    expect(hasNewerRuntimeVersion("1.0.2 (Claude Code)", "1.0.5")).toBe(true)
    expect(hasNewerRuntimeVersion("1.0.5 (Claude Code)", "1.0.5")).toBe(false)
    expect(parseRuntimeSemver("v1.2.3+build.9")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
    })
  })

  it("returns false whenever latest is null or either version is missing or unparseable", () => {
    expect(hasNewerRuntimeVersion("1.0.2", null)).toBe(false)
    expect(hasNewerRuntimeVersion("1.0.2", undefined)).toBe(false)
    expect(hasNewerRuntimeVersion(undefined, "1.0.5")).toBe(false)
    expect(hasNewerRuntimeVersion(null, "1.0.5")).toBe(false)
    expect(hasNewerRuntimeVersion("", "1.0.5")).toBe(false)
    expect(hasNewerRuntimeVersion("unknown", "1.0.5")).toBe(false)
    expect(hasNewerRuntimeVersion("1.0", "1.0.5")).toBe(false)
    expect(hasNewerRuntimeVersion("1.0.2", "latest")).toBe(false)
    expect(hasNewerRuntimeVersion("1.0.2foo", "1.0.5")).toBe(false)
  })
})

describe("formatRuntimeVersion & formatInstallMethodLabel", () => {
  it("normalizes display version with a single leading v", () => {
    expect(formatRuntimeVersion("1.0.2")).toBe("v1.0.2")
    expect(formatRuntimeVersion("v1.0.2")).toBe("v1.0.2")
    expect(formatRuntimeVersion("V1.0.2-beta.1")).toBe("v1.0.2-beta.1")
    expect(formatRuntimeVersion("1.0.2 (Claude Code)")).toBe("v1.0.2")
    expect(formatRuntimeVersion("")).toBeNull()
    expect(formatRuntimeVersion(null)).toBeNull()
  })

  it("formats known install methods cleanly", () => {
    expect(formatInstallMethodLabel("npm")).toBe("Installed via npm")
    expect(formatInstallMethodLabel("pnpm")).toBe("Installed via pnpm")
    expect(formatInstallMethodLabel("brew")).toBe("Installed via Homebrew")
    expect(formatInstallMethodLabel("native")).toBe("Installed natively")
    expect(formatInstallMethodLabel("app_managed")).toBe("Managed by its desktop app")
    expect(formatInstallMethodLabel("unknown")).toBeNull()
    expect(formatInstallMethodLabel(undefined)).toBeNull()
  })
})
